import { failure } from "../Core.ts";
import { exportBase } from "./Base.ts";
import type { Blobs } from "./Blobs.ts";
import { gitLine, gitRecords, type GitOptions } from "./Git.ts";
import { headEntries, withheldPaths } from "./Tree.ts";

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
