// oxlint-disable effecttsgo/node-builtin-import -- It reads a checkout as Git names it.
import type { ComputeDigest, ComputeLeftOut, ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";

import { failure, fingerprint } from "../Core.ts";
import { exportBase, type FullPack } from "./Base.ts";
import type { Blobs } from "./Blobs.ts";
import { isFailure } from "./Failure.ts";
import { gitLine, gitRecords, keptIds, objectSizes, type GitOptions } from "./Git.ts";
import { checkSize, type WorkspaceBase } from "./Manifest.ts";
import type { LeftReason } from "./Policy.ts";
import {
  headEntries,
  readRoot,
  saveChanges,
  withheldPaths,
  type LeafCache,
  type LeftFile,
} from "./Tree.ts";

const commitOf = async (options: GitOptions, name: string) => {
  const commit = await gitLine(["rev-parse", "-q", "--verify", `${name}^{commit}`], {
    ...options,
    allow: [1, 128],
  });
  return commit || null;
};

/** Whether the repository in `cwd` has all that is in the pack. A pack without a list has no answer. */
export async function hasPacked(cwd: string, pack: string) {
  const ids = await keptIds(pack);
  if (!ids) return false;
  const here = await objectSizes([], { cwd, input: [...ids].join("\n") });
  return [...ids].every((id) => here.has(id));
}

/**
 * Each project's newest full pack, for the next new sandbox that needs exactly the same objects.
 * Which those are follows from the commit, the depth of its history and what stays behind today.
 */
export function fullPacks(blobs: Blobs) {
  const newest = new Map<string, { ids: string; pack: ReturnType<FullPack> }>();
  const isWhole = async (id: ComputeDigest) =>
    (await blobs.renew(id)) &&
    blobs.verify(id).then(
      () => true,
      () => false,
    );
  return (project: string): FullPack =>
    (objects, make) => {
      const ids = fingerprint(objects);
      const last = newest.get(project);
      // One that asks meanwhile waits for the same pack.
      const pack =
        last?.ids === ids
          ? last.pack.then(async (made) => ((await isWhole(made.digest)) ? made : make()), make)
          : make();
      newest.set(project, { ids, pack });
      return pack;
    };
}

/**
 * Reads Git objects only. The checkout, its index and its config stay out of it. Beside `earlier`,
 * which the sandbox has, only what that lacks is packed.
 */
export async function importRevision(
  cwd: string,
  revision: string,
  blobs: Blobs,
  name?: string,
  earlier: WorkspaceBase["pack"] = null,
  full?: FullPack,
) {
  const options: GitOptions = { cwd };
  const commit = await commitOf(options, revision);
  if (!commit) throw failure("not_found", "workspace");
  const refName = `refs/heads/${name}`;
  if (name && (await gitLine(["check-ref-format", refName], { ...options, allow: [1] })) === null)
    throw failure("denied", "workspace");
  const branch =
    name ??
    (commit === (await commitOf(options, "HEAD"))
      ? await gitLine(["symbolic-ref", "-q", "--short", "HEAD"], { ...options, allow: [1] })
      : null);
  const base = await exportBase(options, commit, branch, blobs, { earlier, ...(full && { full }) });
  return { base, withheld: withheldPaths((await headEntries(commit, options)).keys()) };
}

// Only the user's own settings tell which files Git ignores here or keeps in another form.
const asUser = (cwd: string): GitOptions => ({
  cwd,
  env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
});

async function readChanges(cwd: string, cache?: LeafCache) {
  const state = await readRoot(cwd, undefined, cache, { large: () => true });
  const listed = await changedPaths(cwd);
  const asked = new Set(state.changes.flatMap((c) => (c.exception ? [c.path] : [])));
  const changes = state.changes.filter(({ path }) => listed.has(path) && !asked.has(path));
  const stayed = new Map<string, ComputeLeftOut["files"][number]>();
  const stays = (path: string, reason: LeftReason, sizeBytes?: number, unreadable?: boolean) => {
    // Git lists a repository as a folder.
    if (listed.has(path) || listed.has(`${path}/`))
      stayed.set(path, {
        root: 0,
        path,
        reason,
        ...(sizeBytes && { sizeBytes }),
        ...(unreadable && { unreadable }),
      });
  };
  for (const path of state.withheld) stays(path, "name");
  for (const { path, reason, sizeBytes, unreadable } of state.leftOut)
    stays(path, reason, sizeBytes, unreadable);
  for (const { path, value, exception } of state.changes)
    if (exception) stays(path, exception, value.kind === "file" ? value.sizeBytes : undefined);
  return { ...state, changes, listed, stayed: [...stayed.values()] };
}

async function changedPaths(cwd: string) {
  const status = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];
  return new Set((await gitRecords(status, asUser(cwd))).map((record) => record.slice(3)));
}

const asEntries = (changes: Awaited<ReturnType<typeof readChanges>>["changes"]) =>
  changes.map(({ path, layer, value }): ComputeSnapshotEntry => ({
    root: 0,
    path,
    layer,
    value,
    approval: "policy",
  }));

/** Of a checkout's uncommitted files, those `importChanges` takes along and those it leaves. */
export async function splitChanges(folder: string) {
  const cwd = await NodeFSP.realpath(folder);
  const cache: LeafCache = new Map();
  const { changes, listed } = await readChanges(cwd, cache);
  checkSize({ entries: asEntries(changes) }, []);
  // Taking them along needs two reads that agree, and by then the sandbox is paid for.
  if (fingerprint((await readChanges(cwd, cache)).changes) !== fingerprint(changes))
    throw failure("busy", "workspace");
  const comes = new Set(changes.map(({ path }) => path));
  return { comes: [...comes], stays: [...listed].filter((path) => !comes.has(path)) };
}

/** The same where nothing is taken along. */
export const uncommittedFiles = async (folder: string) => [...(await changedPaths(folder))];

/**
 * How far `commit` is from the branch it follows, by what this machine last fetched: `baseRef` where
 * that is one of a remote, else the upstream of `branch`, else the remote's default branch. That one
 * is `base` where it has more than an upstream.
 */
export async function readDivergence(
  cwd: string,
  {
    commit,
    branch,
    baseRef,
  }: Record<"commit", string> & Partial<Record<"branch" | "baseRef", string>>,
) {
  const options: GitOptions = { cwd, allow: [1, 128] };
  const count = async (range: string[]) =>
    (await gitLine(["rev-list", "--count", ...range, "--"], options)) || "0";
  const nameOf = async (ref: string) =>
    (await commitOf(options, ref)) && gitLine(["rev-parse", "--abbrev-ref", ref], options);
  const behindOf = async (ref: string) => Number(await count([ref, `^${commit}`]));
  const main = "refs/remotes/origin/HEAD";
  const names = [baseRef && `refs/remotes/${baseRef}`, branch && `${branch}@{upstream}`, main];
  for (const ref of names) {
    const follows = ref && (await nameOf(ref));
    if (!follows) continue;
    const ahead = Number(await count([commit, `^${ref}`]));
    // A branch that was pushed follows itself, however far the project has moved on.
    const base = baseRef === undefined && ref !== main ? await nameOf(main) : null;
    const behindBase = base && base !== follows ? await behindOf(main) : 0;
    return {
      follows,
      behind: await behindOf(ref),
      ahead,
      ...(base && behindBase && { base: { name: base, behind: behindBase } }),
    };
  }
  return null;
}

/** How many commits a checkout has that `commit` lacks. */
export const commitsBeside = async (cwd: string, commit: string) =>
  Number(await gitLine(["rev-list", "--count", "HEAD", `^${commit}`, "--"], { cwd }));

/**
 * What a checkout has beside `commit`, which it must be on, as entries of a snapshot's first root.
 * What a person would have to approve stays behind, and is named.
 */
export async function importChanges(folder: string, commit: string | null, blobs: Blobs) {
  const cwd = await NodeFSP.realpath(folder);
  const cache: LeafCache = new Map();
  for (let tries = 1; ; tries++)
    try {
      const state = await readChanges(cwd, cache);
      if (state.commit !== commit) throw failure("busy", "workspace");
      const entries = asEntries(state.changes);
      checkSize({ entries }, []);
      await saveChanges(cwd, undefined, state, blobs);
      if (fingerprint((await readChanges(cwd, cache)).changes) !== fingerprint(state.changes))
        throw failure("busy", "workspace");
      return { entries, stayed: state.stayed };
    } catch (error) {
      // Someone is still writing. Only two identical reads are the checkout at one time.
      if (!isFailure(error) || error.code !== "busy" || tries === 3) throw error;
    }
}

/**
 * The folder as it is now, with what is not committed. Nobody is asked, so what would need an
 * approval stays behind. Fails as busy when a file changes meanwhile.
 */
export async function importFolder(folder: string, blobs: Blobs) {
  const cwd = await NodeFSP.realpath(folder);
  const cache: LeafCache = new Map();
  const read = () => readRoot(cwd, undefined, cache, { large: () => true });
  const state = await read();
  const { git, branch, commit, withheld } = state;
  const left: LeftFile[] = [...state.leftOut];
  for (const { path, value, exception } of state.changes)
    if (exception && !left.some((file) => file.path === path))
      left.push({
        path,
        reason: exception,
        ...(value.kind === "file" && { sizeBytes: value.sizeBytes }),
      });
  const names = new Set(left.map(({ path }) => path));
  const changes = state.changes.filter(({ path }) => !names.has(path));
  await saveChanges(cwd, undefined, { ...state, changes }, blobs);
  const base = commit
    ? await exportBase({ cwd }, commit, branch, blobs)
    : { git, branch, commit, shallow: [], pack: null };
  const seen = (of: typeof state) => fingerprint({ ...of, leftOut: [] });
  if (seen(await read()) !== seen(state)) throw failure("busy", "workspace");
  return { base, changes, withheld, left };
}

export async function copyBytes(cwd: string) {
  const files = await gitRecords(["ls-tree", "-rlz", "HEAD"], { cwd });
  // `<mode> <type> <id> <size>\t<path>`, where a submodule has no size.
  const sizes = files.map((file) => Number(/^\S+ \S+ \S+ +(\d+)\t/.exec(file)?.[1] ?? 0));
  return 2 * sizes.reduce((sum, size) => sum + size, 0);
}

/** The name and email a commit in `cwd` would get, whichever config file sets them. */
export async function readAuthor(cwd: string) {
  const read = async (key: string) => {
    const options: GitOptions = { cwd, env: process.env, allow: [1] };
    const value = (await gitLine(["config", key], options))?.trim();
    return value && value.length <= 256 ? value : null;
  };
  const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
  return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
}
