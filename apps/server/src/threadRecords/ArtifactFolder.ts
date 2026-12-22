import { type ThreadId, ThreadRecord } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { ThreadArtifactNote } from "../persistence/ThreadArtifacts.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { ArtifactsRemote } from "./CloudflareArtifacts.ts";
import { EMPTY_RECORD, renderRecord } from "./threadRecordText.ts";

const RECORD_FILE = "RECORD.md";
const DATA_FILE = "record.json";
const NOTES_DIR = "notes";
// Git for Windows maps this path too.
const NO_FILE = "/dev/null";

export class ArtifactFolderError extends Schema.TaggedError<ArtifactFolderError>()(
  "ArtifactFolderError",
  {
    operation: Schema.Literals(["write", "commit", "push", "fetch"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.operation === "push" || this.operation === "fetch"
      ? "Git could not reach the thread's Cloudflare repo."
      : "Could not write the thread's record folder.";
  }
}

const SavedArtifact = Schema.Struct({
  format: Schema.Literal(1),
  threadId: Schema.String,
  title: Schema.String,
  revision: Schema.Int,
  record: Schema.NullOr(ThreadRecord),
});
const SavedArtifactJson = Schema.fromJsonString(SavedArtifact);
const encodeSaved = Schema.encodeEffect(SavedArtifactJson);
const decodeSaved = Schema.decodeEffect(SavedArtifactJson);

export interface ArtifactContents {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly revision: number;
  readonly record: ThreadRecord | null;
  readonly notes: ReadonlyArray<ThreadArtifactNote>;
}

export type PushResult =
  | { readonly _tag: "Pushed"; readonly commit: string }
  /** Cloudflare holds a commit this database does not know. Nothing was replaced. */
  | {
      readonly _tag: "Newer";
      readonly commit: string;
      readonly revision: number;
      readonly record: ThreadRecord | null;
      readonly notes: ReadonlyArray<ThreadArtifactNote>;
    };

/** Each thread's artifact as a normal folder and Git repository, rebuilt from the database at will. */
export class ArtifactFolder extends Context.Service<
  ArtifactFolder,
  {
    /** One fixed folder outside any project, so a writer run there reads no project instructions. */
    readonly root: string;
    readonly repoName: (threadId: ThreadId) => Effect.Effect<string>;
    readonly recordPath: (threadId: ThreadId) => Effect.Effect<string>;
    readonly write: (contents: ArtifactContents) => Effect.Effect<void, ArtifactFolderError>;
    /**
     * Pushes the last commit if Cloudflare still holds `savedCommit`. It holds another one after
     * this machine's database was restored from a backup, so that copy comes back instead.
     */
    readonly push: (
      input: { readonly threadId: ThreadId; readonly savedCommit: string | null },
      remote: ArtifactsRemote,
    ) => Effect.Effect<PushResult, ArtifactFolderError>;
  }
>()("t3/threadRecords/ArtifactFolder") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processes = yield* ProcessRunner.ProcessRunner;
  const root = path.join(config.stateDir, "thread-records");
  yield* fileSystem.makeDirectory(root, { recursive: true });

  const repoName = Effect.fn("ArtifactFolder.repoName")(function* (threadId: ThreadId) {
    const environmentId = yield* environment.getEnvironmentId;
    const bytes = new TextEncoder().encode(`${environmentId}\n${threadId}`);
    const hash = yield* digest.digest(Digest.sha256, bytes).pipe(Effect.orDie);
    return `thread-${Hex.encode(hash).slice(0, 32)}`;
  });
  const folderOf = (threadId: ThreadId) =>
    repoName(threadId).pipe(Effect.map((name) => path.join(root, name)));

  const git = Effect.fn("ArtifactFolder.git")(function* (
    operation: ArtifactFolderError["operation"],
    cwd: string,
    args: ReadonlyArray<string>,
    remote?: ArtifactsRemote,
  ) {
    const output = yield* processes
      .run({
        command: "git",
        args,
        cwd,
        timeout: "60 seconds",
        env: {
          // The user's own Git setup must not sign, hook into or authenticate these commits.
          GIT_CONFIG_GLOBAL: NO_FILE,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "T3 Code",
          GIT_AUTHOR_EMAIL: "t3-code@localhost",
          GIT_COMMITTER_NAME: "T3 Code",
          GIT_COMMITTER_EMAIL: "t3-code@localhost",
          // In the environment, because every user of the machine can read a command line.
          ...(remote === undefined
            ? { GIT_CONFIG_COUNT: "0" }
            : {
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: `http.${remote.url}.extraHeader`,
                GIT_CONFIG_VALUE_0: `Authorization: Bearer ${remote.token}`,
              }),
        },
      })
      .pipe(Effect.mapError((cause) => new ArtifactFolderError({ operation, cause })));
    return { ok: output.code === 0, stdout: output.stdout };
  });

  const mustGit = Effect.fnUntraced(function* (...input: Parameters<typeof git>) {
    const result = yield* git(...input);
    if (!result.ok) return yield* new ArtifactFolderError({ operation: input[0] });
    return result.stdout;
  });

  const commit = Effect.fnUntraced(function* (folder: string, message: string) {
    yield* mustGit("commit", folder, ["add", "--all", "."]);
    const unchanged = yield* git("commit", folder, ["diff", "--cached", "--quiet", "HEAD"]);
    if (unchanged.ok) return;
    yield* mustGit("commit", folder, ["commit", "--quiet", "-m", message]);
  });

  const write: ArtifactFolder["Service"]["write"] = Effect.fn("ArtifactFolder.write")(
    function* (contents) {
      const folder = yield* folderOf(contents.threadId);
      const notesDir = path.join(folder, NOTES_DIR);
      const data = yield* encodeSaved({
        format: 1,
        threadId: contents.threadId,
        title: contents.title,
        revision: contents.revision,
        record: contents.record,
      });
      yield* fileSystem.remove(notesDir, { recursive: true, force: true });
      yield* fileSystem.makeDirectory(notesDir, { recursive: true });
      // Only this worker writes here, so a lock is what a killed Git process left behind.
      yield* fileSystem.remove(path.join(folder, ".git", "index.lock"), { force: true });
      if (!(yield* fileSystem.exists(path.join(folder, ".git")))) {
        yield* mustGit("commit", folder, ["init", "--quiet", "--initial-branch=main"]);
      }
      for (const { name, text } of contents.notes) {
        yield* fileSystem.writeFileString(path.join(notesDir, `${name}.md`), text);
      }
      yield* fileSystem.writeFileString(path.join(folder, DATA_FILE), data);
      yield* fileSystem.writeFileString(
        path.join(folder, RECORD_FILE),
        renderRecord(
          contents.title,
          contents.record ?? EMPTY_RECORD,
          contents.notes.map(({ name }) => name),
        ),
      );
      yield* commit(folder, `Record revision ${contents.revision}`);
    },
    Effect.mapError((cause) =>
      cause._tag === "ArtifactFolderError"
        ? cause
        : new ArtifactFolderError({ operation: "write", cause }),
    ),
  );

  /** The fetched copy, and from here on the folder's history. Its files stay as they are. */
  const goOnFromFetched = Effect.fnUntraced(function* (folder: string, fetched: string) {
    const show = (file: string) => mustGit("fetch", folder, ["show", `${fetched}:${file}`]);
    const saved = yield* show(DATA_FILE).pipe(Effect.flatMap(decodeSaved), Effect.option);
    const listed = yield* mustGit("fetch", folder, [
      "ls-tree",
      "-r",
      "--name-only",
      fetched,
      `${NOTES_DIR}/`,
    ]);
    const notes = yield* Effect.forEach(
      listed.split("\n").filter((file) => file.endsWith(".md")),
      (file) =>
        show(file).pipe(
          Effect.map((text) => ({ name: file.slice(NOTES_DIR.length + 1, -".md".length), text })),
        ),
    );
    yield* mustGit("fetch", folder, ["reset", "--quiet", "--soft", fetched]);
    return {
      _tag: "Newer" as const,
      commit: fetched,
      revision: Option.isSome(saved) ? saved.value.revision : 0,
      record: Option.isSome(saved) ? saved.value.record : null,
      notes,
    };
  });

  const push: ArtifactFolder["Service"]["push"] = Effect.fn("ArtifactFolder.push")(function* (
    { threadId, savedCommit },
    remote,
  ) {
    const folder = yield* folderOf(threadId);
    const revision = (name: string) =>
      mustGit("push", folder, ["rev-parse", name]).pipe(Effect.map((text) => text.trim()));
    const fetch = git("fetch", folder, ["fetch", "--quiet", remote.url, "main"], remote).pipe(
      Effect.flatMap(({ ok }) => (ok ? Effect.asSome(revision("FETCH_HEAD")) : Effect.succeedNone)),
    );
    // The lease makes Cloudflare refuse the push unless its branch is where we last left it.
    const pushOnto = (expected: string | null) =>
      git(
        "push",
        folder,
        [
          "push",
          "--quiet",
          `--force-with-lease=refs/heads/main:${expected ?? ""}`,
          remote.url,
          "HEAD:refs/heads/main",
        ],
        remote,
      );
    const pushed = revision("HEAD").pipe(
      Effect.map((commit) => ({ _tag: "Pushed" as const, commit })),
    );

    // A folder made anew has no history yet, and the lease alone would let it replace the old one.
    const follows =
      savedCommit === null ||
      (yield* git("push", folder, ["merge-base", "--is-ancestor", savedCommit, "HEAD"])).ok;
    if (!follows) {
      const fetched = yield* fetch;
      if (Option.isSome(fetched) && fetched.value === savedCommit) {
        yield* mustGit("push", folder, ["reset", "--quiet", "--soft", savedCommit]);
        yield* commit(folder, "Record");
      } else if (Option.isSome(fetched)) {
        return yield* goOnFromFetched(folder, fetched.value);
      }
    }
    if ((yield* pushOnto(savedCommit)).ok) return yield* pushed;
    const fetched = yield* fetch;
    if (Option.isNone(fetched)) {
      // The repo is empty, as after someone deleted it there, or Cloudflare cannot be reached.
      if ((yield* pushOnto(null)).ok) return yield* pushed;
      return yield* new ArtifactFolderError({ operation: "push" });
    }
    // An earlier push arrived, and the server stopped before it could note that.
    if ((yield* revision("HEAD^{tree}")) === (yield* revision(`${fetched.value}^{tree}`))) {
      yield* mustGit("push", folder, ["reset", "--quiet", "--soft", fetched.value]);
      return { _tag: "Pushed", commit: fetched.value };
    }
    return yield* goOnFromFetched(folder, fetched.value);
  });

  return ArtifactFolder.of({
    root,
    repoName,
    recordPath: Effect.fn("ArtifactFolder.recordPath")(function* (threadId) {
      return path.join(yield* folderOf(threadId), RECORD_FILE);
    }),
    write,
    push,
  });
});

export const layer = Layer.effect(ArtifactFolder, make);
