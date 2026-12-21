// oxlint-disable effecttsgo/node-builtin-import -- Restores build beside the root and publish with rename.
import type { ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Fs from "node:fs/promises";
import * as Path from "node:path";

import { failure } from "../Core.ts";
import { resolvePath } from "../worker/Files.ts";
import { importBase } from "./Base.ts";
import { isMissing, type Blobs } from "./Blobs.ts";
import { git, gitBlobs, type GitOptions, type JobUser } from "./Git.ts";
import { sortEntries, type WorkspaceBase } from "./Manifest.ts";
import { namePolicy, safeLink } from "./Policy.ts";
import { headEntries, indexEntries, readRoot } from "./Tree.ts";

type Entry = ComputeSnapshotEntry;

const stagingName = ".t3-restore-";

const byDepth = (a: Entry, b: Entry) => b.path.length - a.path.length;

async function applyIndex(
  options: GitOptions,
  { commit }: WorkspaceBase,
  entries: readonly Entry[],
  blobs: Blobs,
) {
  if (commit) await git(["read-tree", commit], options);
  const zero = "0".repeat(commit?.length ?? 40);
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
  await gitBlobs([...links.keys()], options, async (id, bytes) => {
    for (const path of links.get(id) ?? [])
      if (!safeLink(path, bytes.toString("utf8"))) skipped.push(path);
  });
  if (skipped.length)
    await git(["update-index", "-z", "--skip-worktree", "--stdin"], {
      ...options,
      input: skipped.join("\0") + "\0",
    });
}

async function applyWorktree(tree: string, entries: readonly Entry[], blobs: Blobs) {
  for (const { path, value } of entries.toSorted(byDepth)) {
    if (value.kind !== "deleted") continue;
    let current = Path.join(tree, path);
    await Fs.rm(current, { force: true });
    for (current = Path.dirname(current); current !== tree; current = Path.dirname(current)) {
      const removed = await Fs.rmdir(current).then(
        () => true,
        () => false,
      );
      if (!removed) break;
    }
  }
  for (const { path, value } of entries) {
    if (value.kind === "deleted") continue;
    const absolute = Path.join(tree, path);
    const parent = Path.dirname(absolute);
    await Fs.mkdir(parent, { recursive: true });
    if ((await Fs.realpath(parent)) !== parent) throw failure("denied", "roots");
    await Fs.rm(absolute, { force: true });
    if (value.kind === "symlink") {
      await Fs.symlink(value.destination, absolute);
      continue;
    }
    await blobs.verify(value.digest);
    await Fs.copyFile(blobs.path(value.digest), absolute);
    await Fs.chmod(absolute, value.executable ? 0o755 : 0o644);
  }
}

async function build(tree: string, base: WorkspaceBase, entries: readonly Entry[], blobs: Blobs) {
  const index = entries.filter(({ layer }) => layer === "index");
  const worktree = entries.filter(({ layer }) => layer === "worktree");
  if (!base.git) {
    if (index.length) throw failure("snapshot_mismatch", "protocol");
    await applyWorktree(tree, worktree, blobs);
    return;
  }
  const options: GitOptions = { cwd: tree };
  await importBase(tree, base, blobs);
  await applyIndex(options, base, index, blobs);
  await skipWithheld(options, index);
  // Tracked attributes can rewrite line endings on checkout. The snapshot holds exact bytes.
  const attributes = Path.join(tree, ".git", "info", "attributes");
  await Fs.mkdir(Path.dirname(attributes), { recursive: true });
  await Fs.writeFile(attributes, "* -text -ident -filter -working-tree-encoding\n");
  await git(["checkout-index", "-a", "-u", "-q"], options);
  await Fs.rm(attributes);
  await applyWorktree(tree, worktree, blobs);
  const written = worktree.filter(({ value }) => value.kind !== "deleted");
  const tracked = await indexEntries(options);
  const unskipped = written.filter(({ path }) => tracked.get(path)?.skipped);
  if (unskipped.length)
    await git(["update-index", "-z", "--no-skip-worktree", "--stdin"], {
      ...options,
      input: unskipped.map(({ path }) => path).join("\0") + "\0",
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

async function verify(tree: string, base: WorkspaceBase, entries: readonly Entry[]) {
  const actual = await readRoot(tree, undefined);
  if (
    actual.git !== base.git ||
    actual.branch !== (base.git ? base.branch : null) ||
    actual.commit !== base.commit ||
    comparable(actual.changes) !== comparable(entries)
  )
    throw failure("snapshot_mismatch", "digest");
  if (!base.commit) return;
  const options: GitOptions = { cwd: tree };
  const missing = await git(["cat-file", "--batch-check=%(objectname)"], {
    ...options,
    input:
      [...(await headEntries(base.commit, options))]
        .filter(([path, { mode }]) => mode !== "160000" && namePolicy(path) !== "withheld")
        .map(([, { object }]) => object)
        .join("\n") + "\n",
  });
  if (missing?.includes(" missing")) throw failure("snapshot_mismatch", "digest");
}

async function own(path: string, user: JobUser) {
  await Fs.lchown(path, user.uid, user.gid);
  if (!(await Fs.lstat(path)).isDirectory()) return;
  for (const name of await Fs.readdir(path)) await own(Path.join(path, name), user);
}

/** Rebuilds one root next to its destination and proves it matches before anything is replaced. */
export async function stageRoot(
  root: string,
  base: WorkspaceBase,
  entries: readonly Entry[],
  blobs: Blobs,
  user: JobUser | undefined,
) {
  const parent = Path.dirname(resolvePath([root], root));
  await Fs.mkdir(parent, { recursive: true });
  if ((await Fs.realpath(parent)) !== parent) throw failure("denied", "roots");
  // Private until published, so nothing in the sandbox can alter it between proof and rename.
  const staging = Path.join(parent, stagingName + NodeCrypto.randomUUID());
  await Fs.mkdir(staging, { mode: 0o700 });
  const tree = Path.join(staging, Path.basename(root));
  try {
    await Fs.mkdir(tree, { mode: 0o755 });
    const sorted = sortEntries(entries);
    await build(tree, base, sorted, blobs);
    await verify(tree, base, sorted);
    if (user) await own(tree, user);
    return { tree, discard: () => Fs.rm(staging, { recursive: true, force: true }) };
  } catch (error) {
    await Fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Drops builds a crash left beside `root`. Call only while no other restore is running. */
export async function clearStaging(root: string) {
  const parent = Path.dirname(root);
  const names = await Fs.readdir(parent).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  for (const name of names)
    if (name.startsWith(stagingName))
      await Fs.rm(Path.join(parent, name), { recursive: true, force: true });
}

export async function occupied(root: string) {
  try {
    return (await Fs.readdir(root)).length > 0;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Swaps the build in. An earlier copy of this thread's workspace is kept beside it. */
export async function publishRoot(root: string, tree: string) {
  if (await occupied(root))
    await Fs.rename(root, `${root}.t3-previous-${NodeCrypto.randomUUID().slice(0, 8)}`);
  await Fs.rename(tree, root);
}
