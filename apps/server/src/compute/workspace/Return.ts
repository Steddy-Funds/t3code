// oxlint-disable effecttsgo/node-builtin-import -- It compares a snapshot with the files of a checkout.
import type { ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure, fingerprint } from "../Core.ts";
import { hashFile, isMissing, type Blobs } from "./Blobs.ts";
import { descends } from "./Commits.ts";
import { git, gitBlobs, gitLine, gitRecords, type GitOptions } from "./Git.ts";
import { sortEntries } from "./Manifest.ts";
import { applyWorktree, stageEntries } from "./Restore.ts";
import { headEntries } from "./Tree.ts";

type Value = ComputeSnapshotEntry["value"];

async function statOf(file: string) {
  try {
    return await NodeFSP.lstat(file);
  } catch (error) {
    // Below a file there is nothing either.
    if (isMissing(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw error;
  }
}

/** Whether `file` is already what the snapshot has there. */
async function isValue(file: string, value: Value) {
  const found = await statOf(file);
  if (!found || value.kind === "deleted") return !found && value.kind === "deleted";
  if (value.kind === "symlink")
    return found.isSymbolicLink() && (await NodeFSP.readlink(file)) === value.destination;
  return (
    found.isFile() &&
    found.size === value.sizeBytes &&
    Boolean(found.mode & 0o100) === value.executable &&
    (await hashFile(file)) === value.digest
  );
}

/** Of a file with both layers, the worktree's comes last and is what the file has now. */
const latest = (entries: readonly ComputeSnapshotEntry[]) =>
  new Map(sortEntries(entries).map(({ path, value }) => [path, value]));

/** Files that came along to the sandbox and are still the same in `folder`. */
export async function unchangedIn(folder: string, started: readonly ComputeSnapshotEntry[]) {
  const same: string[] = [];
  for (const [path, value] of latest(started))
    // One that can't be read stops the return itself, which says so.
    if (await isValue(NodePath.join(folder, path), value).catch(() => false)) same.push(path);
  return same;
}

/** Files that came along and are uncommitted there too, but are no longer the same. */
export function changedSince(
  started: readonly ComputeSnapshotEntry[],
  uncommitted: readonly ComputeSnapshotEntry[],
) {
  const first = latest(started);
  return new Set(
    [...latest(uncommitted)].flatMap(([path, value]) => {
      const before = first.get(path);
      return before && fingerprint(before) !== fingerprint(value) ? [path] : [];
    }),
  );
}

/** Whether an entry of the index has `value`. */
async function isStaged(entry: string | undefined, value: Value | undefined, options: GitOptions) {
  if (!value || value.kind === "deleted") return value !== undefined && entry === undefined;
  const [mode, id] = entry?.split(" ") ?? [];
  const link = value.kind === "symlink";
  if (!id || mode !== (link ? "120000" : value.executable ? "100755" : "100644")) return false;
  const hash = NodeCrypto.createHash("sha256");
  await gitBlobs([id], options, async (_id, _size, content) => {
    for await (const bytes of content) hash.update(bytes);
  });
  const digest = link
    ? NodeCrypto.createHash("sha256").update(value.destination).digest("hex")
    : value.digest;
  return hash.digest("hex") === digest;
}

/** What the index has of each path. One with a conflict has a last number other than 0. */
const staging = async (options: GitOptions) =>
  new Map(
    (await gitRecords(["ls-files", "-z", "--stage"], options)).map((record) => {
      const at = record.indexOf("\t");
      return [record.slice(at + 1), record.slice(0, at)];
    }),
  );

const names = (args: readonly string[], options: GitOptions) =>
  gitRecords(["diff-tree", "-r", "-z", "--name-only", "--no-renames", ...args], options);

const setIndex = (lines: readonly string[], options: GitOptions) =>
  git(["update-index", "-z", "--index-info"], {
    ...options,
    input: lines.map((line) => `${line}\0`).join(""),
  });

/**
 * Gives files the version that `later` has of them, in the index too. Git writes a file in place, so
 * it does that beside them and none is ever half written or missing.
 */
async function writeLater(
  paths: readonly string[],
  later: ReadonlyMap<string, string>,
  options: GitOptions,
) {
  if (!paths.length) return;
  // Without the size of the file it had before, by which Git would call the new one changed.
  await setIndex(
    paths.map((path) => `${later.get(path)}\t${path}`),
    options,
  );
  const beside = await NodeFSP.mkdtemp(NodePath.join(options.cwd, ".t3-return-"));
  try {
    await git(["checkout-index", "-q", `--prefix=${NodePath.basename(beside)}/`, "-z", "--stdin"], {
      ...options,
      input: paths.map((path) => `${path}\0`).join(""),
    });
    for (const path of paths) {
      const file = NodePath.join(options.cwd, path);
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
      await NodeFSP.rename(NodePath.join(beside, path), file);
    }
  } finally {
    await NodeFSP.rm(beside, { recursive: true, force: true });
  }
}

/**
 * Gives files the version of a commit that `HEAD` moves to next. Git leaves a file alone then, for
 * its index has that version. A return that is cut off in between can be asked for again.
 */
async function replace(
  paths: readonly string[],
  head: string,
  later: ReadonlyMap<string, string>,
  options: GitOptions,
  blobs: Blobs,
) {
  if (!paths.length) return;
  const gone = paths.filter((path) => !later.has(path));
  const kept = paths.filter((path) => later.has(path));
  await setIndex(
    gone.map((path) => `0 ${"0".repeat(head.length)}\t${path}`),
    options,
  );
  const deleted = { kind: "deleted" as const };
  await applyWorktree(
    options.cwd,
    gone.map((path) => ({ path, value: deleted })),
    blobs,
  );
  await writeLater(kept, later, options);
}

export interface Arrival {
  /** A checkout of the project. */
  readonly folder: string;
  /** The sandbox's commit. The project has it already. */
  readonly head: string;
  /** What the sandbox had beside `head`. */
  readonly entries: readonly ComputeSnapshotEntry[];
  /**
   * What came along from this machine when it started. A file here that is still so was changed by
   * nobody since, and may give way to the sandbox's version.
   */
  readonly started: readonly ComputeSnapshotEntry[];
}

/**
 * Moves a checkout forward to the sandbox's commit and gives it the uncommitted changes. Whatever
 * is in the way is named, and then nothing changes. Null where the checkout has other commits.
 */
export async function arrive(
  { folder, head, entries, started }: Arrival,
  blobs: Blobs,
): Promise<readonly string[] | null> {
  const cwd = await NodeFSP.realpath(folder);
  // The user's own settings say how this checkout writes and compares files.
  const own: GitOptions = { cwd, env: process.env };
  const here = await gitLine(["rev-parse", "HEAD^{commit}"], { cwd });
  if (!here) throw failure("not_found", "workspace");
  const behind = here !== head && (await descends(head, here, { cwd }));
  if (!behind && !(await descends(here, head, { cwd }))) return null;
  const moved = new Set(behind ? await names([here, head], { cwd }) : []);
  const newer = new Set(behind ? [] : await names([head, here], { cwd }));
  const wanted = latest(entries);
  const first = latest(started);
  const touched = new Set([...moved, ...wanted.keys()]);
  const status = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no"];
  const changed = new Map(
    (await gitRecords(status, own)).map((record) => [record.slice(3), record.slice(0, 2)]),
  );
  // Git was told to say nothing about these, so a change in one shows only here.
  const quiet = new Set(
    (await gitRecords(["ls-files", "-v", "-z"], { cwd }))
      .filter((record) => /^[a-zS]/.test(record))
      .map((record) => record.slice(2)),
  );
  const tracked = new Set(
    await gitRecords(["ls-tree", "-r", "-z", "--name-only", "--full-tree", here], { cwd }),
  );
  const index = await staging({ cwd });
  // Those of a stash or a patch that didn't fit are there without any merge under way.
  const unmerged = [...index].flatMap(([path, entry]) => (entry.endsWith(" 0") ? [] : [path]));
  if (unmerged.length) return unmerged.sort();
  const staged = entries.filter(({ layer }) => layer === "index");
  const known = [staged, started.filter(({ layer }) => layer === "index")].map(latest);
  const later = new Map(
    behind
      ? [...(await headEntries(head, { cwd }))].map(([path, { mode, object }]) => [
          path,
          `${mode} ${object} 0`,
        ])
      : [],
  );
  /** Git would write over a file or a link where a folder has to be. */
  const inFolders = async (path: string) => {
    for (let at = NodePath.dirname(path); at !== "."; at = NodePath.dirname(at)) {
      const found = await statOf(NodePath.join(cwd, at));
      if (found && !found.isDirectory()) return false;
    }
    return true;
  };
  /** Whether nothing is lost with what is staged. It can differ from the file, and be somebody's. */
  const knownStaged = async (path: string) => {
    const state = changed.get(path);
    if (!state || state[0] === " ") return true;
    const entry = index.get(path);
    if (moved.has(path) && entry === later.get(path)) return true;
    // The same as the file. Of a quiet one Git doesn't look.
    if (state[1] === " " && !quiet.has(path))
      if (entry || !(await statOf(NodePath.join(cwd, path)))) return true;
    for (const values of known) if (await isStaged(entry, values.get(path), { cwd })) return true;
    return false;
  };
  const isThere = async (path: string, value: Value) =>
    (value.kind === "deleted" || (await inFolders(path))) &&
    (await isValue(NodePath.join(cwd, path), value)) &&
    (await knownStaged(path));
  const cameAlong = async (path: string) => {
    const value = first.get(path);
    return value !== undefined && (await inFolders(path)) && (await isThere(path, value));
  };
  /** A return that was cut off before `HEAD` moved leaves files that are the sandbox's already. */
  const arrived = async (path: string) =>
    changed.get(path)?.[1] === " " &&
    index.get(path) === later.get(path) &&
    (later.has(path) || !(await statOf(NodePath.join(cwd, path))));
  const replaced: string[] = [];
  const isFree = async (path: string) => {
    const file = NodePath.join(cwd, path);
    const value = wanted.get(path);
    if (moved.has(path)) {
      if (!quiet.has(path) && ((await arrived(path)) || (await cameAlong(path))))
        return replaced.push(path) > 0;
    } else if (value && ((await isThere(path, value)) || (await cameAlong(path)))) return true;
    if (changed.has(path) || (value && newer.has(path))) return false;
    if (quiet.has(path) && (await statOf(file))) return false;
    if (tracked.has(path)) return true;
    // Neither may be replaced: a file Git ignores or doesn't know, or one where a folder has to be.
    for (let at = path; at !== "."; at = NodePath.dirname(at)) {
      const found = await statOf(NodePath.join(cwd, at));
      if (!found) continue;
      if (at !== path) return found.isDirectory() || (tracked.has(at) && touched.has(at));
      if (!found.isDirectory()) return false;
      const inside = await NodeFSP.readdir(file, { recursive: true, withFileTypes: true });
      return inside.every((entry) => {
        const name = NodePath.relative(cwd, NodePath.join(entry.parentPath, entry.name));
        return entry.isDirectory() || (tracked.has(name) && touched.has(name));
      });
    }
    return true;
  };
  const clashes: string[] = [];
  for (const path of touched) if (!(await isFree(path))) clashes.push(path);
  const ignoresCase = ["config", "--type=bool", "core.ignorecase"];
  if ((await gitLine(ignoresCase, { ...own, allow: [1] })) === "true") {
    // Of two files whose names differ only in case, such a disk keeps the last one.
    const seen = new Set<string>();
    for (const [path, { kind }] of wanted) {
      if (kind === "deleted") continue;
      const name = path.normalize("NFC").toLowerCase();
      if (seen.has(name) && !clashes.includes(path)) clashes.push(path);
      seen.add(name);
    }
  }
  if (clashes.length) return clashes.sort();
  if (behind) {
    await replace(replaced, head, later, own, blobs);
    const merge = ["merge", "-q", "--ff-only", "--no-autostash", "--no-verify-signatures", head];
    await git(merge, own);
    // The commits can say how those files are written, and Git left them alone.
    if ([...moved].some((path) => NodePath.basename(path) === ".gitattributes"))
      await writeLater(
        replaced.filter((path) => later.has(path)),
        later,
        own,
      );
  }
  await applyWorktree(
    cwd,
    [...wanted].map(([path, value]) => ({ path, value })),
    blobs,
  );
  await stageEntries({ cwd }, head.length, staged, blobs);
  await git(["update-index", "-q", "--refresh"], { ...own, allow: [1] });
  return [];
}
