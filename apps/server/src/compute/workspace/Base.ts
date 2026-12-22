// oxlint-disable effecttsgo/node-builtin-import -- Packs are streamed between Git and the content store.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure, fingerprint } from "../Core.ts";
import { sizeLimit, type Blobs } from "./Blobs.ts";
import {
  git,
  gitLine,
  gitText,
  objectSizes,
  packedObjects,
  packObjects,
  type GitOptions,
} from "./Git.ts";
import { packsOf, type WorkspaceBase } from "./Manifest.ts";
import { namePolicy, validPath } from "./Policy.ts";
import { headEntries } from "./Tree.ts";

// Enough history for log, blame and local commits without shipping a whole repository.
const historyLimit = 100;
/** What other branches and stashes may add, in all. They share a pack with `HEAD`. */
const besideLimit = { refs: 50, commits: 200, sizeBytes: 32 * 1024 * 1024 };
const stashRef = "refs/stash";
/** What a merge that isn't committed yet merges. Without it the next commit is an ordinary one. */
const mergeRef = "MERGE_HEAD";

type Ref = NonNullable<WorkspaceBase["beside"]>["refs"][number];

/** Git hides the parents of a shallow commit. The commit object still names them. */
async function isGrafted(id: string, options: GitOptions) {
  const commit = await git(["cat-file", "commit", id], options);
  return /^tree \w+\nparent /.test(commit?.toString("latin1") ?? "");
}

const lines = (text: string | null) => (text ?? "").split("\n").filter(Boolean);

async function parentsOf(args: readonly string[], options: GitOptions) {
  const history = await gitText(["log", "-z", "--format=%H %P", ...args], options);
  return new Map(
    (history ?? "")
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const [id = "", ...rest] = line.trim().split(" ").filter(Boolean);
        return [id, rest] as const;
      }),
  );
}

async function shallowOf(
  commits: ReadonlyMap<string, readonly string[]>,
  packed: ReadonlyMap<string, unknown>,
  options: GitOptions,
) {
  const shallow: string[] = [];
  for (const [id, before] of commits)
    if (before.length ? before.some((parent) => !packed.has(parent)) : await isGrafted(id, options))
      shallow.push(id);
  return shallow;
}

/** Each object once, under the first name Git finds it by. A commit has none. */
const objectsOf = async (args: readonly string[], options: GitOptions) =>
  lines(await gitText(["rev-list", "--objects", "--missing=allow-any", ...args], options)).map(
    (line) => {
      const at = line.indexOf(" ");
      return at === -1
        ? { id: line, path: null }
        : { id: line.slice(0, at), path: line.slice(at + 1) };
    },
  );

const isWithheld = (path: string | null) => Boolean(path) && namePolicy(path ?? "") === "withheld";

/** The files of a commit that travel, and the names of those that don't. */
async function contentOf(commit: string, options: GitOptions) {
  const required: string[] = [];
  const withheld: string[] = [];
  for (const [path, { mode, object }] of await headEntries(commit, options))
    if (mode === "160000") continue;
    else if (!isWithheld(path)) required.push(object);
    else if (validPath(path)) withheld.push(path);
  return { required, withheld };
}

/**
 * What an open merge merges, the stashes, and the local branches with commits that neither `commit`
 * nor `start` has. The last two newest first.
 */
export async function refsBeside(
  options: GitOptions,
  commit: string | null,
  start: string | null,
): Promise<Ref[]> {
  const found = await git(["stash", "list", "-z", "--format=%H %gs"], options);
  const stashes = (found?.toString("utf8") ?? "").split("\0").filter(Boolean);
  const reached = await present([commit, start], options);
  const branches = await git(
    [
      "for-each-ref",
      "--sort=refname",
      "--sort=-committerdate",
      "--format=%(objectname) %(refname)",
      ...reached.map((id) => `--no-merged=${id}`),
      "refs/heads",
    ],
    options,
  );
  const merging = await gitLine(["rev-parse", "-q", "--verify", `${mergeRef}^{commit}`], {
    ...options,
    allow: [1, 128],
  });
  return [
    ...(merging ? [{ name: mergeRef, commit: merging }] : []),
    ...stashes.map((line) => {
      const [id = "", ...message] = line.split(" ");
      return { name: stashRef, commit: id, message: message.join(" ").slice(0, 1024).trim() };
    }),
    ...lines(branches?.toString("utf8") ?? null).map((line) => {
      const at = line.indexOf(" ");
      return { name: line.slice(at + 1), commit: line.slice(0, at) };
    }),
  ];
}

async function present(ids: readonly (string | null)[], options: GitOptions) {
  const found: string[] = [];
  for (const id of ids)
    if (
      id &&
      (await git(["cat-file", "-e", `${id}^{commit}`], { ...options, allow: [1, 128] })) !== null
    )
      found.push(id);
  return found;
}

/** What one more ref adds, or null if some of its content is not here. */
async function weigh({ name, commit }: Ref, reached: readonly string[], options: GitOptions) {
  const max = `--max-count=${besideLimit.commits + 1}`;
  const added = await objectsOf([max, commit, "--not", ...reached], options);
  // A stash keeps its index and its untracked files in parents of their own.
  const parts =
    name === stashRef ? lines(await gitText(["rev-parse", `${commit}^@`], options)).slice(1) : [];
  const contents = [];
  for (const part of [commit, ...parts]) contents.push(await contentOf(part, options));
  const required = contents.flatMap((content) => content.required);
  const travels = added.filter(({ path }) => path && !isWithheld(path)).map(({ id }) => id);
  const input = `${[...required, ...travels].join("\n")}\n`;
  const sizes = await objectSizes([], { ...options, input });
  if (!required.every((id) => sizes.has(id))) return null;
  return {
    required,
    withheld: contents.flatMap((content) => content.withheld),
    commits: added.filter(({ path }) => path === null).length,
    sizeBytes: travels.reduce((total, id) => total + Math.max(0, sizes.get(id) ?? 0), 0),
  };
}

/** Beside `earlier` only what it lacks, unless that is so much that a new full pack is better. */
async function packFor(
  objects: readonly string[],
  options: GitOptions,
  blobs: Blobs,
  earlier: WorkspaceBase["pack"],
): Promise<Pick<WorkspaceBase, "pack" | "added">> {
  if (!objects.length) return { pack: null };
  const create = (ids: readonly string[]) =>
    blobs.create((temporary) => packObjects(ids, options, temporary));
  const format = objects[0]?.length === 64 ? "sha256" : "sha1";
  const held =
    earlier && (await packedObjects(blobs.path(earlier.digest), format).catch(() => null));
  if (earlier && held) {
    const lacking = objects.filter((id) => !held.has(id));
    if (!lacking.length) return { pack: earlier };
    const added = await create(lacking);
    // What the full one has and nobody needs any more also counts towards the limit.
    const fits = earlier.sizeBytes + added.sizeBytes <= sizeLimit * 0.75;
    if (fits && added.sizeBytes <= earlier.sizeBytes / 2) return { pack: earlier, added };
  }
  return { pack: await create(objects) };
}

/**
 * Packs a commit with recent history, and as many of `refs` as fit. Files that only exist under
 * withheld names stay behind, so a committed credential never travels. Their names and IDs do,
 * which keeps every commit ID intact.
 */
export async function exportBase(
  options: GitOptions,
  commit: string | null,
  branch: string | null,
  blobs: Blobs,
  {
    refs = [],
    start = null,
    earlier = null,
  }: {
    readonly refs?: readonly Ref[];
    readonly start?: string | null;
    readonly earlier?: WorkspaceBase["pack"];
  } = {},
): Promise<WorkspaceBase> {
  const required = new Set(commit ? (await contentOf(commit, options)).required : []);
  const withheld = new Set<string>();
  const reached = refs.length ? await present([commit, start], options) : [];
  const kept: Ref[] = [];
  let [commits, sizeBytes] = [0, 0];
  for (const ref of refs) {
    if (kept.length === besideLimit.refs) break;
    const before = [...reached, ...kept.map((other) => other.commit)];
    const adds = await weigh(ref, before, options).catch(() => null);
    if (
      !adds ||
      commits + adds.commits > besideLimit.commits ||
      sizeBytes + adds.sizeBytes > besideLimit.sizeBytes
    )
      continue;
    kept.push(ref);
    commits += adds.commits;
    sizeBytes += adds.sizeBytes;
    for (const id of adds.required) required.add(id);
    for (const path of adds.withheld) withheld.add(path);
  }

  const recent = [`--max-count=${historyLimit}`];
  const history = commit
    ? await parentsOf([...recent, commit], options)
    : new Map<string, string[]>();
  const listed = commit ? await objectsOf([...recent, commit], options) : [];
  const beside = new Map<string, readonly string[]>();
  if (kept.length) {
    const tips = kept.map((ref) => ref.commit);
    for (const [id, before] of await parentsOf([...tips, "--not", ...reached], options))
      beside.set(id, before);
    // The other branches began there too, so their commits can still come out after a switch.
    if (start && reached.includes(start) && !history.has(start))
      for (const [id, before] of await parentsOf(["--max-count=1", start], options))
        beside.set(id, before);
    if (beside.size) listed.push(...(await objectsOf(["--no-walk", ...beside.keys()], options)));
  }
  const objects = new Set<string>();
  const hidden: string[] = [];
  for (const { id, path } of listed)
    if (isWithheld(path) && !required.has(id)) hidden.push(id);
    else objects.add(id);
  if (![...required].every((id) => objects.has(id)))
    throw failure("snapshot_mismatch", "workspace");
  // Git can't read a commit without the listing of every folder in it.
  for (const [id, size] of await objectSizes([], { ...options, input: `${hidden.join("\n")}\n` }))
    if (size < 0) objects.add(id);
  const base = {
    git: true,
    branch,
    commit,
    shallow: await shallowOf(history, history, options),
    ...(await packFor([...objects], options, blobs, earlier)),
  };
  if (!refs.length) return base;
  const shallow = await shallowOf(beside, new Map([...history, ...beside]), options);
  const left = refs.length - kept.length;
  return {
    ...base,
    beside: { found: fingerprint(refs), refs: kept, shallow, left, withheld: [...withheld] },
  };
}

/**
 * Rebuilds `HEAD`, the other branches, the stashes and their objects in an empty folder. The index
 * and files are left to the caller.
 */
export async function importBase(directory: string, base: WorkspaceBase, blobs: Blobs) {
  const options: GitOptions = { cwd: directory };
  const { commit, branch, beside } = base;
  const packs = packsOf(base);
  const refs = beside?.refs ?? [];
  const format = (commit ?? refs[0]?.commit)?.length === 64 ? "sha256" : "sha1";
  await git(["init", "-q", "--template=", `--object-format=${format}`], options);
  if (branch) await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`], options);
  if (!commit && !refs.length) return;
  if (!packs.length) throw failure("snapshot_mismatch", "protocol");
  for (const { digest } of packs) await blobs.verify(digest);
  for (const { digest } of packs) {
    const input = NodeFS.createReadStream(blobs.path(digest));
    await git(["index-pack", "--stdin", "--promisor"], { ...options, input });
  }
  const shallow = new Set([...base.shallow, ...(beside?.shallow ?? [])]);
  if (shallow.size)
    await NodeFSP.writeFile(
      NodePath.join(directory, ".git", "shallow"),
      `${[...shallow].join("\n")}\n`,
    );
  if (commit)
    await git(
      ["update-ref", "--no-deref", ...(branch ? [`refs/heads/${branch}`] : ["HEAD"]), commit],
      options,
    );
  // Git numbers stashes by their log, so the oldest goes in first, and one without a message needs
  // a line there too. One that fails is left for the restore to count: the files must still come.
  for (const { name, commit: tip, message } of refs.toReversed()) {
    if (name === mergeRef) {
      const folder = NodePath.join(directory, ".git");
      await NodeFSP.writeFile(NodePath.join(folder, mergeRef), `${tip}\n`);
      await NodeFSP.writeFile(NodePath.join(folder, "MERGE_MSG"), `Merge commit '${tip}'\n`);
      // Git merges fast where it can, so a merge like that is only open if that was refused.
      await NodeFSP.writeFile(NodePath.join(folder, "MERGE_MODE"), "no-ff");
      continue;
    }
    const log = name === stashRef ? ["--create-reflog", "-m", message || "stash"] : [];
    await git(["update-ref", ...log, name, tip], options).catch(() => null);
  }
  // Marks the withheld objects as known to be elsewhere, so gc and fsck accept their absence.
  await git(["config", "core.repositoryFormatVersion", "1"], options);
  await git(["config", "extensions.partialClone", "withheld"], options);
  await git(["config", "remote.withheld.promisor", "true"], options);
}
