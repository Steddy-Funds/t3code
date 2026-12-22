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
import { contentPolicy, namePolicy, safeLink, validPath, type PathPolicy } from "./Policy.ts";
import { readFiles, type FileStats, type Found } from "./Reader.ts";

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

export const unsupportedRoot = () => failure("unsupported_surface", "workspace");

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

export function withheldPaths(paths: Iterable<string>) {
  // Git lists a nested repository as a folder.
  const found = [...new Set(paths)]
    .map((path) => path.replace(/\/$/, ""))
    .filter((path) => namePolicy(path) === "withheld");
  if (!found.every(validPath)) throw unsupportedRoot();
  return found.sort();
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
        contentPolicy(path, { sizeBytes, tracked: head.has(path) }),
      );
    }
  });

  const others = await gitRecords(["ls-files", "-z", "--others", "--exclude-standard"], options);
  const paths = [...index.keys(), ...others];
  const withheld = withheldPaths([...head.keys(), ...paths]);
  const requests = paths.flatMap((path) => {
    if (namePolicy(path.replace(/\/$/, "")) === "withheld") return [];
    // A nested repository is listed as a folder and would lose its own history.
    if (path.endsWith("/")) throw unsupportedRoot();
    const known = cache.get(NodePath.join(root, path));
    const quiet = known && known.stats.changedAtMs < known.stats.readAtMs - 100;
    return [{ path, known: quiet ? known.stats.signature : undefined }];
  });
  await readFiles(root, options.user, requests, async ({ path }, found, content) => {
    const entry = index.get(path);
    if (entry?.mode === gitlink) {
      if (found.kind !== "missing" && !(found.kind === "directory" && found.empty))
        throw unsupportedRoot();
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
      if (entry && !entry.skipped) add(path, "worktree", { kind: "deleted" }, namePolicy(path));
      return;
    }
    cache.set(absolute, leaf);
    if (entry && entry.object === leaf.object && entry.mode === modeOf(leaf.value)) return;
    add(
      path,
      "worktree",
      leaf.value,
      contentPolicy(path, {
        sizeBytes: leaf.value.kind === "file" ? leaf.value.sizeBytes : 0,
        hardLinked: leaf.stats.hardLinked,
        tracked: entry !== undefined,
      }),
    );
  });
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
