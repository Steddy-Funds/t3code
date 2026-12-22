// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share these Git readers.
import type { ComputeChangedFile, ComputeChanges, ComputeCommitChanges } from "@t3tools/contracts";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { failure } from "../Core.ts";
import { sensitiveName } from "../worker/Files.ts";
import { git, gitLine, gitUntil, runTo, withIndex, type GitOptions } from "./Git.ts";
import { namePolicy, validPath } from "./Policy.ts";

const fileLimit = 2000;
const patchLimit = 1024 * 1024;
/** One generated file must not take the place of all the others. */
const filePatchLimit = 256 * 1024;
const messageLimit = 10_000;
const timeoutMs = 60_000;

// A repository's own settings must not change the format, or run anything.
const diff = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.bigFileThreshold=2m",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--ignore-submodules=dirty",
  "--submodule=short",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const kinds: Record<string, ComputeChangedFile["change"]> = {
  A: "added",
  D: "deleted",
  R: "renamed",
};

/** One character per byte of a name, since not every name is UTF-8. */
const readNames = async (args: readonly string[], options: GitOptions) =>
  ((await git(args, options))?.toString("latin1") ?? "").split("\0").filter((name) => name !== "");
const readable = (name: string) => Buffer.from(name, "latin1").toString("utf8");

function excluding(name: string) {
  const path = readable(name);
  if (Buffer.from(path).toString("latin1") === name) return [`:(top,exclude,literal)${path}`];
  // An argument is always UTF-8, so only a pattern can stand for the other bytes.
  const pattern = name.replace(/[*?[\\]/g, "\\$&").replace(/[^ -~]/g, "[! -~]");
  return [`:(top,exclude,glob)${pattern}`, `:(top,exclude,glob)${pattern}/**`];
}

/** Reads `--raw --numstat -z`: every file's status first, then every file's lines. */
function changedFiles(records: readonly string[]) {
  const files: ComputeChangedFile[] = [];
  let at = 0;
  while (records[at]?.startsWith(":")) {
    const change = kinds[records[at++]?.split(" ").at(-1)?.[0] ?? ""] ?? "modified";
    const next = () => readable(records[at++] ?? "");
    const first = next();
    const renamed = change === "renamed" && { path: next(), previousPath: first };
    files.push({ path: first, ...renamed, change, additions: null, deletions: null });
  }
  return files.map((file) => {
    const [additions = "", deletions = "", path] = records[at++]?.split("\t") ?? [];
    // A renamed file's two names come after it.
    if (path === "") at += 2;
    const count = (text: string) => (/^\d+$/.test(text) ? Number(text) : null);
    return { ...file, additions: count(additions), deletions: count(deletions) };
  });
}

/** Each file's part, without the ones that are too large. */
async function readPatch(args: readonly string[], options: GitOptions) {
  let patch = "";
  let part = "";
  let rest = "";
  let truncated = false;
  const close = () => {
    if (part.length > filePatchLimit) truncated = true;
    else patch += part;
    part = "";
  };
  // One byte per character, so that no limit or chunk cuts a character in two.
  await gitUntil(args, options, (bytes) => {
    const lines = (rest + bytes.toString("latin1")).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("diff --git ")) close();
      if (part.length <= filePatchLimit) part += `${line}\n`;
    }
    return patch.length <= patchLimit;
  });
  if (patch.length > patchLimit) truncated = true;
  else close();
  return { patch: Buffer.from(patch, "latin1").toString("utf8"), truncated };
}

/** What differs between `start` and `to`, or the files as they are now. */
async function compare(options: GitOptions, start: string, to?: string): Promise<ComputeChanges> {
  const here = await git(["cat-file", "-e", `${start}^{tree}`], {
    ...options,
    allow: [1, 128],
  });
  // Older saves leave it behind once a thread has many commits, and so does what starts from one.
  if (!here) throw failure("not_found", "expired");
  const between = [start, ...(to ? [to] : [])];
  const names = await readNames(
    [...diff, "--no-renames", "--name-only", "-z", ...between],
    options,
  );
  const kept = names.filter((path) => namePolicy(path) !== "policy");
  // Up to the name that decides it, so that a whole folder is left out at once.
  const folders = new Set(
    kept.map((path) => {
      const parts = path.split("/");
      return parts.slice(0, parts.findIndex(sensitiveName) + 1).join("/");
    }),
  );
  const range = ["-M", ...between, "--", ":/", ...[...folders].flatMap(excluding)];
  const files = changedFiles(
    await readNames([...diff, "--raw", "--numstat", "-z", ...range], options),
  );
  const { patch, truncated } = await readPatch([...diff, "--patch", ...range], options);
  return {
    files: files.slice(0, fileLimit),
    patch,
    truncated: truncated || files.length > fileLimit,
    withheld: kept.length,
  };
}

export const treeChanges = (options: GitOptions, start: string, tree: string) =>
  compare({ ...options, timeoutMs }, start, tree);

/** What a commit changed since its first parent, or all it has if it has none. */
export async function changesOfCommit(
  repository: GitOptions,
  commit: string,
): Promise<ComputeCommitChanges> {
  const options = { ...repository, timeoutMs };
  const raw = await git(["cat-file", "commit", commit], { ...options, allow: [1, 128] });
  if (!raw) throw failure("not_found", "workspace");
  const text = raw.toString("utf8");
  const end = text.indexOf("\n\n");
  // Git's own names for them skip one that is missing in a shallow repository.
  const [parent, ...others] = Array.from(
    text.slice(0, end).matchAll(/^parent (\w+)$/gm),
    ([, id = ""]) => id,
  );
  const start = parent ?? (await gitLine(["hash-object", "-t", "tree", "--stdin"], options));
  if (!start) throw failure("unavailable", "workspace");
  // A save has only the newest commits, and a branch merged since can have begun before them.
  if (parent && !(await git(["cat-file", "-e", parent], { ...options, allow: [1, 128] })))
    throw failure("not_found", "storage");
  return {
    message: text.slice(end + 2, end + 2 + messageLimit).trim(),
    ...(others.length > 0 && { merge: true as const }),
    changes: await compare(options, start, commit),
  };
}

/** Runs in the sandbox, as the job's user. Writes nothing there. */
export async function workspaceChanges(repository: GitOptions, from?: string) {
  const options = { ...repository, timeoutMs };
  const start =
    from ??
    (await gitLine(["rev-parse", "-q", "--verify", "HEAD^{commit}"], {
      ...options,
      allow: [1, 128],
    }));
  if (!start) throw failure("unsupported_surface", "workspace");
  const others = await readNames(["ls-files", "-z", "--others", "--exclude-standard"], options);
  // A folder is another repository.
  const added = others.filter((path) => !path.endsWith("/") && validPath(path));
  if (!added.length) return compare(options, start);
  // Git compares only what an index names, so files nobody has added go into a copy of it. The ID
  // they get there is never read: without a time and a size, Git reads the file.
  const { user, cwd } = repository;
  const asUser = (command: string, ...args: string[]) =>
    runTo(command, args, { cwd, user, timeoutMs }, new NodeStream.PassThrough().resume());
  const scratch = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-changes-"));
  try {
    if (user) await NodeFSP.chown(scratch, user.uid, user.gid);
    const index = NodePath.join(scratch, "index");
    const own = (await gitLine(["rev-parse", "--git-path", "index"], options)) ?? "";
    await asUser("cp", "--", NodePath.resolve(cwd, own), index);
    const copy = withIndex(options, index);
    const lines = added.slice(0, fileLimit).map((path) => `100644 ${start}\t${path}\0`);
    await git(["update-index", "-z", "--index-info"], {
      ...copy,
      input: Buffer.from(lines.join(""), "latin1"),
    });
    const found = await compare(copy, start);
    return { ...found, truncated: found.truncated || added.length > fileLimit };
  } finally {
    // It is the job's folder now, so only the job's rights may empty it.
    await asUser("rm", "-rf", "--", scratch);
  }
}
