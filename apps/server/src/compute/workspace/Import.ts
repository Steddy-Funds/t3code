// oxlint-disable effecttsgo/node-builtin-import -- Files are read the way the standalone guest reads them.
import * as NodeFSP from "node:fs/promises";

import { failure, fingerprint } from "../Core.ts";
import { exportBase } from "./Base.ts";
import type { Blobs } from "./Blobs.ts";
import { gitLine, type GitOptions } from "./Git.ts";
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

/** Reads Git objects only. The checkout, its index and its config stay out of it. */
export async function importRevision(cwd: string, revision: string, blobs: Blobs, name?: string) {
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
  const base = await exportBase(options, commit, branch, blobs);
  return { base, withheld: withheldPaths((await headEntries(commit, options)).keys()) };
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
