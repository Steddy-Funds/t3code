// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest compares Git and file content by hash.
import type { ComputeDigest, ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { failure } from "../Core.ts";
import { rootDirectory } from "../worker/Files.ts";
import type { Blobs } from "./Blobs.ts";
import { git, gitBlobs, gitLine, gitRecords, runTo, type GitOptions, type JobUser } from "./Git.ts";
import {
  exceptionReason,
  largeFile,
  mayLack,
  safeLink,
  sandboxPolicy,
  validPath,
  type ExceptionReason,
  type LeftReason,
} from "./Policy.ts";
import { readFiles, type FileStats, type Found } from "./Reader.ts";

type Value = ComputeSnapshotEntry["value"];

export interface Change {
  readonly path: string;
  readonly layer: ComputeSnapshotEntry["layer"];
  readonly value: Value;
  /** Why it leaves only when a user approves it. */
  readonly exception: ExceptionReason | null;
}

export interface LeftFile {
  readonly path: string;
  readonly reason: LeftReason;
  readonly unreadable?: true;
  readonly sizeBytes?: number;
}

export interface RootState {
  readonly git: boolean;
  readonly branch: string | null;
  readonly commit: string | null;
  readonly changes: readonly Change[];
  /** Files that stay behind because of their names. Ignored files are not listed. */
  readonly withheld: readonly string[];
  /** What the caller lets the read leave out. */
  readonly leftOut: readonly LeftFile[];
}

/** Without it, a read fails over what nobody can approve. */
export interface Leaving {
  /** Whether a new file this large at `path` is left out unread, so one still growing is no matter. */
  readonly large: (path: string) => boolean;
  /** Which of the new files to read, by their sizes. The others are left out unread. */
  readonly fits?: (sizes: ReadonlyMap<string, number>) => ReadonlySet<string>;
  readonly unmerged?: boolean | undefined;
}

interface Leaf {
  readonly stats: FileStats;
  readonly value: Extract<Value, { kind: "file" | "symlink" }>;
  readonly object: string;
}

interface Entry {
  readonly mode: string;
  readonly object: string;
  readonly skipped: boolean;
}

const gitlink = "160000";
const symlink = "120000";
const linkLimit = 4096;

const unsupportedRoot = () => failure("unsupported_surface", "workspace");
const submodule = () => failure("unsupported_surface", "submodule");

/** Reuses a hash only for a file that was already quiet when it was read. */
export type LeafCache = Map<string, Leaf>;

async function hashLeaf(
  found: Extract<Found, { kind: "file" | "symlink" }>,
  content: AsyncIterable<Buffer>,
  algorithm: string,
): Promise<Leaf> {
  const object = (size: number) => NodeCrypto.createHash(algorithm).update(`blob ${size}\0`);
  if (found.kind === "symlink") {
    const { destination } = found;
    return {
      stats: found,
      value: { kind: "symlink", destination },
      object: object(Buffer.byteLength(destination)).update(destination).digest("hex"),
    };
  }
  const { size: sizeBytes, executable } = found;
  const hash = NodeCrypto.createHash("sha256");
  const blob = object(sizeBytes);
  for await (const bytes of content) {
    hash.update(bytes);
    blob.update(bytes);
  }
  return {
    stats: found,
    value: { kind: "file", digest: hash.digest("hex"), sizeBytes, executable },
    object: blob.digest("hex"),
  };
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

/** With `loose`, files in conflict stay as this side has them. It gets those this side deleted. */
export async function indexEntries(options: GitOptions, loose?: Set<string>) {
  const entries = new Map<string, Entry>();
  for (const record of await gitRecords(["ls-files", "-z", "--stage", "-t"], options)) {
    const match = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([^]+)$/.exec(record);
    if (!match?.[2] || !match[3] || !match[5]) throw unsupportedRoot();
    // An unfinished merge has no single index version to restore.
    if (match[4] !== "0") {
      if (!loose) throw failure("unsupported_surface", "merge");
      if (match[4] !== "2") {
        if (!entries.has(match[5])) loose.add(match[5]);
        continue;
      }
      loose.delete(match[5]);
    }
    entries.set(match[5], { mode: match[2], object: match[3], skipped: match[1] === "S" });
  }
  return entries;
}

async function repository(root: string, user: JobUser | undefined) {
  const options: GitOptions = { cwd: root, user };
  const present = await runTo(
    "test",
    ["-e", NodePath.join(root, ".git")],
    { cwd: "/", user, allow: [1] },
    new NodeStream.PassThrough().resume(),
  );
  const top = await gitLine(["rev-parse", "--show-toplevel"], { ...options, allow: [128] });
  // A folder inside a repository, or a broken repository, would lose its index.
  if (present === 0 ? top !== root : top !== null) throw unsupportedRoot();
  return present === 0;
}

export function withheldPaths(
  paths: Iterable<string>,
  lacks: (path: string) => boolean = () => false,
) {
  // Git lists a nested repository as a folder.
  const found = [...new Set(paths)]
    .map((path) => path.replace(/\/$/, ""))
    .filter((path) => sandboxPolicy(path) === "withheld" || lacks(path));
  if (!found.every(validPath)) throw unsupportedRoot();
  return found.sort();
}

async function compare(
  root: string,
  options: GitOptions,
  tracked: boolean,
  cache: LeafCache,
  leaving: Leaving | undefined,
  plain: true | undefined,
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
  const loose = new Set<string>();
  const index = tracked
    ? await indexEntries(options, leaving?.unmerged ? loose : undefined)
    : new Map<string, Entry>();
  const changes: Change[] = [];
  const left = new Map<string, LeftFile>();
  const add = (
    path: string,
    layer: Change["layer"],
    value: Value,
    file: { readonly hardLinked?: boolean; readonly tracked?: boolean } = {},
  ) => {
    if (sandboxPolicy(path) === "withheld") return;
    if (!validPath(path)) throw unsupportedRoot();
    if (value.kind === "symlink" && !safeLink(path, value.destination, true)) {
      if (!leaving) throw failure("denied", "roots");
      left.set(path, { path, reason: "link" });
      return;
    }
    const sizeBytes = value.kind === "file" ? value.sizeBytes : 0;
    changes.push({ path, layer, value, exception: exceptionReason(path, { ...file, sizeBytes }) });
  };

  const staged = new Map<string, string[]>();
  for (const path of new Set([...head.keys(), ...index.keys()])) {
    const before = head.get(path);
    const after = index.get(path);
    if (before?.mode === after?.mode && before?.object === after?.object) continue;
    if (before?.mode === gitlink || after?.mode === gitlink) throw submodule();
    if (!after) add(path, "index", { kind: "deleted" });
    else if (sandboxPolicy(path) !== "withheld")
      staged.set(after.object, [...(staged.get(after.object) ?? []), path]);
  }
  await gitBlobs([...staged.keys()], options, async (id, sizeBytes, content) => {
    const hash = NodeCrypto.createHash("sha256");
    const link: Buffer[] = [];
    for await (const bytes of content) {
      hash.update(bytes);
      if (sizeBytes <= linkLimit) link.push(bytes);
    }
    const file = hash.digest("hex");
    for (const path of staged.get(id) ?? []) {
      const { mode } = index.get(path) ?? { mode: "" };
      if (mode === symlink && sizeBytes > linkLimit) throw unsupportedRoot();
      add(
        path,
        "index",
        mode === symlink
          ? { kind: "symlink", destination: Buffer.concat(link).toString("utf8") }
          : { kind: "file", digest: file, sizeBytes, executable: mode === "100755" },
        { tracked: head.has(path) },
      );
    }
  });

  const unreadable = (path: string) => {
    if (sandboxPolicy(path) === "withheld") return;
    if (!leaving) throw failure("denied", "roots");
    if (!validPath(path)) throw unsupportedRoot();
    left.set(path, { path, reason: "link", unreadable: true });
  };
  // Git passes over a folder it can't open, and names it only in a warning.
  const closed: string[] = [];
  let ignoresUnread = false;
  const ignores = plain ? [] : ["--exclude-standard"];
  const others = await gitRecords(["ls-files", "-z", "--others", ...ignores], {
    ...options,
    onWarning: (line) => {
      const [, folder] = /^warning: could not open directory '(.+)\/': /.exec(line) ?? [];
      if (folder) closed.push(folder);
      ignoresUnread ||= line.startsWith("warning: unable to access '");
    },
  });
  // Without its ignore files Git lists what the project keeps out, such as local data.
  if (ignoresUnread) throw failure("denied", "roots");
  for (const folder of closed) unreadable(folder);
  const paths = [...index.keys(), ...loose, ...others];
  const withheld = withheldPaths(
    [...head.keys(), ...paths],
    (path) => mayLack(path) && index.get(path)?.skipped === true,
  );
  const all = paths.flatMap((path) => {
    if (sandboxPolicy(path.replace(/\/$/, "")) === "withheld") return [];
    // A nested repository is listed as a folder and would lose its own history.
    if (path.endsWith("/")) {
      const folder = path.slice(0, -1);
      if (!leaving || !validPath(folder)) throw unsupportedRoot();
      left.set(folder, { path: folder, reason: "repository" });
      return [];
    }
    const limit = !index.has(path) && leaving?.large(path) ? largeFile : undefined;
    const known = cache.get(NodePath.join(root, path));
    const quiet = known && known.stats.changedAtMs < known.stats.readAtMs - 100;
    return [{ path, known: quiet ? known.stats.signature : undefined, limit }];
  });
  let requests = all;
  if (leaving?.fits) {
    const sizes = new Map<string, number>();
    // A limit that every file is over answers with its size alone.
    const looks = all.map(({ path }) => ({ path, limit: -1 }));
    await readFiles(root, options.user, looks, async ({ path }, found) => {
      if (found.kind === "large") sizes.set(path, found.size);
    });
    const fitting = leaving.fits(sizes);
    requests = all.filter(({ path }) => {
      const sizeBytes = sizes.get(path);
      if (sizeBytes === undefined || fitting.has(path)) return true;
      if (!validPath(path)) throw unsupportedRoot();
      left.set(path, { path, reason: exceptionReason(path, { sizeBytes }) ?? "size", sizeBytes });
      return false;
    });
  }
  await readFiles(root, options.user, requests, async ({ path }, found, content) => {
    const entry = index.get(path);
    if (entry?.mode === gitlink) {
      if (found.kind !== "missing" && !(found.kind === "directory" && found.empty))
        throw submodule();
      return;
    }
    if (found.kind === "special") throw unsupportedRoot();
    if (found.kind === "denied") return unreadable(path);
    if (found.kind === "large") {
      if (!validPath(path)) throw unsupportedRoot();
      const { size: sizeBytes, hardLinked } = found;
      const reason = exceptionReason(path, { sizeBytes, hardLinked }) ?? "size";
      left.set(path, { path, reason, sizeBytes });
      return;
    }
    const absolute = NodePath.join(root, path);
    const leaf =
      found.kind === "same"
        ? cache.get(absolute)
        : found.kind === "file" || found.kind === "symlink"
          ? await hashLeaf(found, content, algorithm)
          : undefined;
    if (!leaf) {
      if (entry && !entry.skipped) add(path, "worktree", { kind: "deleted" });
      return;
    }
    cache.set(absolute, leaf);
    if (entry && entry.object === leaf.object && entry.mode === modeOf(leaf.value)) return;
    add(path, "worktree", leaf.value, {
      hardLinked: leaf.stats.hardLinked,
      tracked: entry !== undefined,
    });
  });
  changes.sort((a, b) =>
    a.path === b.path ? (a.layer < b.layer ? -1 : 1) : a.path < b.path ? -1 : 1,
  );
  const leftOut = [...left.values()];
  return { git: tracked, branch, commit, changes, withheld, leftOut };
}

/** What differs from the base commit, split between the index and the worktree. */
export async function readRoot(
  root: string,
  user: JobUser | undefined,
  cache: LeafCache = new Map(),
  leaving?: Leaving,
  /** Takes no notice of a repository in or around it, nor of what Git would ignore. */
  plain?: true,
): Promise<RootState> {
  await rootDirectory([root], root);
  const read = (options: GitOptions, tracked: boolean) =>
    compare(root, options, tracked, cache, leaving, plain);
  const options = { cwd: root, user };
  return plain ? withoutRepository(options, read) : withRepository(options, read);
}

/** Runs `use` with the folder's own repository, or with an empty one where it has none. */
export async function withRepository<A>(
  options: GitOptions,
  use: (options: GitOptions, tracked: boolean) => Promise<A>,
): Promise<A> {
  if (await repository(options.cwd, options.user)) return use(options, true);
  return withoutRepository(options, use);
}

async function withoutRepository<A>(
  options: GitOptions,
  use: (options: GitOptions, tracked: boolean) => Promise<A>,
): Promise<A> {
  // Git still applies ignore files to a plain folder, given an empty repository to hold no state.
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-workspace-"));
  try {
    await git(["init", "-q", "--bare", "--template=", scratch], { cwd: scratch });
    await NodeFSP.chmod(scratch, 0o755);
    return await use({ ...options, gitDir: scratch }, false);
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
  const index = tracked ? await indexEntries(options, new Set()) : null;
  const wanted: Array<{ path: string; digest: ComputeDigest }> = [];
  for (const { path, layer, value } of changes) {
    if (value.kind !== "file" || (await blobs.size(value.digest)) !== null) continue;
    if (layer === "worktree") {
      wanted.push({ path, digest: value.digest });
      continue;
    }
    const entry = index?.get(path);
    if (!entry) throw failure("busy", "workspace");
    objects.set(entry.object, value.digest);
  }
  await readFiles(root, user, wanted, async ({ digest: expected }, found, content) => {
    if (found.kind === "denied") throw failure("denied", "roots");
    if (found.kind !== "file") throw failure("busy", "workspace");
    await blobs.create(
      (temporary) => NodeFSP.writeFile(temporary, content, { mode: 0o600 }),
      expected,
    );
  });
  await gitBlobs([...objects.keys()], options, async (id, _size, content) => {
    await blobs.create(
      (temporary) => NodeFSP.writeFile(temporary, content, { mode: 0o600 }),
      objects.get(id),
    );
  });
}
