// oxlint-disable effecttsgo/node-builtin-import -- Restores build beside the root and publish with rename.
import type { ComputeSnapshotEntry, ComputeWorkspaceCommand } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { failure } from "../Core.ts";
import { resolvePath } from "../worker/Files.ts";
import { importBase, refsBeside } from "./Base.ts";
import { isMissing, type Blobs } from "./Blobs.ts";
import { bytesOf, git, gitBlobs, runTo, type GitOptions, type JobUser } from "./Git.ts";
import { sortEntries, type WorkspaceBase } from "./Manifest.ts";
import { namePolicy, safeLink } from "./Policy.ts";
import { headEntries, indexEntries, readRoot, type LeafCache } from "./Tree.ts";

type Entry = ComputeSnapshotEntry;

const stagingName = ".t3-restore-";

type Content = Pick<Entry, "path" | "value">;

const byDepth = (a: Content, b: Content) => b.path.length - a.path.length;

export async function applyIndex(
  options: GitOptions,
  { commit }: Pick<WorkspaceBase, "commit">,
  entries: readonly Entry[],
  blobs: Blobs,
) {
  if (commit) await git(["read-tree", commit], options);
  await stageEntries(options, commit?.length ?? 40, entries, blobs);
}

/** Leaves every other path of the index as it is. */
export async function stageEntries(
  options: GitOptions,
  idLength: number,
  entries: readonly Entry[],
  blobs: Blobs,
) {
  const zero = "0".repeat(idLength);
  const files = entries.flatMap(({ value }) => (value.kind === "file" ? [value.digest] : []));
  const objects = new Map<string, string>();
  if (files.length) {
    const ids = await git(["hash-object", "-w", "--no-filters", "--stdin-paths"], {
      ...options,
      input: files.map(blobs.path).join("\n") + "\n",
    });
    for (const [at, id] of (ids?.toString("latin1").trim().split("\n") ?? []).entries())
      objects.set(files[at] ?? "", id);
  }
  const lines: string[] = [];
  for (const { path, value } of entries.toSorted(byDepth))
    if (value.kind === "deleted") lines.push(`0 ${zero}\t${path}`);
  for (const { path, value } of entries) {
    if (value.kind === "deleted") continue;
    const object =
      value.kind === "file"
        ? objects.get(value.digest)
        : (
            await git(["hash-object", "-w", "--no-filters", "--stdin"], {
              ...options,
              input: value.destination,
            })
          )
            ?.toString("latin1")
            .trim();
    if (!object) throw failure("snapshot_mismatch", "digest");
    const mode = value.kind === "symlink" ? "120000" : value.executable ? "100755" : "100644";
    lines.push(`${mode} ${object}\t${path}`);
  }
  if (lines.length)
    await git(["update-index", "-z", "--index-info"], {
      ...options,
      input: lines.join("\0") + "\0",
    });
}

/** Withheld files and unsafe links stay out of the worktree without looking deleted. */
async function skipWithheld(options: GitOptions, entries: readonly Entry[]) {
  const restored = new Set(entries.map(({ path }) => path));
  const skipped: string[] = [];
  const links = new Map<string, string[]>();
  for (const [path, { mode, object }] of await indexEntries(options)) {
    if (restored.has(path)) continue;
    if (namePolicy(path) === "withheld") skipped.push(path);
    else if (mode === "120000") links.set(object, [...(links.get(object) ?? []), path]);
  }
  await gitBlobs([...links.keys()], options, async (id, _size, content) => {
    const destination = (await bytesOf(content)).toString("utf8");
    for (const path of links.get(id) ?? []) if (!safeLink(path, destination)) skipped.push(path);
  });
  if (skipped.length)
    await git(["update-index", "-z", "--skip-worktree", "--stdin"], {
      ...options,
      input: skipped.join("\0") + "\0",
    });
}

/** Git knows no empty folders, so there can be one where a file has to go. */
async function removeEmpty(folder: string) {
  for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true }))
    if (entry.isDirectory()) await removeEmpty(NodePath.join(folder, entry.name));
  await NodeFSP.rmdir(folder);
}

export async function applyWorktree(tree: string, entries: readonly Content[], blobs: Blobs) {
  for (const { path, value } of entries.toSorted(byDepth)) {
    if (value.kind !== "deleted") continue;
    let current = NodePath.join(tree, path);
    await NodeFSP.rm(current, { force: true });
    for (
      current = NodePath.dirname(current);
      current !== tree;
      current = NodePath.dirname(current)
    ) {
      const removed = await NodeFSP.rmdir(current).then(
        () => true,
        () => false,
      );
      if (!removed) break;
    }
  }
  for (const { path, value } of entries) {
    if (value.kind === "deleted") continue;
    const absolute = NodePath.join(tree, path);
    const parent = NodePath.dirname(absolute);
    await NodeFSP.mkdir(parent, { recursive: true });
    if ((await NodeFSP.realpath(parent)) !== parent) throw failure("denied", "roots");
    const inTheWay = await NodeFSP.lstat(absolute).catch(() => null);
    if (inTheWay?.isDirectory()) await removeEmpty(absolute);
    else await NodeFSP.rm(absolute, { force: true });
    if (value.kind === "symlink") {
      await NodeFSP.symlink(value.destination, absolute);
      continue;
    }
    await blobs.verify(value.digest);
    await NodeFSP.copyFile(blobs.path(value.digest), absolute);
    await NodeFSP.chmod(absolute, value.executable ? 0o755 : 0o644);
  }
}

type Author = Extract<ComputeWorkspaceCommand, { kind: "restore" }>["author"];

async function build(
  tree: string,
  base: WorkspaceBase,
  entries: readonly Entry[],
  blobs: Blobs,
  author: Author,
) {
  const index = entries.filter(({ layer }) => layer === "index");
  const worktree = entries.filter(({ layer }) => layer === "worktree");
  if (!base.git) {
    if (index.length) throw failure("snapshot_mismatch", "protocol");
    await applyWorktree(tree, worktree, blobs);
    return;
  }
  const options: GitOptions = { cwd: tree };
  await importBase(tree, base, blobs);
  if (author?.name) await git(["config", "user.name", author.name], options);
  if (author?.email) await git(["config", "user.email", author.email], options);
  await applyIndex(options, base, index, blobs);
  await skipWithheld(options, index);
  // Tracked attributes can rewrite line endings on checkout. The snapshot holds exact bytes.
  const attributes = NodePath.join(tree, ".git", "info", "attributes");
  await NodeFSP.mkdir(NodePath.dirname(attributes), { recursive: true });
  await NodeFSP.writeFile(attributes, "* -text -ident -filter -working-tree-encoding\n");
  await git(["checkout-index", "-a", "-u", "-q"], options);
  await NodeFSP.rm(attributes);
  await applyWorktree(tree, worktree, blobs);
  // Git trusts a recorded size over content, so entries for rewritten files start without one.
  const tracked = await indexEntries(options);
  const rewritten = worktree.flatMap(({ path, value }) => {
    const entry = value.kind === "deleted" ? undefined : tracked.get(path);
    return entry ? [`${entry.mode} ${entry.object}\t${path}`] : [];
  });
  if (rewritten.length)
    await git(["update-index", "-z", "--index-info"], {
      ...options,
      input: rewritten.join("\0") + "\0",
    });
}

const comparable = (entries: readonly Pick<Entry, "path" | "layer" | "value">[]) =>
  JSON.stringify(
    entries.map(({ path, layer, value }) => [
      path,
      layer,
      value.kind,
      ...(value.kind === "file"
        ? [value.digest, value.sizeBytes, value.executable]
        : value.kind === "symlink"
          ? [value.destination]
          : []),
    ]),
  );

/** Proves the files and `HEAD`. Returns how many other branches and stashes are not there. */
async function verify(
  tree: string,
  user: JobUser | undefined,
  base: WorkspaceBase,
  entries: readonly Entry[],
  files: LeafCache,
) {
  const actual = await readRoot(tree, user, files);
  if (
    actual.git !== base.git ||
    actual.branch !== (base.git ? base.branch : null) ||
    actual.commit !== base.commit ||
    comparable(actual.changes) !== comparable(entries)
  )
    throw failure("snapshot_mismatch", "digest");
  const options: GitOptions = { cwd: tree, user };
  const lost = (base.beside?.refs ?? []).map(({ name, commit }) => `${commit} ${name}`);
  if (lost.length)
    for (const { name, commit } of await refsBeside(options, base.commit, null).catch(() => [])) {
      const at = lost.indexOf(`${commit} ${name}`);
      if (at !== -1) lost.splice(at, 1);
    }
  if (!base.commit) return lost.length;
  const missing = await git(["cat-file", "--batch-check=%(objectname)"], {
    ...options,
    input:
      [...(await headEntries(base.commit, options))]
        .filter(([path, { mode }]) => mode !== "160000" && namePolicy(path) !== "withheld")
        .map(([, { object }]) => object)
        .join("\n") + "\n",
  });
  if (missing?.includes(" missing")) throw failure("snapshot_mismatch", "digest");
  return lost.length;
}

export const runAs = (
  args: readonly [string, ...string[]],
  cwd: string,
  user: JobUser | undefined,
) => runTo(args[0], args.slice(1), { cwd, user }, new NodeStream.PassThrough().resume());

async function mountPoints() {
  const mounts = await NodeFSP.readFile("/proc/self/mountinfo", "utf8").catch(() => "");
  const unescape = (path: string) =>
    path.replace(/\\([0-7]{3})/g, (_match, code: string) => String.fromCharCode(parseInt(code, 8)));
  return new Set(mounts.split("\n").map((line) => unescape(line.split(" ")[4] ?? "")));
}

/** Publishing renames the folder, which a mount point does not allow. */
export async function checkReplaceable(roots: readonly string[]) {
  const mounts = await mountPoints();
  if (roots.some((root) => mounts.has(root))) throw failure("unsupported_surface", "roots");
}

/** Where a root's proven copy waits. `publish` swaps it in and keeps what it replaces. */
export interface StagedRoot {
  /** Other branches and stashes of the snapshot that did not come back. */
  readonly refsLost: number;
  /** What the proof read, by the paths the files have once published. */
  readonly files: LeafCache;
  readonly publish: () => Promise<void>;
  readonly discard: () => Promise<void>;
}

/**
 * Rebuilds one root in `scratch`, which only the supervisor can touch, then copies it beside its
 * destination and proves the copy. The job's user owns the folders there and can swap them at any
 * time, so every write there runs as that user, never as a privileged supervisor.
 */
export async function stageRoot(
  scratch: string,
  root: string,
  base: WorkspaceBase,
  entries: readonly Entry[],
  blobs: Blobs,
  user: JobUser | undefined,
  author: Author,
): Promise<StagedRoot> {
  const parent = NodePath.dirname(resolvePath([root], root));
  const name = NodePath.basename(root);
  const id = NodeCrypto.randomUUID();
  const built = NodePath.join(scratch, id);
  const staging = NodePath.join(parent, stagingName + id);
  const copy = NodePath.join(staging, name);
  const discard = async () => {
    await NodeFSP.rm(built, { recursive: true, force: true });
    await runAs(["rm", "-rf", "--", staging], "/", user);
  };
  const sorted = sortEntries(entries);
  const files: LeafCache = new Map();
  let refsLost = 0;
  // Only the last one is kept, or each job sent here would leave a whole copy. The one before goes
  // first, so that the disk never holds it beside the new one.
  const earlier = `${name.replace(/[\\*?[]/g, "\\$&")}.t3-previous-*`;
  try {
    await removeBeside(root, earlier, user);
    const tree = NodePath.join(built, name);
    await NodeFSP.mkdir(tree, { recursive: true, mode: 0o755 });
    await build(tree, base, sorted, blobs, author);
    await runAs(["mkdir", "-p", "--", parent], "/", user);
    if ((await NodeFSP.realpath(parent)) !== parent) throw failure("denied", "roots");
    await runAs(["mkdir", "-m", "700", "--", staging], "/", user);
    const archive = new NodeStream.PassThrough();
    await Promise.all([
      runTo("tar", ["-cf", "-", "--", name], { cwd: built }, archive),
      runTo(
        "tar",
        // Without the flag tar stops at the end marker and can close the pipe on the packing side.
        ["--ignore-zeros", "-xpf", "-"],
        { cwd: staging, user, input: archive },
        new NodeStream.PassThrough().resume(),
      ),
    ]);
    // Both read every file. Neither may still run when the copy is discarded.
    const [refreshed, verified] = await Promise.allSettled([
      base.git && git(["update-index", "-q", "--refresh"], { cwd: copy, user, allow: [1] }),
      verify(copy, user, base, sorted, files),
    ]);
    if (refreshed.status === "rejected") throw refreshed.reason;
    if (verified.status === "rejected") throw verified.reason;
    refsLost = verified.value;
  } catch (error) {
    // Asked while the failed copy still fills it: tar and Git say no more than that they failed.
    const full = (await isFull(scratch)) || (await isFull(parent));
    await discard();
    throw full ? failure("no_capacity", "storage") : error;
  }
  return {
    refsLost,
    files: new Map([...files].map(([path, leaf]) => [root + path.slice(copy.length), leaf])),
    discard,
    publish: async () => {
      if (await occupied(root))
        await runAs(["mv", "-T", "--", root, `${root}.t3-previous-${id.slice(0, 8)}`], "/", user);
      await runAs(["mv", "-T", "--", copy, root], "/", user);
    },
  };
}

/** Less than this is what a full disk still has, once the last write to it has failed. */
const FULL_BELOW = 8 * 1024 ** 2;
const isFull = (folder: string) =>
  NodeFSP.statfs(folder).then(
    ({ bavail, bsize }) => bavail * bsize < FULL_BELOW,
    () => false,
  );

async function removeBeside(root: string, named: string, user: JobUser | undefined) {
  const parent = NodePath.dirname(root);
  if (!(await NodeFSP.stat(parent).catch(() => null))) return;
  const left = ["-mindepth", "1", "-maxdepth", "1", "-name", named];
  await runAs(["find", parent, ...left, "-exec", "rm", "-rf", "--", "{}", "+"], "/", user);
}

/** Drops builds a crash left beside `root`. Call only while no other restore is running. */
export const clearStaging = (root: string, user: JobUser | undefined) =>
  removeBeside(root, `${stagingName}*`, user);

export async function occupied(root: string) {
  try {
    return (await NodeFSP.readdir(root)).length > 0;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
