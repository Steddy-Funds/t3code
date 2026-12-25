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
import type {
  ThreadArtifact,
  ThreadArtifactNote,
  ThreadArtifactSnapshot,
} from "../persistence/ThreadArtifacts.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { ArtifactsRemote } from "./CloudflareArtifacts.ts";
import {
  EMPTY_RECORD,
  NOTES_DIR,
  noteFile,
  noteNameOf,
  renderRecord,
  NOTE_CHANGE_GREP,
} from "./threadRecordText.ts";

const RECORD_FILE = "RECORD.md";
const DATA_FILE = "record.json";
/**
 * Cloudflare takes 1 GB with all versions. Beyond this only the record and its notes are added, so
 * that those always have room.
 */
export const FULL = 800_000_000;
/** Where this folder last left Cloudflare, to notice a database that went back in time. */
const PUSHED_REF = "refs/t3/pushed";
const VERSION = /^[0-9a-f]{7,40}$/u;
// Git for Windows maps this path too.
const NO_FILE = "/dev/null";

export class ArtifactFolderError extends Schema.TaggedError<ArtifactFolderError>()(
  "ArtifactFolderError",
  {
    operation: Schema.Literals(["write", "commit", "push", "fetch", "history", "remove"]),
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
const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(ThreadRecord));

export interface ArtifactChange {
  /** What a reader sees, such as "A3 built" or "note design deleted". */
  readonly summary: string;
  readonly version: string;
  readonly at: string;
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
    /** The record's file, or with `note` that note's. */
    readonly recordPath: (threadId: ThreadId, note?: string) => Effect.Effect<string>;
    /** Whether the folder's history is there and has `commit`; with null, any history. */
    readonly holds: (
      threadId: ThreadId,
      commit: string | null,
    ) => Effect.Effect<boolean, ArtifactFolderError>;
    /** Commits each version on its own, then brings the files up to the snapshot. */
    readonly write: (
      title: string,
      snapshot: ThreadArtifactSnapshot,
    ) => Effect.Effect<{ readonly commit: string }, ArtifactFolderError>;
    /** Changes, newest first; with `note`, only that note's. */
    readonly history: (input: {
      readonly threadId: ThreadId;
      readonly note: string | undefined;
      readonly recordOnly?: boolean;
      readonly from?: string;
      readonly offset: number;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<ArtifactChange>, ArtifactFolderError>;
    /** The record or a note as it was, or none when that version did not have it. */
    readonly readVersion: (input: {
      readonly threadId: ThreadId;
      readonly note: string | undefined;
      readonly version: string;
    }) => Effect.Effect<Option.Option<string>, ArtifactFolderError>;
    readonly remove: (threadId: ThreadId) => Effect.Effect<void, ArtifactFolderError>;
    /** What all versions take up together. */
    readonly sizeBytes: (threadId: ThreadId) => Effect.Effect<number, ArtifactFolderError>;
    /**
     * A plain push, which Git refuses when it would drop anything. A copy there that this database
     * does not know is newer, as after a restore: both histories are joined, and it comes back.
     * `announce` stores what is sent next, and what turned out to have arrived before.
     */
    readonly push: <E>(
      input: Pick<ThreadArtifact, "threadId" | "writtenCommit" | "savedCommit" | "pushingCommit">,
      remote: ArtifactsRemote,
      announce: (commit: string, arrived: string | null) => Effect.Effect<void, E>,
    ) => Effect.Effect<PushResult, ArtifactFolderError | E>;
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
    { remote, at }: { readonly remote?: ArtifactsRemote; readonly at?: string } = {},
  ) {
    const output = yield* processes
      .run({
        command: "git",
        args,
        cwd,
        timeout: "60 seconds",
        env: {
          // Named, because Git would otherwise look for a repository in the folders above.
          GIT_DIR: path.join(cwd, ".git"),
          // `init` would write its path into the repository.
          GIT_WORK_TREE: args[0] === "init" ? undefined : cwd,
          GIT_INDEX_FILE: undefined,
          GIT_OBJECT_DIRECTORY: undefined,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_NAMESPACE: undefined,
          // The user's own Git setup must not sign, hook into or authenticate these commits.
          GIT_CONFIG_GLOBAL: NO_FILE,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "T3 Code",
          GIT_AUTHOR_EMAIL: "t3-code@localhost",
          GIT_COMMITTER_NAME: "T3 Code",
          GIT_COMMITTER_EMAIL: "t3-code@localhost",
          ...(at === undefined ? {} : { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }),
          // Git reads the user's ignore and attributes files even without their config. They could
          // keep a note out of the history or change its line endings.
          GIT_ATTR_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: remote === undefined ? "2" : "3",
          GIT_CONFIG_KEY_0: "core.excludesFile",
          GIT_CONFIG_VALUE_0: NO_FILE,
          GIT_CONFIG_KEY_1: "core.attributesFile",
          GIT_CONFIG_VALUE_1: NO_FILE,
          // In the environment, because every user of the machine can read a command line.
          ...(remote === undefined
            ? {}
            : {
                GIT_CONFIG_KEY_2: `http.${remote.url}.extraHeader`,
                GIT_CONFIG_VALUE_2: `Authorization: Bearer ${remote.token}`,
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

  const commit = Effect.fnUntraced(function* (folder: string, message: string, at?: string) {
    // By name: a file someone put beside them never went through the check for secrets.
    yield* mustGit("commit", folder, ["add", "--all", "--", RECORD_FILE, DATA_FILE, NOTES_DIR]);
    const unchanged = yield* git("commit", folder, ["diff", "--cached", "--quiet", "HEAD"]);
    if (unchanged.ok) return;
    yield* mustGit(
      "commit",
      folder,
      ["commit", "--quiet", "-m", message],
      at === undefined ? {} : { at },
    );
  });

  const contains = (folder: string, commitId: string) =>
    git("history", folder, ["merge-base", "--is-ancestor", commitId, "HEAD"]).pipe(
      Effect.map(({ ok }) => ok),
    );
  const isKnown = Effect.fnUntraced(function* (folder: string, version: string) {
    return VERSION.test(version) && (yield* contains(folder, version));
  });
  const holds = Effect.fn("ArtifactFolder.holds")(function* (
    threadId: ThreadId,
    commitId: string | null,
  ) {
    const folder = yield* folderOf(threadId);
    const exists = yield* fileSystem
      .exists(path.join(folder, ".git"))
      .pipe(Effect.mapError((cause) => new ArtifactFolderError({ operation: "history", cause })));
    return exists && (yield* contains(folder, commitId ?? "HEAD"));
  });

  /** Only this worker writes here, so a lock is what a killed Git process left behind. */
  const unlock = (folder: string) =>
    Effect.forEach(
      ["index", "config", "HEAD", "ORIG_HEAD", "packed-refs", "refs/heads/main", PUSHED_REF],
      (name) => fileSystem.remove(path.join(folder, ".git", `${name}.lock`), { force: true }),
      { discard: true },
    ).pipe(Effect.mapError((cause) => new ArtifactFolderError({ operation: "write", cause })));

  const write: ArtifactFolder["Service"]["write"] = Effect.fn("ArtifactFolder.write")(
    function* (title, { artifact, notes, versions }) {
      const { threadId } = artifact;
      const folder = yield* folderOf(threadId);
      const notesDir = path.join(folder, NOTES_DIR);
      const dataFile = path.join(folder, DATA_FILE);
      const placeNote = Effect.fnUntraced(function* (name: string, text: string) {
        const file = path.join(folder, noteFile(name));
        const makeRoom = Effect.gen(function* () {
          let above = notesDir;
          for (const part of name.split("/").slice(0, -1)) {
            above = path.join(above, part);
            const { type } = yield* fileSystem.stat(above);
            if (type !== "Directory") return yield* fileSystem.remove(above);
          }
        });
        const makeFolder = fileSystem.makeDirectory(path.dirname(file), { recursive: true });
        // This disk can take a file's name and a folder's for one, and no version may wait for ever.
        yield* makeFolder.pipe(
          Effect.catch(() => Effect.ignore(makeRoom).pipe(Effect.andThen(makeFolder))),
        );
        // A folder whose notes were deleted can have left its name behind.
        const isFolder = yield* fileSystem.stat(file).pipe(
          Effect.map(({ type }) => type === "Directory"),
          Effect.orElseSucceed(() => false),
        );
        if (isFolder) yield* fileSystem.remove(file, { recursive: true });
        yield* fileSystem.writeFileString(file, text);
      });
      yield* fileSystem.makeDirectory(folder, { recursive: true });
      yield* unlock(folder);
      // Leaves a repository that is there as it is, and completes one whose start was cut short.
      yield* mustGit("commit", folder, ["init", "--quiet", "--initial-branch=main"]);
      // From what was last committed, not what anyone changed in the files since.
      yield* mustGit("commit", folder, ["reset", "--quiet", "--hard"]);
      yield* mustGit("commit", folder, ["clean", "--quiet", "-dfx", "--", NOTES_DIR]);
      yield* fileSystem.makeDirectory(notesDir, { recursive: true });
      const place = Effect.fnUntraced(function* (record: ThreadRecord | null, revision: number) {
        const names = (yield* fileSystem.readDirectory(notesDir, { recursive: true }))
          .map((file) => noteNameOf(`${NOTES_DIR}/${file.replaceAll(path.sep, "/")}`))
          .filter((name) => name !== null)
          .toSorted();
        const data = { format: 1 as const, threadId, title, revision, record };
        yield* fileSystem.writeFileString(dataFile, yield* encodeSaved(data));
        yield* fileSystem.writeFileString(
          path.join(folder, RECORD_FILE),
          renderRecord(title, record ?? EMPTY_RECORD, names),
        );
      });

      let record = yield* fileSystem.readFileString(dataFile).pipe(
        Effect.flatMap(decodeSaved),
        Effect.map((saved) => saved.record),
        Effect.orElseSucceed(() => null),
      );
      for (const { note, content, revision, summary, at } of versions) {
        if (note === null) record = content === null ? null : yield* decodeRecord(content);
        else if (content === null)
          yield* fileSystem.remove(path.join(folder, noteFile(note)), { force: true });
        else yield* placeNote(note, content);
        yield* place(record, revision);
        yield* commit(folder, summary, at);
      }

      // The same as the last version, except after joining a copy from Cloudflare.
      yield* fileSystem.remove(notesDir, { recursive: true, force: true });
      yield* fileSystem.makeDirectory(notesDir, { recursive: true });
      for (const { name, text } of notes) yield* placeNote(name, text);
      yield* place(artifact.record, artifact.revision);
      yield* commit(folder, "brought up to date");
      return { commit: (yield* mustGit("commit", folder, ["rev-parse", "HEAD"])).trim() };
    },
    Effect.mapError((cause) =>
      cause._tag === "ArtifactFolderError"
        ? cause
        : new ArtifactFolderError({ operation: "write", cause }),
    ),
  );

  const history: ArtifactFolder["Service"]["history"] = Effect.fn("ArtifactFolder.history")(
    function* ({ threadId, note, recordOnly, from, offset, limit }) {
      const folder = yield* folderOf(threadId);
      if (from !== undefined && !(yield* isKnown(folder, from))) return [];
      const output = yield* mustGit("history", folder, [
        "log",
        "--full-history",
        "--format=%H%x1f%cI%x1f%s",
        ...(recordOnly === true
          ? ["--extended-regexp", "--invert-grep", `--grep=${NOTE_CHANGE_GREP}`]
          : []),
        `--skip=${offset}`,
        `--max-count=${limit}`,
        from ?? "HEAD",
        "--",
        ...(note === undefined ? [] : [noteFile(note)]),
      ]);
      return output
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [version = "", at = "", summary = ""] = line.split("\u001f");
          return { version: version.slice(0, 12), at, summary };
        });
    },
  );

  const readVersion: ArtifactFolder["Service"]["readVersion"] = Effect.fn(
    "ArtifactFolder.readVersion",
  )(function* ({ threadId, note, version }) {
    const folder = yield* folderOf(threadId);
    if (!(yield* isKnown(folder, version))) return Option.none();
    const file = note === undefined ? RECORD_FILE : noteFile(note);
    const shown = yield* git("history", folder, ["show", `${version}:${file}`]);
    return shown.ok ? Option.some(shown.stdout) : Option.none();
  });

  const readCopy = Effect.fnUntraced(function* (folder: string, copy: string) {
    const show = (file: string) => mustGit("fetch", folder, ["show", `${copy}:${file}`]);
    const saved = yield* show(DATA_FILE).pipe(Effect.flatMap(decodeSaved), Effect.option);
    const listed = yield* mustGit("fetch", folder, [
      "ls-tree",
      "-r",
      "--name-only",
      copy,
      `${NOTES_DIR}/`,
    ]);
    const names = listed
      .split("\n")
      .map(noteNameOf)
      .filter((name) => name !== null);
    const notes = yield* Effect.forEach(names, (name) =>
      show(noteFile(name)).pipe(Effect.map((text) => ({ name, text }))),
    );
    return {
      _tag: "Newer" as const,
      commit: copy,
      revision: Option.isSome(saved) ? saved.value.revision : 0,
      record: Option.isSome(saved) ? saved.value.record : null,
      notes,
    };
  });

  const push: ArtifactFolder["Service"]["push"] = Effect.fn("ArtifactFolder.push")(function* (
    { threadId, writtenCommit, savedCommit, pushingCommit },
    remote,
    announce,
  ) {
    const folder = yield* folderOf(threadId);
    yield* unlock(folder);
    const resolve = (name: string) =>
      mustGit("push", folder, ["rev-parse", name]).pipe(Effect.map((text) => text.trim()));
    const add = Effect.fnUntraced(function* (arrived: string | null) {
      yield* announce(yield* resolve("HEAD"), arrived);
      const args = ["push", "--quiet", remote.url, "HEAD:refs/heads/main"];
      return yield* git("push", folder, args, { remote });
    });
    const pushed = Effect.fnUntraced(function* () {
      const commitId = yield* resolve("HEAD");
      yield* mustGit("push", folder, ["update-ref", PUSHED_REF, commitId]);
      return { _tag: "Pushed" as const, commit: commitId };
    });
    /** A commit on both histories, with the files of `tree`. The working files stay as they are. */
    const join = Effect.fnUntraced(function* (tree: string, other: string) {
      const joined = yield* mustGit("push", folder, [
        "commit-tree",
        `${tree}^{tree}`,
        "-p",
        "HEAD",
        "-p",
        other,
        "-m",
        "joined with the copy on Cloudflare",
      ]);
      yield* mustGit("push", folder, ["reset", "--quiet", "--soft", joined.trim()]);
    });

    // After a restore from a backup, the folder or Cloudflare can hold what this database forgot.
    const isKnown = (commitId: string | null) =>
      commitId === savedCommit || (commitId !== null && commitId === pushingCommit);
    const head = yield* resolve("HEAD");
    const isOurs = head === writtenCommit || head === pushingCommit;
    const lastPush = yield* git("push", folder, ["rev-parse", "--verify", "--quiet", PUSHED_REF]);
    const pushedBefore = lastPush.ok ? lastPush.stdout.trim() : null;
    if (isOurs && isKnown(pushedBefore) && (yield* add(pushedBefore)).ok) return yield* pushed();

    const heads = yield* mustGit("fetch", folder, ["ls-remote", "--heads", remote.url, "main"], {
      remote,
    });
    if (heads.trim() === "") {
      // Someone deleted the repo there, so it is new and empty.
      if (isOurs && (yield* add(null)).ok) return yield* pushed();
      return yield* new ArtifactFolderError({ operation: "push" });
    }
    yield* mustGit("fetch", folder, ["fetch", "--quiet", remote.url, "main"], { remote });
    const copy = yield* resolve("FETCH_HEAD");
    if (isOurs) {
      const same =
        isKnown(copy) || (yield* resolve("HEAD^{tree}")) === (yield* resolve(`${copy}^{tree}`));
      if (same) {
        if (!(yield* contains(folder, copy))) yield* join("HEAD", copy);
        if ((yield* add(copy)).ok) return yield* pushed();
        return yield* new ArtifactFolderError({ operation: "push" });
      }
    }
    // Cloudflare as we left it means the folder is the newer one.
    const source = isKnown(copy) ? "HEAD" : copy;
    const newer = yield* readCopy(folder, source);
    yield* join(source, copy);
    yield* mustGit("push", folder, ["update-ref", PUSHED_REF, copy]);
    return { ...newer, commit: copy };
  });

  return ArtifactFolder.of({
    root,
    repoName,
    recordPath: Effect.fn("ArtifactFolder.recordPath")(function* (threadId, note) {
      const file = note === undefined ? RECORD_FILE : noteFile(note);
      return path.join(yield* folderOf(threadId), file);
    }),
    holds,
    write,
    history,
    readVersion,
    push,
    sizeBytes: Effect.fn("ArtifactFolder.sizeBytes")(function* (threadId) {
      if (!(yield* holds(threadId, null))) return 0;
      const counted = yield* mustGit("history", yield* folderOf(threadId), ["count-objects", "-v"]);
      const kilobytes = [...counted.matchAll(/^size(?:-pack)?: (\d+)$/gmu)];
      return kilobytes.reduce((total, [, size]) => total + Number(size) * 1024, 0);
    }),
    remove: Effect.fn("ArtifactFolder.remove")(function* (threadId) {
      yield* fileSystem
        .remove(yield* folderOf(threadId), { recursive: true, force: true })
        .pipe(Effect.mapError((cause) => new ArtifactFolderError({ operation: "remove", cause })));
    }),
  });
});

export const layer = Layer.effect(ArtifactFolder, make);
