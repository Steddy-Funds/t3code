// oxlint-disable effecttsgo/node-builtin-import -- It reads a checkout as Git names it.
import type { ComputeLeftOut, ComputeSnapshotEntry } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";

import { failure, fingerprint } from "../Core.ts";
import { exportBase } from "./Base.ts";
import type { Blobs } from "./Blobs.ts";
import { isFailure } from "./Failure.ts";
import { gitLine, gitRecords, keptIds, objectSizes, type GitOptions } from "./Git.ts";
import { checkSize, type WorkspaceBase } from "./Manifest.ts";
import type { LeftReason } from "./Policy.ts";
import { headEntries, readRoot, saveChanges, withheldPaths, type LeafCache } from "./Tree.ts";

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
 * Reads Git objects only. The checkout, its index and its config stay out of it. Beside `earlier`,
 * which the sandbox has, only what that lacks is packed.
 */
export async function importRevision(
  cwd: string,
  revision: string,
  blobs: Blobs,
  name?: string,
  earlier: WorkspaceBase["pack"] = null,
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
  const base = await exportBase(options, commit, branch, blobs, { earlier });
  return { base, withheld: withheldPaths((await headEntries(commit, options)).keys()) };
}

/**
 * What a checkout has beside `commit`, which it must be on, as entries of a snapshot's first root.
 * What a person would have to approve stays behind, and is named.
 */
export async function importChanges(folder: string, commit: string | null, blobs: Blobs) {
  const cwd = await NodeFSP.realpath(folder);
  const cache: LeafCache = new Map();
  // Only the user's own settings tell which files Git ignores here or keeps in another form.
  const own: GitOptions = { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
  const read = async () => {
    const state = await readRoot(cwd, undefined, cache, { large: () => true });
    const status = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];
    const listed = new Set((await gitRecords(status, own)).map((record) => record.slice(3)));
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
    return { ...state, changes, stayed: [...stayed.values()] };
  };
  for (let tries = 1; ; tries++)
    try {
      const state = await read();
      if (state.commit !== commit) throw failure("busy", "workspace");
      const entries = state.changes.map(({ path, layer, value }): ComputeSnapshotEntry => ({
        root: 0,
        path,
        layer,
        value,
        approval: "policy",
      }));
      checkSize({ entries }, []);
      await saveChanges(cwd, undefined, state, blobs);
      if (fingerprint((await read()).changes) !== fingerprint(state.changes))
        throw failure("busy", "workspace");
      return { entries, stayed: state.stayed };
    } catch (error) {
      // Someone is still writing. Only two identical reads are the checkout at one time.
      if (!isFailure(error) || error.code !== "busy" || tries === 3) throw error;
    }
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
