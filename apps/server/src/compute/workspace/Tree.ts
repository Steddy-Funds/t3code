// oxlint-disable effecttsgo/node-builtin-import -- Captures need descriptor checks, O_NOFOLLOW and exact modes.
import type { ComputeDigest, ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { digest, failure } from "../Core.ts";
import { rootDirectory } from "../worker/Files.ts";
import { isMissing, type Blobs } from "./Blobs.ts";
import { git, gitBlobs, gitLine, gitRecords, type GitOptions, type JobUser } from "./Git.ts";
import { contentPolicy, namePolicy, safeLink, validPath, type PathPolicy } from "./Policy.ts";

type Value = ComputeSnapshotEntry["value"];

export interface Change {
  readonly path: string;
  readonly layer: ComputeSnapshotEntry["layer"];
  readonly value: Value;
  readonly policy: Exclude<PathPolicy, "withheld">;
}

export interface RootState {
  readonly git: boolean;
  readonly branch: string | null;
  readonly commit: string | null;
  readonly changes: readonly Change[];
  /** Files that stay behind because of their names. Ignored files are not listed. */
  readonly withheld: readonly string[];
}

interface Leaf {
  readonly signature: string;
  readonly changedAtMs: number;
  readonly readAtMs: number;
  readonly value: Extract<Value, { kind: "file" | "symlink" }>;
  readonly object: string;
  readonly hardLinked: boolean;
}

interface Entry {
  readonly mode: string;
  readonly object: string;
  readonly skipped: boolean;
}

const gitlink = "160000";
const symlink = "120000";

export const unsupportedRoot = () => failure("unsupported_surface", "workspace");

/** Reuses a hash only for a file that was already quiet when it was read. */
export type LeafCache = Map<string, Leaf>;

async function readLeaf(
  root: string,
  path: string,
  algorithm: string,
  parents: Map<string, boolean>,
  cache: LeafCache,
  save?: (bytes: AsyncIterable<Buffer>) => Promise<void>,
): Promise<Leaf | null> {
  const absolute = NodePath.join(root, path);
  const parent = NodePath.dirname(absolute);
  let real = parents.get(parent);
  if (real === undefined) {
    real = (await NodeFSP.realpath(parent).catch(() => null)) === parent;
    parents.set(parent, real);
  }
  if (!real) return null;
  let stats: NodeFS.BigIntStats;
  try {
    stats = await NodeFSP.lstat(absolute, { bigint: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (stats.isDirectory()) return null;
  const signatureOf = (s: NodeFS.BigIntStats) =>
    [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs, s.nlink].join(":");
  const signature = signatureOf(stats);
  const known = cache.get(absolute);
  if (!save && known?.signature === signature && known.changedAtMs < known.readAtMs - 100)
    return known;
  // oxlint-disable-next-line effecttsgo/global-date -- Compared with file times, which follow the wall clock.
  const readAtMs = Date.now();
  const base = {
    signature,
    readAtMs,
    changedAtMs: Number(stats.ctimeMs),
    hardLinked: stats.nlink > 1n,
  };
  const object = (size: number) => NodeCrypto.createHash(algorithm).update(`blob ${size}\0`);
  let leaf: Leaf;
  if (stats.isSymbolicLink()) {
    const destination = await NodeFSP.readlink(absolute);
    leaf = {
      ...base,
      hardLinked: false,
      value: { kind: "symlink", destination },
      object: object(Buffer.byteLength(destination)).update(destination).digest("hex"),
    };
  } else {
    if (!stats.isFile()) throw unsupportedRoot();
    const file = await NodeFSP.open(
      absolute,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
    );
    try {
      // The descriptor must be the file that was checked, not one swapped in under the same name.
      if (
        signatureOf(await file.stat({ bigint: true })) !== signature ||
        (NodeFS.existsSync("/proc/self/fd") &&
          (await NodeFSP.readlink(`/proc/self/fd/${file.fd}`)) !== absolute)
      )
        throw failure("busy", "workspace");
      const content = NodeCrypto.createHash("sha256");
      const blob = object(Number(stats.size));
      let sizeBytes = 0;
      const chunks = async function* () {
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          const bytes = chunk as Buffer;
          sizeBytes += bytes.length;
          content.update(bytes);
          blob.update(bytes);
          yield bytes;
        }
      };
      if (save) await save(chunks());
      else for await (const _ of chunks());
      if (
        sizeBytes !== Number(stats.size) ||
        signatureOf(await file.stat({ bigint: true })) !== signature
      )
        throw failure("busy", "workspace");
      leaf = {
        ...base,
        object: blob.digest("hex"),
        value: {
          kind: "file",
          digest: content.digest("hex"),
          sizeBytes,
          executable: (stats.mode & 0o100n) !== 0n,
        },
      };
    } finally {
      await file.close();
    }
  }
  cache.set(absolute, leaf);
  return leaf;
}

const modeOf = (value: Leaf["value"]) =>
  value.kind === "symlink" ? symlink : value.executable ? "100755" : "100644";

export async function headEntries(commit: string, options: GitOptions) {
  const entries = new Map<string, Entry>();
  for (const record of await gitRecords(["ls-tree", "-r", "-z", "--full-tree", commit], options)) {
    const match = /^(\d{6}) \w+ ([0-9a-f]+)\t([^]+)$/.exec(record);
    if (!match?.[1] || !match[2] || !match[3]) throw unsupportedRoot();
    entries.set(match[3], { mode: match[1], object: match[2], skipped: false });
  }
  return entries;
}

export async function indexEntries(options: GitOptions) {
  const entries = new Map<string, Entry>();
  for (const record of await gitRecords(["ls-files", "-z", "--stage", "-t"], options)) {
    const match = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([^]+)$/.exec(record);
    // An unfinished merge has no single index version to restore.
    if (!match?.[2] || !match[3] || !match[5] || match[4] !== "0") throw unsupportedRoot();
    entries.set(match[5], { mode: match[2], object: match[3], skipped: match[1] === "S" });
  }
  return entries;
}

async function repository(root: string, user: JobUser | undefined) {
  const options: GitOptions = { cwd: root, user };
  const dotGit = await NodeFSP.lstat(NodePath.join(root, ".git")).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const top = await gitLine(["rev-parse", "--show-toplevel"], { ...options, allow: [128] });
  // A folder inside a repository, or a broken repository, would lose its index.
  if (dotGit ? top !== root : top !== null) throw unsupportedRoot();
  return dotGit !== null;
}

export function withheldPaths(paths: Iterable<string>) {
  // Git lists a nested repository as a folder.
  const found = [...new Set(paths)]
    .map((path) => path.replace(/\/$/, ""))
    .filter((path) => namePolicy(path) === "withheld");
  if (!found.every(validPath)) throw unsupportedRoot();
  return found.sort();
}

async function empty(path: string) {
  return (await NodeFSP.readdir(path).catch(() => [])).length === 0;
}

async function compare(
  root: string,
  options: GitOptions,
  tracked: boolean,
  cache: LeafCache,
): Promise<RootState> {
  const commit = tracked
    ? await gitLine(["rev-parse", "-q", "--verify", "HEAD^{commit}"], { ...options, allow: [1] })
    : null;
  const branch = tracked
    ? await gitLine(["symbolic-ref", "-q", "--short", "HEAD"], { ...options, allow: [1] })
    : null;
  const algorithm = tracked
    ? ((await gitLine(["rev-parse", "--show-object-format"], options)) ?? "sha1")
    : "sha1";
  const head = commit ? await headEntries(commit, options) : new Map<string, Entry>();
  const index = tracked ? await indexEntries(options) : new Map<string, Entry>();
  const changes: Change[] = [];
  const add = (path: string, layer: Change["layer"], value: Value, policy: PathPolicy) => {
    if (policy === "withheld") return;
    if (!validPath(path)) throw unsupportedRoot();
    if (value.kind === "symlink" && !safeLink(path, value.destination))
      throw failure("denied", "roots");
    changes.push({ path, layer, value, policy });
  };

  const staged = new Map<string, string[]>();
  for (const path of new Set([...head.keys(), ...index.keys()])) {
    const before = head.get(path);
    const after = index.get(path);
    if (before?.mode === after?.mode && before?.object === after?.object) continue;
    if (before?.mode === gitlink || after?.mode === gitlink) throw unsupportedRoot();
    if (!after) add(path, "index", { kind: "deleted" }, namePolicy(path));
    else if (namePolicy(path) !== "withheld")
      staged.set(after.object, [...(staged.get(after.object) ?? []), path]);
  }
  await gitBlobs([...staged.keys()], options, async (id, bytes) => {
    for (const path of staged.get(id) ?? []) {
      const { mode } = index.get(path) ?? { mode: "" };
      add(
        path,
        "index",
        mode === symlink
          ? { kind: "symlink", destination: bytes.toString("utf8") }
          : {
              kind: "file",
              digest: digest(bytes),
              sizeBytes: bytes.length,
              executable: mode === "100755",
            },
        contentPolicy(path, { sizeBytes: bytes.length, tracked: head.has(path) }),
      );
    }
  });

  const parents = new Map<string, boolean>();
  const others = await gitRecords(["ls-files", "-z", "--others", "--exclude-standard"], options);
  const paths = [...index.keys(), ...others];
  const withheld = withheldPaths([...head.keys(), ...paths]);
  let next = 0;
  const work = async () => {
    for (let path = paths[next++]; path !== undefined; path = paths[next++]) {
      const entry = index.get(path);
      if (entry?.mode === gitlink) {
        if (!(await empty(NodePath.join(root, path)))) throw unsupportedRoot();
        continue;
      }
      // A nested repository is listed as a folder and would lose its own history.
      if (path.endsWith("/")) {
        if (namePolicy(path.slice(0, -1)) === "withheld") continue;
        throw unsupportedRoot();
      }
      if (namePolicy(path) === "withheld") continue;
      const leaf = await readLeaf(root, path, algorithm, parents, cache);
      if (!leaf) {
        if (entry && !entry.skipped) add(path, "worktree", { kind: "deleted" }, namePolicy(path));
        continue;
      }
      if (entry && entry.object === leaf.object && entry.mode === modeOf(leaf.value)) continue;
      add(
        path,
        "worktree",
        leaf.value,
        contentPolicy(path, {
          sizeBytes: leaf.value.kind === "file" ? leaf.value.sizeBytes : 0,
          hardLinked: leaf.hardLinked,
          tracked: entry !== undefined,
        }),
      );
    }
  };
  await Promise.all(Array.from({ length: 8 }, work));
  changes.sort((a, b) =>
    a.path === b.path ? (a.layer < b.layer ? -1 : 1) : a.path < b.path ? -1 : 1,
  );
  return { git: tracked, branch, commit, changes, withheld };
}

/** What differs from the base commit, split between the index and the worktree. */
export async function readRoot(
  root: string,
  user: JobUser | undefined,
  cache: LeafCache = new Map(),
): Promise<RootState> {
  await rootDirectory([root], root);
  if (await repository(root, user)) return compare(root, { cwd: root, user }, true, cache);
  // Git still applies ignore files to a plain folder, given an empty repository to hold no state.
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-workspace-"));
  try {
    await git(["init", "-q", "--bare", "--template=", scratch], { cwd: scratch });
    await NodeFSP.chmod(scratch, 0o755);
    return await compare(root, { cwd: root, user, gitDir: scratch }, false, cache);
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

/** Copies every changed file into `blobs`. A file that no longer matches its entry fails as busy. */
export async function saveChanges(
  root: string,
  user: JobUser | undefined,
  { changes, git: tracked }: RootState,
  blobs: Blobs,
) {
  const objects = new Map<string, ComputeDigest>();
  const options: GitOptions = { cwd: root, user };
  const index = tracked ? await indexEntries(options) : null;
  for (const { path, layer, value } of changes) {
    if (value.kind !== "file" || (await blobs.size(value.digest)) !== null) continue;
    if (layer === "worktree") {
      await blobs.create(async (temporary) => {
        const saved = await readLeaf(root, path, "sha1", new Map(), new Map(), async (chunks) => {
          await NodeFSP.writeFile(temporary, chunks, { mode: 0o600 });
        });
        if (!saved) throw failure("busy", "workspace");
      }, value.digest);
      continue;
    }
    const entry = index?.get(path);
    if (!entry) throw failure("busy", "workspace");
    objects.set(entry.object, value.digest);
  }
  await gitBlobs([...objects.keys()], options, async (id, bytes) => {
    if ((await blobs.put(bytes)) !== objects.get(id)) throw failure("busy", "workspace");
  });
}
