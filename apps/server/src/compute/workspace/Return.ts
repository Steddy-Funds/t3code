// oxlint-disable effecttsgo/node-builtin-import -- It compares a snapshot with the files of a checkout.
import type { ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure } from "../Core.ts";
import { hashFile, isMissing, type Blobs } from "./Blobs.ts";
import { descends } from "./Commits.ts";
import { git, gitLine, gitRecords, type GitOptions } from "./Git.ts";
import { sortEntries } from "./Manifest.ts";
import { applyWorktree, stageEntries } from "./Restore.ts";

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

const names = (args: readonly string[], options: GitOptions) =>
  gitRecords(["diff-tree", "-r", "-z", "--name-only", "--no-renames", ...args], options);

export interface Arrival {
  /** A checkout of the project. */
  readonly folder: string;
  /** The sandbox's commit. The project has it already. */
  readonly head: string;
  /** What the sandbox had beside `head`. */
  readonly entries: readonly ComputeSnapshotEntry[];
  /** What it had beside its first commit when it started. A file here that is still so may change. */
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
  const changed = new Set((await gitRecords(status, own)).map((record) => record.slice(3)));
  // Git was told to say nothing about these, so a change in one shows only here.
  const quiet = new Set(
    (await gitRecords(["ls-files", "-v", "-z"], { cwd }))
      .filter((record) => /^[a-zS]/.test(record))
      .map((record) => record.slice(2)),
  );
  const tracked = new Set(
    await gitRecords(["ls-tree", "-r", "-z", "--name-only", "--full-tree", here], { cwd }),
  );
  const isFree = async (path: string) => {
    const file = NodePath.join(cwd, path);
    const value = wanted.get(path);
    if (value && !moved.has(path))
      for (const known of [value, first.get(path)])
        if (known && (await isValue(file, known))) return true;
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
    const merge = ["merge", "-q", "--ff-only", "--no-autostash", "--no-verify-signatures", head];
    await git(merge, own);
  }
  await applyWorktree(
    cwd,
    [...wanted].map(([path, value]) => ({ path, value })),
    blobs,
  );
  const staged = entries.filter(({ layer }) => layer === "index");
  await stageEntries({ cwd }, head.length, staged, blobs);
  await git(["update-index", "-q", "--refresh"], { ...own, allow: [1] });
  return [];
}
