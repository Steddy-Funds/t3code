// oxlint-disable effecttsgo/node-builtin-import -- These cases need real Git repositories, modes and links.
import { assert, describe, it } from "@effect/vitest";
import {
  ComputeSnapshotManifest,
  ThreadId,
  type ComputeFailure,
  type ComputeWorkerResult,
  type ComputeWorkspaceCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { digest, fingerprint } from "../Core.ts";
import { bundleBytes } from "../skills/Install.ts";
import { attempt } from "./Failure.ts";
import { runTo } from "./Git.ts";
import {
  baseBytes,
  contentDigest,
  manifestBytes,
  packsOf,
  readBase,
  readManifest,
  type ManifestContent,
} from "./Manifest.ts";
import {
  exists,
  git,
  repository,
  scratch,
  status,
  text,
  worker,
  write,
  type Worker,
} from "./Workspaces.testkit.ts";

const captured = (result: ComputeWorkerResult) => {
  if (result.kind !== "manifest") throw new Error(`Expected a manifest, got ${result.kind}`);
  return result.digest;
};
const pendingApproval = (result: ComputeWorkerResult) => {
  if (result.kind !== "approval") throw new Error(`Expected an approval, got ${result.kind}`);
  return result.exceptions;
};

const fetchBlob = Effect.fn(function* (from: Worker, id: string) {
  const chunks: Buffer[] = [];
  for (let offset = 0; ;) {
    const chunk = yield* from.send({ kind: "fetchBlob", digest: id, offset });
    if (chunk.kind !== "blob") throw new Error("Expected a blob");
    const bytes = Buffer.from(chunk.base64, "base64");
    chunks.push(bytes);
    offset += bytes.length;
    if (chunk.final) return Buffer.concat(chunks);
  }
});

const stageBlob = Effect.fn(function* (
  to: Worker,
  bytes: Uint8Array,
  id: string = digest(bytes),
): Effect.fn.Return<string, ComputeFailure> {
  const size = 192 * 1024;
  for (let offset = 0; ; offset += size) {
    const chunk = bytes.subarray(offset, offset + size);
    const final = offset + size >= bytes.length;
    const base64 = Buffer.from(chunk).toString("base64");
    yield* to.send({ kind: "stageBlob", digest: id, offset, base64, final });
    if (final) return id;
  }
});

/** Everything a snapshot carries, by digest. */
const download = Effect.fn(function* (from: Worker, id: string) {
  const blobs = new Map([[id, yield* fetchBlob(from, id)]]);
  const add = Effect.fn(function* (key: string) {
    const bytes = blobs.get(key) ?? (yield* fetchBlob(from, key));
    blobs.set(key, bytes);
    return bytes;
  });
  const manifest = readManifest(yield* add(id));
  for (const { treeDigest } of manifest.bases) {
    for (const { digest } of packsOf(readBase(yield* add(treeDigest)))) yield* add(digest);
  }
  for (const { value } of [...manifest.entries, ...(manifest.kept?.entries ?? [])])
    if (value.kind === "file") yield* add(value.digest);
  return { manifest, blobs };
});

const upload = Effect.fn(function* (to: Worker, blobs: ReadonlyMap<string, Uint8Array>) {
  for (const bytes of blobs.values()) yield* stageBlob(to, bytes);
});

const { kept: _, digest: __, verifiedAtMs: ___, ...olderFields } = ComputeSnapshotManifest.fields;
/** As a T3 from before the kept folder reads a save. */
const readOlder = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct(olderFields)));

describe("GuestWorkspace", () => {
  it.effect("moves every in-policy change to another worker and leaves secrets behind", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      repository(root);
      const binary = Buffer.from(Array.from({ length: 500_000 }, (_, at) => (at * 7) % 256));
      write(root, "both.txt", "staged\r\n");
      git(root, "add", "both.txt");
      write(root, "both.txt", "staged then edited\r\n");
      git(root, "rm", "-q", "gone.txt");
      NodeFS.rmSync(NodePath.join(root, "lost.txt"));
      NodeFS.chmodSync(NodePath.join(root, "run.sh"), 0o755);
      git(root, "mv", "folder/only.md", "moved.md");
      write(root, "image.bin", binary);
      write(root, "new/deep/file name.md", "new\n");
      NodeFS.symlinkSync("../both.txt", NodePath.join(root, "new", "link"));
      write(root, "ignored/cache", "ignored-secret");
      write(root, "local.env.txt", "ignored-secret");
      write(root, "config/.env.local", "TOKEN=loose-secret\n");
      write(root, ".env", "TOKEN=edited-secret\n");

      const notes = NodePath.join(dir, "notes");
      write(notes, "plan.md", "no repository here\n");
      write(notes, ".env", "TOKEN=plain-secret\n");
      const roots = [root, notes];

      const from = worker(NodePath.join(dir, "state-a"), roots);
      const writer = NodeChildProcess.spawn(
        "sh",
        ["-c", `while :; do echo more >> ${notes}/plan.md; done`],
        { stdio: "ignore" },
      );
      const changing = yield* Effect.flip(from.send({ kind: "capture", revision: 2 }));
      writer.kill("SIGKILL");
      assert.strictEqual(changing.code, "busy");
      write(notes, "plan.md", "no repository here\n");

      const id = captured(yield* from.send({ kind: "capture", revision: 2 }));
      const { manifest, blobs } = yield* download(from, id);
      assert.isFalse(
        manifest.entries.some(({ path }) => path.includes("env") || path.startsWith("ignored")),
      );
      assert.deepStrictEqual(
        manifest.withheld.map(({ root: at, path }) => [at, path]),
        [
          [0, ".env"],
          [0, "config/.env.local"],
          [1, ".env"],
        ],
      );
      assert.strictEqual(manifest.withheldCount, 3);
      for (const bytes of blobs.values()) assert.isFalse(bytes.includes("-secret"));
      const before = status(root);
      const stagedDiff = git(root, "diff", "--cached", "--raw", "--no-abbrev");
      for (const path of roots) NodeFS.renameSync(path, `${path}-old`);

      const to = worker(NodePath.join(dir, "state-b"), roots, "thread-a", "work-b");
      yield* upload(to, blobs);
      const restored = yield* to.send({ kind: "restore", revision: 2, manifest: id });
      assert.strictEqual(restored.kind, "ack");

      const clean = (value: string) =>
        value
          .split("\0")
          .filter((line) => !line.includes(".env") && line !== "? config/")
          .join("\n");
      assert.strictEqual(clean(status(root)), clean(before));
      assert.notInclude(text(root, ".git/config"), "[user]");
      assert.deepStrictEqual(NodeFS.readdirSync(notes), ["plan.md"]);
      assert.strictEqual(text(notes, "plan.md"), "no repository here\n");
      assert.strictEqual(git(root, "diff", "--cached", "--raw", "--no-abbrev"), stagedDiff);
      assert.strictEqual(git(root, "log", "--format=%s"), "second\nfirst\n");
      assert.strictEqual(text(root, "both.txt"), "staged then edited\r\n");
      assert.strictEqual(git(root, "show", ":both.txt"), "staged\n");
      assert.strictEqual(text(root, "same.txt"), "same again\r\n");
      assert.isTrue(NodeFS.readFileSync(NodePath.join(root, "image.bin")).equals(binary));
      assert.strictEqual(NodeFS.statSync(NodePath.join(root, "run.sh")).mode & 0o111, 0o111);
      assert.strictEqual(NodeFS.readlinkSync(NodePath.join(root, "new", "link")), "../both.txt");
      for (const path of ["gone.txt", "lost.txt", "folder", ".env", "config", "ignored"])
        assert.isFalse(exists(root, path), path);
      assert.throws(() => git(root, "show", "HEAD:.env"));
      git(root, "commit", "-qm", "third");
      assert.strictEqual(git(root, "show", "HEAD:both.txt"), "staged\n");

      // The new worker can be replaced in turn, and withheld files do not become deletions.
      const again = captured(yield* to.send({ kind: "capture", revision: 3 }));
      const next = yield* download(to, again);
      assert.isFalse(next.manifest.entries.some(({ path }) => path.includes("env")));
    }).pipe(Effect.scoped),
  );

  it.effect("asks again when approved content changes", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      repository(root);
      write(root, ".env.example", "TOKEN=\n");
      write(root, "plain.md", "plain\n");
      NodeFS.linkSync(NodePath.join(root, "plain.md"), NodePath.join(dir, "outside.md"));
      const guest = worker(NodePath.join(dir, "state"), [root]);
      const { send } = guest;
      const first = pendingApproval(yield* send({ kind: "capture", revision: 2 }));
      assert.deepStrictEqual(
        first.paths.map(({ path }) => path),
        [".env.example", "plain.md"],
      );
      write(root, ".env.example", "TOKEN=changed\n");
      const second = pendingApproval(
        yield* send({ kind: "capture", revision: 2, exceptions: first }),
      );
      assert.notStrictEqual(second.digest, first.digest);
      const id = captured(yield* send({ kind: "capture", revision: 2, exceptions: second }));
      const manifest = readManifest(yield* fetchBlob(guest, id));
      assert.deepStrictEqual(
        manifest.entries.filter((e) => e.approval === "exception").map(({ path }) => path),
        [".env.example", "plain.md"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses links and manifests that leave the root", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      write(root, "note.md", "note\n");
      const guest = worker(NodePath.join(dir, "state"), [root]);
      const { send } = guest;
      const id = captured(yield* send({ kind: "capture", revision: 2 }));
      const { manifest } = yield* download(guest, id);
      const [entry] = manifest.entries;
      if (!entry) throw new Error("Expected an entry");
      const changes = [
        { ...entry, path: "../escaped.md" },
        { ...entry, path: ".git/hooks/post-checkout" },
        { ...entry, path: ".env" },
        { ...entry, value: { kind: "symlink" as const, destination: "../../etc" } },
      ];
      for (const change of changes) {
        const altered = manifestBytes({ ...manifest, entries: [change] });
        const to = worker(NodePath.join(dir, "state-b"), [root], "thread-a", "work-b");
        const bad = yield* stageBlob(to, altered);
        NodeFS.renameSync(root, `${root}-aside`);
        const error: ComputeFailure = yield* Effect.flip(
          to.send({ kind: "restore", revision: 2, manifest: bad }),
        );
        NodeFS.renameSync(`${root}-aside`, root);
        assert.strictEqual(error.code, "snapshot_mismatch");
      }
      NodeFS.symlinkSync("/etc/hostname", NodePath.join(root, "out"));
      const error = yield* Effect.flip(send({ kind: "capture", revision: 3 }));
      assert.strictEqual(error.code, "denied");
    }).pipe(Effect.scoped),
  );

  it.effect("names what only another user can read, and doesn't take it for deleted", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      repository(root);
      write(root, "seeds/sub/start.sql", "start\n");
      git(root, "add", "seeds");
      git(root, "commit", "-q", "-m", "seeds");
      write(root, ".gitignore", "cache/\n");
      write(root, "note.md", "note\n");
      write(root, "owned.log", "log\n");
      const closed = ["seeds", "services/db data", "cache/db"].map((path) =>
        NodePath.join(root, path),
      );
      for (const folder of closed) write(folder, "base/1", "row\n");
      const modes = (folders: number, file: number) => {
        for (const folder of closed) NodeFS.chmodSync(folder, folders);
        NodeFS.chmodSync(NodePath.join(root, "owned.log"), file);
      };
      modes(0o000, 0o000);
      yield* Effect.addFinalizer(() => Effect.sync(() => modes(0o755, 0o644)));
      const guest = worker(NodePath.join(dir, "state"), [root]);
      const { send } = guest;
      const saved = yield* send({ kind: "capture", revision: 2, leaveOut: "unsavable" });
      const { entries, leftOut } = readManifest(yield* fetchBlob(guest, captured(saved)));
      assert.deepStrictEqual(
        leftOut?.files.map(({ path, reason, unreadable }) => [path, reason, unreadable]),
        ["owned.log", "seeds", "seeds/sub/start.sql", "services/db data"].map((path) => [
          path,
          "link",
          true as const,
        ]),
      );
      const paths = entries.map(({ path }) => path);
      assert.includeMembers(paths, [".gitignore", "note.md"]);
      assert.deepStrictEqual(
        paths.filter((path) => /^(seeds|services|cache|owned)/.test(path)),
        [],
      );
      const error = yield* Effect.flip(send({ kind: "capture", revision: 3 }));
      assert.strictEqual(error.code, "denied");
      // Without it Git would list the cache as new files.
      const ignores = NodePath.join(root, ".gitignore");
      NodeFS.chmodSync(ignores, 0o000);
      const blind = yield* Effect.flip(
        send({ kind: "capture", revision: 4, leaveOut: "unsavable" }),
      );
      NodeFS.chmodSync(ignores, 0o644);
      assert.strictEqual(blind.code, "denied");
    }).pipe(Effect.scoped),
  );

  const whole = null;
  const newer = "snapshot_mismatch";
  const unsaved = "unsupported_surface";
  const commitAll = (root: string) => {
    git(root, "add", "-Af");
    git(root, "commit", "-qm", "all");
  };
  it.effect.each<[string, string | null, (root: string) => void, ((root: string) => void)?]>([
    [
      "work that is saved, or ignored by Git",
      whole,
      (root) => {
        write(root, "note.md", "note\n");
        commitAll(root);
        write(root, "loose.md", "loose\n");
        write(root, "ignored/.env", "TOKEN=x\n");
        repository(NodePath.join(root, "ignored/tool"));
        git(root, "branch", "aside");
        git(root, "stash", "-u");
      },
    ],
    ["a change since the save", newer, () => {}, (root) => write(root, "note.md", "later\n")],
    ["a new secret", unsaved, (root) => write(root, "config/server.key", "x")],
    ["a changed secret", unsaved, (root) => write(root, ".env", "TOKEN=new\n")],
    [
      "a committed secret",
      unsaved,
      (root) => {
        write(root, "server.key", "x");
        commitAll(root);
      },
    ],
    [
      "a secret in an earlier commit",
      unsaved,
      (root) => {
        write(root, "server.key", "x");
        commitAll(root);
        git(root, "rm", "-q", "server.key");
        git(root, "commit", "-qm", "gone");
      },
    ],
    [
      "a folder closed to it",
      // Nothing is closed to root, so then it is saved.
      process.getuid?.() === 0 ? whole : unsaved,
      (root) => {
        write(root, "closed/note.md", "note\n");
        NodeFS.chmodSync(NodePath.join(root, "closed"), 0);
      },
    ],
    [
      "a repository in a folder with tracked files",
      unsaved,
      (root) => {
        git(NodePath.join(root, "folder"), "init", "-q");
        commitAll(NodePath.join(root, "folder"));
      },
    ],
    [
      "new files that its case setting hides",
      unsaved,
      (root) => {
        git(root, "config", "core.ignoreCase", "true");
        write(root, "SAME.txt", "another\n");
      },
    ],
    [
      "new files that its own list hides",
      unsaved,
      (root) => {
        git(root, "config", "core.excludesFile", ".git/description");
        write(root, ".git/description", "loose.md\n");
        write(root, "loose.md", "loose\n");
      },
    ],
    ["a tag", unsaved, (root) => void git(root, "tag", "v1")],
    ["a hook", unsaved, (root) => write(root, ".git/hooks/pre-commit", "true\n")],
    ["a remote", unsaved, (root) => void git(root, "remote", "add", "origin", "https://x.test/y")],
    [
      "another worktree",
      unsaved,
      (root) => void git(root, "worktree", "add", "-q", "--no-checkout", "../beside"),
    ],
    [
      "a commit on no branch",
      unsaved,
      (root) => {
        write(root, "note.md", "note\n");
        commitAll(root);
        git(root, "reset", "-q", "--hard", "HEAD^");
      },
    ],
  ])("empties a folder only when all in it is saved: %s", ([, refusal, work, later]) =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const home = NodePath.join(dir, "home");
      const root = NodePath.join(home, "project");
      repository(root);
      const [uid, gid] = [process.getuid!(), process.getgid!()];
      const user = { uid, gid, home, temporary: NodePath.join(dir, "temporary") };
      write(user.temporary, "attachments/note.txt", "x");
      write(home, "own/kept.md", "outside the project\n");
      const stateDir = NodePath.join(dir, "state");
      const from = worker(stateDir, [root], "thread-a", "work-a", user);
      const start = git(root, "rev-parse", "HEAD").trim();
      const first = captured(yield* from.send({ kind: "capture", revision: 1 }));
      const { blobs } = yield* download(from, first);
      NodeFS.renameSync(root, NodePath.join(dir, "source"));
      const restore = { kind: "restore", revision: 1, manifest: first } as const;

      // A copy that was never used goes without a save. One with a save doesn't.
      const unused = worker(stateDir, [root], "thread-a", "work-b", user);
      yield* upload(unused, blobs);
      yield* unused.send(restore);
      yield* unused.send({ kind: "empty", saved: null });
      assert.isFalse(NodeFS.existsSync(root));

      const { send, ...guest } = worker(stateDir, [root], "thread-a", "work-c", user);
      yield* upload({ send, ...guest }, blobs);
      yield* send(restore);
      work(root);
      const capture = { kind: "capture", revision: 2, leaveOut: "unapproved", start } as const;
      const id = captured(yield* send(capture));
      const saved = contentDigest(readManifest(yield* fetchBlob({ send, ...guest }, id)));
      later?.(root);
      const listing = () => NodeChildProcess.spawnSync("find", [dir], { encoding: "utf8" }).stdout;
      const before = listing();
      const refused = yield* Effect.flip(send({ kind: "empty", saved: null }));
      assert.strictEqual(refused.code, "stale_binding");
      const checked = yield* Effect.exit(send({ kind: "empty", saved, check: true }));
      assert.deepStrictEqual(listing(), before);
      const empty = { kind: "empty", saved } as const;
      if (refusal) {
        assert.isTrue(Exit.isFailure(checked));
        assert.strictEqual((yield* Effect.flip(send(empty))).code, refusal);
        assert.deepStrictEqual(listing(), before);
        return;
      }
      assert.isTrue(Exit.isSuccess(checked));
      yield* send(empty);
      assert.isFalse(NodeFS.existsSync(root));
      assert.isFalse(exists(user.temporary, "attachments/note.txt"));
      assert.isTrue(exists(home, "own/kept.md"));
      // Its answer can get lost.
      yield* send(empty);
    }).pipe(Effect.scoped),
  );

  it.effect("saves everything beside what has to stay behind", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      repository(root);
      git(root, "checkout", "-q", "-b", "other");
      git(root, "commit", "-q", "--allow-empty", "-m", "on another branch");
      const other = git(root, "rev-parse", "HEAD").trim();
      git(root, "checkout", "-q", "-");
      git(root, "commit", "-q", "--allow-empty", "-m", "new");
      write(root, "note.md", "note\n");
      write(root, "model.bin", Buffer.alloc(34_000_000, 1));
      write(root, "staged.bin", Buffer.alloc(34_000_000, 2));
      git(root, "add", "staged.bin");
      write(root, "plain.md", "plain\n");
      NodeFS.linkSync(NodePath.join(root, "plain.md"), NodePath.join(dir, "outside.md"));
      NodeFS.symlinkSync("/etc/hostname", NodePath.join(root, "out"));
      repository(NodePath.join(root, "vendor/tool"));
      const guest = worker(NodePath.join(dir, "state"), [root]);
      const { send } = guest;
      const save = Effect.fnUntraced(function* (
        revision: number,
        rest: Partial<Extract<ComputeWorkspaceCommand, { kind: "capture" }>>,
      ) {
        const id = captured(yield* send({ kind: "capture", revision, ...rest }));
        return readManifest(yield* fetchBlob(guest, id));
      });
      const named = ({ leftOut }: ManifestContent) =>
        leftOut?.files.map(({ path, reason }) => [path, reason]);

      const first = yield* save(2, { leaveOut: "unapproved" });
      assert.deepStrictEqual(named(first), [
        ["model.bin", "size"],
        ["out", "link"],
        ["plain.md", "hard_link"],
        ["staged.bin", "size"],
        ["vendor/tool", "repository"],
      ]);
      assert.strictEqual(first.leftOut?.files[0]?.sizeBytes, 34_000_000);
      const paths = first.entries.map(({ path }) => path);
      assert.include(paths, "note.md");
      for (const [path] of named(first) ?? []) assert.notInclude(paths, path);
      assert.strictEqual(first.bases[0]?.commit, git(root, "rev-parse", "HEAD").trim());
      const base = readBase(yield* fetchBlob(guest, first.bases[0]?.treeDigest ?? ""));
      assert.isTrue(
        base.beside?.refs.some((ref) => ref.name === "refs/heads/other" && ref.commit === other),
      );

      // A commit is saved whatever its size. A person is asked only about what they can approve.
      git(root, "commit", "-q", "-m", "large", "staged.bin");
      const ask = { leaveOut: "unsavable" as const };
      const exceptions = pendingApproval(yield* send({ kind: "capture", revision: 3, ...ask }));
      assert.deepStrictEqual(
        exceptions.paths.map(({ path }) => path),
        ["model.bin", "plain.md"],
      );
      const whole = yield* save(3, { ...ask, exceptions });
      assert.deepStrictEqual(named(whole), [
        ["out", "link"],
        ["vendor/tool", "repository"],
      ]);

      // Their yes to a size lasts. One to a link is for what it held then.
      const approved = whole.entries.flatMap((entry) =>
        entry.approval === "exception"
          ? [{ root: entry.root, path: entry.path, digest: fingerprint(entry) }]
          : [],
      );
      write(root, "model.bin", Buffer.alloc(35_000_000, 3));
      NodeFS.writeFileSync(NodePath.join(root, "plain.md"), "changed\n");
      const later = yield* save(4, { leaveOut: "unapproved", approved });
      assert.deepStrictEqual(named(later), [
        ["out", "link"],
        ["plain.md", "hard_link"],
        ["vendor/tool", "repository"],
      ]);
      assert.include(
        later.entries.map(({ path }) => path),
        "model.bin",
      );

      // What stops the whole save has a name.
      git(root, "checkout", "-q", "other");
      write(root, "note.md", "theirs\n");
      write(root, "same.txt", "theirs\n");
      git(root, "add", "note.md", "same.txt");
      git(root, "commit", "-q", "-m", "theirs", "note.md", "same.txt");
      git(root, "checkout", "-q", "-");
      write(root, "note.md", "ours\n");
      git(root, "add", "note.md");
      git(root, "rm", "-q", "same.txt");
      git(root, "commit", "-q", "-m", "ours", "note.md", "same.txt");
      assert.throws(() => git(root, "merge", "other"));
      const merging = send({ kind: "capture", revision: 5, leaveOut: "unapproved", approved });
      assert.strictEqual((yield* Effect.flip(merging)).reason, "merge");
      // As it is, a file in conflict is only a changed one, also one that this side deleted.
      const unfinished = yield* save(5, { leaveOut: "unapproved", approved, unmerged: true });
      assert.deepStrictEqual(
        unfinished.entries.flatMap(({ path, layer, value }) =>
          path === "note.md" || path === "same.txt"
            ? [[path, layer, value.kind === "file" && value.digest]]
            : [],
        ),
        ["note.md", "same.txt"].map((path) => [
          path,
          "worktree",
          digest(NodeFS.readFileSync(NodePath.join(root, path))),
        ]),
      );
      assert.include(text(root, "note.md"), "<<<<<<<");
    }).pipe(Effect.scoped),
  );

  it.effect("publishes nothing until every chunk is present and verified", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      repository(root);
      write(root, "large.bin", Buffer.alloc(400_000, 3));
      const from = worker(NodePath.join(dir, "state-a"), [root]);
      const id = captured(yield* from.send({ kind: "capture", revision: 2 }));
      const { manifest, blobs } = yield* download(from, id);
      const large = manifest.entries.find(({ path }) => path === "large.bin")?.value;
      if (large?.kind !== "file") throw new Error("Expected the large file");
      const restore = { kind: "restore", revision: 2, manifest: id } as const;
      const parent = () => NodeFS.readdirSync(dir).filter((name) => name.startsWith("."));

      const stateB = NodePath.join(dir, "state-b");
      const other = worker(stateB, [root], "thread-b", "work-b");
      yield* upload(other, blobs);
      assert.deepInclude(yield* Effect.flip(other.send(restore)), {
        code: "busy",
        reason: "roots",
      });
      assert.isTrue(exists(root, "large.bin"));
      NodeFS.renameSync(root, `${root}-old`);

      const to = worker(stateB, [root], "thread-a", "work-c");
      const bytes = blobs.get(large.digest) ?? Buffer.alloc(0);
      yield* upload(to, new Map([...blobs].filter(([key]) => key !== large.digest)));
      const corrupt = Buffer.from(bytes);
      corrupt[300_000] = 9;
      const rejected = yield* Effect.flip(stageBlob(to, corrupt, large.digest));
      assert.strictEqual(rejected.code, "snapshot_mismatch");
      assert.strictEqual((yield* Effect.flip(to.send(restore))).code, "snapshot_mismatch");
      assert.isFalse(NodeFS.existsSync(root));
      assert.deepStrictEqual(parent(), []);

      // A crash can leave a private build behind. The next restore clears it.
      NodeFS.mkdirSync(NodePath.join(dir, ".t3-restore-crashed"));
      // A sender that gave up can leave a write running while its retry starts.
      const small = Buffer.from("sent twice\n");
      yield* Effect.all([stageBlob(to, small), stageBlob(to, small)], { concurrency: 2 });
      yield* stageBlob(to, bytes);
      yield* to.send(restore);
      assert.deepStrictEqual(parent(), []);
      write(root, "after.md", "kept by a repeated request\n");
      yield* to.send(restore);
      assert.isTrue(exists(root, "after.md"));

      // Another copy for the same thread keeps the replaced files.
      const copy = worker(stateB, [root], "thread-a", "work-d");
      yield* upload(copy, blobs);
      yield* copy.send(restore);
      assert.isFalse(exists(root, "after.md"));
      const kept = NodeFS.readdirSync(dir).find((name) => name.startsWith("work.t3-previous-"));
      assert.isTrue(exists(NodePath.join(dir, kept ?? "missing"), "after.md"));
    }).pipe(Effect.scoped),
  );

  it.effect("empties the copy it is asked for and nothing of another workspace", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const home = NodePath.join(dir, "home");
      const root = NodePath.join(home, "work");
      const beside = `${root}-command`;
      repository(root);
      const from = worker(NodePath.join(dir, "state-a"), [root]);
      const id = captured(yield* from.send({ kind: "capture", revision: 2 }));
      const state = NodePath.join(dir, "state-b");
      const [uid, gid] = [process.getuid!(), process.getgid!()];
      const user = { uid, gid, home, temporary: NodePath.join(dir, "temporary") };
      write(user.temporary, "attachments/note.txt", "x");
      write(home, ".cache/download", "x");
      const copy = worker(state, [beside], "thread-a", "command", user);
      yield* upload(copy, (yield* download(from, id)).blobs);
      yield* copy.send({ kind: "restore", revision: 2, manifest: id });
      const empty = { kind: "empty", saved: null, folderOnly: true } as const;
      yield* worker(state, [beside], "thread-a", "another").send(empty);
      assert.isTrue(exists(beside, "same.txt"));
      yield* copy.send(empty);
      assert.isFalse(NodeFS.existsSync(beside));
      assert.isTrue(exists(root, "same.txt"));
      assert.isTrue(exists(user.temporary, "attachments/note.txt"));
      assert.isTrue(exists(home, ".cache/download"));
      assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(state, "roots")), []);
    }).pipe(Effect.scoped),
  );

  it.effect("saves the thread's kept folder, brings it back to that thread and to no other", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const home = NodePath.join(dir, "t3-0123abcd");
      const [root, keep] = [NodePath.join(home, "project"), NodePath.join(home, "keep")];
      const roots = [root];
      repository(root);
      const from = worker(NodePath.join(dir, "state-a"), roots);
      const capture = (revision: number) =>
        from
          .send({ kind: "capture", revision, leaveOut: "unapproved", quick: true })
          .pipe(Effect.flatMap((result) => download(from, captured(result))));

      // Without the folder, a save has the digest it always had.
      const { manifest: without } = yield* capture(2);
      assert.isUndefined(without.kept);
      const { bases, entries, withheld, withheldCount, leftOut } = without;
      assert.strictEqual(
        contentDigest(without),
        fingerprint([bases, entries, withheld, withheldCount, leftOut]),
      );

      const picture = Buffer.from([0x89, 0x50, 0, 0xff, 0xfe]);
      write(keep, "designs/Plan v2.md", "the plan\n");
      write(keep, "shot.png", picture);
      NodeFS.symlinkSync("designs/Plan v2.md", NodePath.join(keep, "latest"));
      git(keep, "init", "-q");
      write(keep, ".env", "TOKEN=kept-secret\n");
      write(keep, "large.bin", Buffer.alloc(25 * 1024 ** 2 + 1));
      // Git's ignore files have no say here: nobody would hear that the file is lost.
      write(keep, "designs/.gitignore", "*.csv\n");
      write(keep, "designs/data.csv", "a,b\n");
      for (let at = 0; at < 2_000; at++) write(keep, `deep/node_modules/${at}.js`, "");
      for (let at = 0; at < 5; at++)
        NodeFS.symlinkSync("../0.js", NodePath.join(keep, `deep/node_modules/a${at}`));
      NodeFS.symlinkSync("../project/.env", NodePath.join(keep, "out"));
      NodeFS.linkSync(NodePath.join(root, ".env"), NodePath.join(keep, "second-name"));
      const saved = yield* capture(3);
      const { kept } = saved.manifest;
      assert.deepStrictEqual(
        [
          kept?.threadId,
          kept?.entries.map(({ path }) => path).filter((path) => !path.startsWith("deep/")),
        ],
        [
          "thread-a",
          ["designs/.gitignore", "designs/Plan v2.md", "designs/data.csv", "latest", "shot.png"],
        ],
      );
      assert.strictEqual(kept?.entries.length, 2_000);
      NodeFS.rmSync(NodePath.join(keep, "deep"), { recursive: true });
      assert.deepStrictEqual(
        kept?.leftOut?.files
          .map(({ path, reason }) => [path, reason])
          .filter(([path]) => !path?.startsWith("deep/")),
        [
          [".env", "name"],
          [".git", "repository"],
          ["large.bin", "size"],
          ["out", "link"],
          ["second-name", "hard_link"],
        ],
      );
      assert.notStrictEqual(contentDigest(saved.manifest), contentDigest(without));
      for (const bytes of saved.blobs.values()) assert.isFalse(bytes.includes("kept-secret"));

      // A T3 from before the folder reads the same bytes, and the digest names them.
      const id = digest(manifestBytes(saved.manifest));
      const older = yield* readOlder(saved.blobs.get(id)?.toString("utf8"));
      assert.deepStrictEqual(older.entries, saved.manifest.entries);

      const [index, project] = [status(root), text(root, "same.txt")];
      const restored = Effect.fn(function* (thread: string, own?: true) {
        NodeFS.rmSync(home, { recursive: true });
        const to = worker(NodePath.join(dir, `state-${thread}`), roots, thread, `work-${thread}`);
        yield* upload(to, saved.blobs);
        yield* to.send({ kind: "restore", revision: 3, manifest: id, ...(own && { kept: id }) });
        assert.strictEqual(text(root, "same.txt"), project);
        return to;
      });
      yield* restored("thread-b");
      assert.deepStrictEqual(NodeFS.readdirSync(keep), []);
      const again = yield* restored("thread-a", true);
      assert.strictEqual(status(root), index);
      const back = NodeFS.readdirSync(keep).sort();
      assert.deepStrictEqual(back, ["deep", "designs", "latest", "shot.png"]);
      assert.strictEqual(text(keep, "latest"), "the plan\n");
      assert.deepStrictEqual(NodeFS.readFileSync(NodePath.join(keep, "shot.png")), picture);

      // A folder that can't be read never keeps the project from its save.
      NodeFS.rmSync(keep, { recursive: true });
      NodeFS.symlinkSync(root, keep);
      const unread = yield* download(
        again,
        captured(yield* again.send({ kind: "capture", revision: 4, leaveOut: "unapproved" })),
      );
      assert.deepStrictEqual(unread.manifest.kept, {
        threadId: ThreadId.make("thread-a"),
        entries: [],
        older: "unread",
      });
    }),
  );

  it.live("saves the project although something keeps writing to the kept folder", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const home = NodePath.join(dir, "t3-0123abcd");
      const [root, keep] = [NodePath.join(home, "project"), NodePath.join(home, "keep")];
      repository(root);
      write(keep, "log.txt", "one\n");
      const from = worker(NodePath.join(dir, "state"), [root]);
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeChildProcess.spawn("sh", ["-c", `while :; do echo more >> ${keep}/log.txt; done`], {
            stdio: "ignore",
          }),
        ),
        (process) => Effect.sync(() => process.kill("SIGKILL")),
      );
      assert.isUndefined(writer.exitCode ?? undefined);
      write(root, "note.md", "work\n");
      const id = captured(
        yield* from.send({ kind: "capture", revision: 2, leaveOut: "unapproved" }),
      );
      const { manifest } = yield* download(from, id);
      assert.include(
        manifest.entries.map(({ path }) => path),
        "note.md",
      );
      assert.strictEqual(manifest.kept?.older, "late");
    }),
  );

  it.effect("reads only what changed for a quick save, and misses nothing", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      const state = NodePath.join(dir, "state-b");
      repository(root);
      const from = worker(NodePath.join(dir, "state-a"), [root]);
      const manifest = captured(yield* from.send({ kind: "capture", revision: 2 }));
      const { blobs } = yield* download(from, manifest);
      NodeFS.renameSync(root, `${root}-old`);
      const to = worker(state, [root]);
      yield* upload(to, blobs);
      yield* to.send({ kind: "restore", revision: 2, manifest });

      const save = Effect.fn(function* (quick: boolean) {
        const command = { kind: "capture", revision: 3, ...(quick && { quick: true as const }) };
        const { entries } = readManifest(
          yield* fetchBlob(to, captured(yield* to.send(command as ComputeWorkspaceCommand))),
        );
        return Object.fromEntries(
          // Git itself holds the others with other line endings.
          entries.flatMap(({ path, value }) =>
            value.kind === "file" && !path.endsWith(".txt") ? [[path, value.digest]] : [],
          ),
        );
      });
      const list = NodePath.join(state, "workspaces", digest("work-a"), "known.json");
      const edit = (
        change: (path: string, leaf: { object: string; value: { digest: string } }) => void,
      ) => {
        const known = JSON.parse(NodeFS.readFileSync(list, "utf8"));
        for (const [path, leaf] of known.files) {
          // The files are too new to count as quiet when they were read.
          leaf.stats.readAtMs = leaf.stats.changedAtMs + 1000;
          change(NodePath.relative(root, path), leaf);
        }
        NodeFS.writeFileSync(list, JSON.stringify(known));
      };

      // Same size and time as before, so only the time that nobody can set tells.
      const file = NodePath.join(root, "folder/only.md");
      const { atime, mtime, size } = NodeFS.statSync(file);
      const content = "FOLDER\n";
      assert.strictEqual(content.length, size);
      edit(() => {});
      NodeFS.writeFileSync(file, content);
      NodeFS.utimesSync(file, atime, mtime);
      const changed = { "folder/only.md": digest(content) };
      assert.deepStrictEqual(yield* save(true), changed);

      // A wrong list shows who goes by it.
      edit((path, leaf) => {
        if (path === "run.sh") leaf.object = "0".repeat(40);
      });
      assert.hasAllKeys(yield* save(true), ["run.sh", "folder/only.md"]);
      const wrong = NodeFS.readFileSync(list);
      assert.deepStrictEqual(yield* save(false), changed);
      assert.deepStrictEqual(yield* save(true), changed);
      NodeFS.writeFileSync(list, wrong.subarray(0, 700));
      assert.deepStrictEqual(yield* save(true), changed);

      // Content that went unseen isn't what the list says, and can't be saved as that.
      NodeFS.writeFileSync(list, wrong);
      edit((path, leaf) => {
        if (path === "run.sh") leaf.value.digest = digest("before");
      });
      assert.deepStrictEqual(yield* save(true), changed);
      assert.notInclude(NodeFS.readFileSync(list, "utf8"), digest("before"));

      // The second write leaves the file's times alone.
      const mapped = NodeChildProcess.spawn("python3", [
        "-uc",
        `import mmap
with open(${JSON.stringify(file)}, "r+b") as f: m = mmap.mmap(f.fileno(), 0)
for c in b"12": m[0] = c; print(c); input()`,
      ]);
      const wrote = mapped.stdout[Symbol.asyncIterator]();
      yield* Effect.promise(() => wrote.next());
      const before = NodeFS.statSync(file, { bigint: true }).ctimeNs;
      yield* save(true);
      assert.deepStrictEqual(yield* save(true), {
        "folder/only.md": digest(`1${content.slice(1)}`),
      });
      mapped.stdin.write("\n");
      yield* Effect.promise(() => wrote.next());
      assert.strictEqual(NodeFS.statSync(file, { bigint: true }).ctimeNs, before);
      assert.deepStrictEqual(yield* save(true), {
        "folder/only.md": digest(`2${content.slice(1)}`),
      });
      mapped.kill();
    }).pipe(Effect.scoped),
  );

  it.live("gives up on a child that a job has stopped", () =>
    Effect.gen(function* () {
      const output = new NodeStream.PassThrough().resume();
      const options = { cwd: "/", timeoutMs: 200 };
      const run = () => runTo("sh", ["-c", "kill -STOP $$"], options, output);
      assert.strictEqual((yield* Effect.flip(attempt(run))).code, "unavailable");

      // So is one that nobody waits for any more.
      const left = new NodeStream.PassThrough();
      const long = ["-c", "echo started; exec sleep 60"];
      const reading = yield* attempt((signal) =>
        runTo("sh", long, { cwd: "/", signal }, left),
      ).pipe(Effect.forkChild);
      yield* Effect.promise(() => new Promise((resolve) => left.once("readable", resolve)));
      const closed = new Promise((resolve) => left.resume().once("close", resolve));
      yield* Fiber.interrupt(reading);
      yield* Effect.promise(() => closed);
    }),
  );

  it.effect("rejects a base whose content does not match its commit", () =>
    Effect.gen(function* () {
      const dir = yield* scratch;
      const root = NodePath.join(dir, "work");
      repository(root);
      const from = worker(NodePath.join(dir, "state-a"), [root]);
      const id = captured(yield* from.send({ kind: "capture", revision: 2 }));
      const { manifest, blobs } = yield* download(from, id);
      const [base] = manifest.bases;
      const record = readBase(blobs.get(base?.treeDigest ?? "") ?? Buffer.alloc(0));
      const forged = baseBytes({ ...record, commit: "0".repeat(40) });
      NodeFS.renameSync(root, `${root}-old`);
      const to = worker(NodePath.join(dir, "state-b"), [root], "thread-a", "work-b");
      yield* upload(to, blobs);
      yield* stageBlob(to, forged);
      const altered = yield* stageBlob(
        to,
        manifestBytes({
          ...manifest,
          bases: [{ root, commit: "0".repeat(40), treeDigest: digest(forged) }],
        }),
      );
      yield* Effect.flip(to.send({ kind: "restore", revision: 2, manifest: altered }));
      assert.isFalse(NodeFS.existsSync(root));
    }).pipe(Effect.scoped),
  );
});

// Needs root and a second account. Without them:
// unshare --user --map-root-user --map-auto --mount --pid --fork --mount-proc vp test run <this file>
describe.runIf(process.getuid?.() === 0)("GuestWorkspace as root", () => {
  it.effect("gives restored files to the job user and keeps its own from them", () =>
    Effect.gen(function* () {
      const user = { uid: 1000, gid: 1000 };
      const as = (command: string, cwd = "/") =>
        NodeChildProcess.spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", ...user });
      const dir = yield* scratch;
      NodeFS.chmodSync(dir, 0o755);
      // The job user may not reach the developer's own Node.
      const node = process.execPath;
      yield* Effect.addFinalizer(() => Effect.sync(() => void (process.execPath = node)));
      process.execPath = NodePath.join(dir, "node");
      NodeFS.copyFileSync(node, process.execPath);
      const home = NodePath.join(dir, "home");
      NodeFS.mkdirSync(home);
      const root = NodePath.join(home, "work");
      repository(root);
      write(root, "new.md", "new\n");
      const stateDir = NodePath.join(dir, "state");
      const from = worker(stateDir, [root], "thread-a", "work-a", user);
      NodeChildProcess.execFileSync("chown", ["-R", "1000:1000", home]);

      // Config in the job's repository runs as the job user or not at all.
      const marker = NodePath.join(home, "ran-as");
      as(`git config filter.x.clean 'id -u > ${marker}; cat'`, root);
      as("echo '* filter=x' > .git/info/attributes", root);
      const id = captured(yield* from.send({ kind: "capture", revision: 2 }));
      if (NodeFS.existsSync(marker))
        assert.strictEqual(NodeFS.readFileSync(marker, "utf8").trim(), "1000");
      const { manifest, blobs } = yield* download(from, id);
      const [base] = manifest.bases;
      if (!base) throw new Error("Expected a base");

      // Some sandboxes let a job link a file it cannot read into its own folder.
      const secret = NodePath.join(dir, "root-only");
      NodeFS.writeFileSync(secret, "root-secret", { mode: 0o600 });
      for (const path of ["new.md", "same.txt", ".git/shallow", ".git/info/exclude"]) {
        const linked = NodePath.join(root, path);
        const aside = `${linked}-aside`;
        const present = NodeFS.existsSync(linked);
        if (present) NodeFS.renameSync(linked, aside);
        NodeFS.linkSync(secret, linked);
        const result = yield* Effect.exit(from.send({ kind: "capture", revision: 3 }));
        if (!path.startsWith(".git")) assert.isTrue(Exit.isFailure(result), path);
        assert.notInclude(JSON.stringify(result), "root-secret");
        const kept = NodeChildProcess.spawnSync("grep", ["-r", "root-secret", stateDir]);
        assert.strictEqual(kept.status, 1, path);
        NodeFS.rmSync(linked);
        if (present) NodeFS.renameSync(aside, linked);
      }
      assert.strictEqual(NodeFS.statSync(secret).uid, 0);
      NodeFS.renameSync(root, `${root}-old`);

      const to = worker(stateDir, [root], "thread-a", "work-b", user);
      yield* upload(to, blobs);
      const restore = { kind: "restore", revision: 2, manifest: id } as const;
      NodeFS.mkdirSync(root);
      NodeChildProcess.execFileSync("mount", ["-t", "tmpfs", "tmpfs", root]);
      const mounted = yield* Effect.flip(to.send(restore));
      assert.strictEqual(mounted.code, "unsupported_surface");
      NodeChildProcess.execFileSync("umount", [root]);

      // A job can swap the folder above its root for a link at any moment.
      const outside = NodePath.join(dir, "outside");
      NodeFS.mkdirSync(NodePath.join(outside, "work"), { recursive: true });
      write(outside, "work/kept", "root's own\n");
      write(outside, ".t3-restore-old/kept", "root's own\n");
      const listing = () =>
        NodeChildProcess.execFileSync("find", [outside, "-printf", "%p %U %m %T@\\n"], {
          encoding: "utf8",
        });
      const untouched = listing();
      const nested = NodePath.join(home, "nested");
      const inner = worker(stateDir, [NodePath.join(nested, "work")], "thread-a", "work-c", user);
      const moved = { ...manifest, bases: [{ ...base, root: NodePath.join(nested, "work") }] };
      yield* upload(inner, blobs);
      const swapped = yield* stageBlob(inner, manifestBytes(moved));
      const swapping = { kind: "restore", revision: 2, manifest: swapped } as const;
      as(`ln -s ${outside} ${nested}`);
      yield* Effect.flip(inner.send(swapping));
      as(`rm ${nested} && mkdir ${nested}`);
      const swapper = NodeChildProcess.spawn(
        "sh",
        [
          "-c",
          `while :; do mv -T ${nested} ${nested}-real; ln -s ${outside} ${nested}; rm ${nested}; mv -T ${nested}-real ${nested}; done`,
        ],
        { ...user, stdio: "ignore" },
      );
      for (let tries = 0; tries < 5; tries++) yield* Effect.exit(inner.send(swapping));
      swapper.kill("SIGKILL");
      assert.strictEqual(listing(), untouched);

      yield* to.send(restore);

      const foreign = as(`find ${root} ! -uid 1000 -o ! -gid 1000`);
      assert.deepStrictEqual([foreign.status, foreign.stdout], [0, ""]);
      assert.strictEqual(as("git status --porcelain", root).stdout, "?? new.md\n");
      assert.strictEqual(as("echo more >> new.md && git add new.md", root).status, 0);
      assert.notStrictEqual(as(`ls ${stateDir}/workspaces`).status, 0);
      assert.notStrictEqual(as(`touch ${stateDir}/roots/x`).status, 0);

      const script = Buffer.from("#!/bin/sh\necho approved\n");
      const index = Buffer.from("index\n");
      const bundle = bundleBytes({
        repository: "https://example.test/approved/skills.git",
        commit: "c".repeat(40),
        selection: ["build"],
        homes: {
          codex: ".codex/skills",
          claude: ".claude/skills",
          antigravity: ".gemini/AGENTS.md",
        },
        files: [
          { path: ".gemini/AGENTS.md", bytes: index, executable: false },
          { path: "skills/build/go.sh", bytes: script, executable: true },
        ].map(({ bytes, ...file }) => ({
          ...file,
          digest: digest(bytes),
          sizeBytes: bytes.length,
        })),
      });
      yield* stageBlob(to, script);
      yield* stageBlob(to, index);
      const installed = yield* stageBlob(to, bundle);
      yield* to.send({ kind: "installSkills", manifest: installed });
      NodeFS.chmodSync(stateDir, 0o711);
      const folder = NodePath.join(stateDir, "skills", installed, "home/skills/build");
      assert.strictEqual(as(`${folder}/go.sh`).stdout, "approved\n");
      for (const command of [
        `echo x >> ${folder}/go.sh`,
        `chmod u+w ${folder}/go.sh`,
        `rm -f ${folder}/go.sh`,
        `touch ${folder}/x`,
        `mv ${stateDir}/skills/${installed} ${stateDir}/skills/x`,
      ])
        assert.notStrictEqual(as(command).status, 0, command);
      assert.strictEqual(NodeFS.readFileSync(`${folder}/go.sh`, "utf8"), script.toString());
    }).pipe(Effect.scoped),
  );
});
