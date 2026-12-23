// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share these Git readers.
import type {
  ComputeCommitProblem,
  ComputeCommits,
  ComputeDigest,
  ComputeLeftOut,
  ComputeSnapshotEntry,
  ComputeSnapshotManifest,
  ComputeWorkerResult,
  ComputeWorkspaceCommand,
} from "@t3tools/contracts";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure, fingerprint } from "../Core.ts";
import {
  addedSavedValue,
  countSavedValues,
  heldValue,
  type ComputeSavedValue,
  type SavedValueCounts,
} from "../SavedValues.ts";
import type { Blobs } from "./Blobs.ts";
import {
  git,
  gitBlobs,
  gitLine,
  gitRecords,
  gitText,
  objectSizes,
  packObjects,
  withDate,
  type GitOptions,
} from "./Git.ts";
import { readAuthor } from "./Import.ts";
import {
  leftOutFields,
  packsOf,
  readBase,
  sortEntries,
  uncommittedBytes,
  type Uncommitted,
} from "./Manifest.ts";
import {
  mayLack,
  namePolicy,
  ownTool,
  safeLink,
  sandboxPolicy,
  staysInSandbox,
  validPath,
} from "./Policy.ts";
import { readFiles } from "./Reader.ts";
import { applyIndex } from "./Restore.ts";
import { headEntries, indexEntries } from "./Tree.ts";

const commitLimit = 100;
const problemLimit = 50;
const listLimit = 50;
const allChanges = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];
const gitlink = "160000";
const symlink = "120000";
const absent = "000000";
/** Larger blobs are neither a link T3 accepts nor an LFS pointer. */
const smallBlob = 4096;
const lfsPointer = "version https://git-lfs.github.com/spec/v1\n";
const ciFile =
  /^(?:\.(?:github|gitea|forgejo)\/(?:workflows|actions)\/|\.(?:circleci|buildkite|woodpecker|gitlab)\/|\.(?:gitlab-ci|travis|drone|woodpecker|cirrus)\.ya?ml$|(?:azure|bitbucket)-pipelines[^/]*\.ya?ml$|Jenkinsfile)/;

interface Introduced {
  readonly commit: string;
  /** Null when it is not valid UTF-8. */
  readonly path: string | null;
  readonly before: readonly string[];
  /** What each parent has there. */
  readonly from: readonly string[];
  readonly mode: string;
  readonly object: string;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const decodePath = (latin1: string) => {
  try {
    return strictUtf8.decode(Buffer.from(latin1, "latin1"));
  } catch {
    return null;
  }
};

/** What each commit has at a path that none of its parents has there. Null if a tree is missing. */
async function introduced(commits: readonly string[], options: GitOptions) {
  const output = await git(
    ["diff-tree", "--stdin", "-c", "-r", "-z", "--root", "--no-renames", "--raw", "--no-abbrev"],
    { ...options, input: `${commits.join("\n")}\n`, allow: [128] },
  );
  if (!output) return null;
  const found: Introduced[] = [];
  const tokens = output.toString("latin1").split("\0");
  let commit = "";
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at] ?? "";
    if (!token.startsWith(":")) {
      commit = token || commit;
      continue;
    }
    const parents = token.lastIndexOf(":") + 1;
    const fields = token.slice(parents).split(" ");
    found.push({
      commit,
      path: decodePath(tokens[++at] ?? ""),
      before: fields.slice(0, parents),
      from: fields.slice(parents + 1, parents * 2 + 1),
      mode: fields[parents] ?? "",
      object: fields[parents * 2 + 1] ?? "",
    });
  }
  return found;
}

/** How often each of these blobs has each value. A blob that is not there is left out. */
export async function countInBlobs(
  ids: Iterable<string>,
  options: GitOptions,
  values: readonly ComputeSavedValue[],
) {
  const counts = new Map<string, SavedValueCounts>();
  const sizes = await objectSizes([], { ...options, input: [...ids].join("\n") });
  const present = [...sizes].flatMap(([id, size]) => (size < 0 ? [] : [id]));
  await gitBlobs(present, options, async (id, _size, content) => {
    counts.set(id, await countSavedValues(content, values));
  });
  return counts;
}

const plain = (text = "") => text.replace(/\p{Cc}/gu, " ").trim();

/** The commits in `range`, newest first, and what they change. */
async function readCommits(range: readonly string[], options: GitOptions) {
  const listed = await gitText(
    ["log", "-z", "--topo-order", "--format=%H%x1f%an%x1f%at%x1f%P%x1f%s", ...range],
    options,
  );
  const commits = (listed ?? "")
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const [id = "", author, seconds, parents = "", ...subject] = record.split("\x1f");
      const atMs = Math.max(0, Number(seconds) || 0) * 1000;
      const merge = parents.includes(" ") && { merge: true as const };
      return { id, subject: plain(subject.join(" ")), author: plain(author), atMs, ...merge };
    });
  const files = await introduced(
    commits.map(({ id }) => id),
    options,
  );
  const changed = new Map<string, number>();
  for (const { commit } of files ?? []) changed.set(commit, (changed.get(commit) ?? 0) + 1);
  return { commits: commits.map((c) => ({ ...c, files: changed.get(c.id) ?? 0 })), files };
}

const count = async (range: readonly string[], options: GitOptions) =>
  Number(await gitLine(["rev-list", "--count", ...range], options));

export const descends = async (commit: string, from: string, options: GitOptions) =>
  (await git(["merge-base", "--is-ancestor", from, commit], { ...options, allow: [1, 128] })) !==
  null;

/** Those that only another user can read. Git makes no commit with one of them. */
async function unreadable({ cwd, user }: GitOptions, paths: readonly string[]) {
  const found = new Set<string>();
  const requests = paths.map((path) => ({ path, limit: -1 }));
  await readFiles(cwd, user, requests, async ({ path }, { kind }) => {
    if (kind === "denied") found.add(path);
  });
  return found;
}

/**
 * Runs where the commits are. Packs what those after `start` and `tip` add, without uncommitted
 * changes and without the content of files T3 never copies to where they go.
 */
export async function exportCommits(
  options: GitOptions,
  {
    start,
    tip,
    from = "HEAD",
    toSandbox = false,
  }: {
    readonly start: string;
    readonly tip: string | null;
    readonly from?: string;
    readonly toSandbox?: boolean;
  },
  blobs: Blobs,
): Promise<Extract<ComputeWorkerResult, { kind: "commits" }>> {
  const head = await gitLine(["rev-parse", "-q", "--verify", `${from}^{commit}`], {
    ...options,
    allow: [1],
  });
  const changed = await gitRecords(allChanges, options);
  const mine = changed
    .map((record) => record.slice(3))
    .filter((path) => sandboxPolicy(path.replace(/\/$/, "")) !== "withheld");
  const uncommitted = mine.length;
  const policy = toSandbox ? sandboxPolicy : namePolicy;
  const all = mine.filter((path) => !path.endsWith("/"));
  const stays = all.filter((path) => policy(path) === "withheld" && validPath(path));
  const files = all.filter((path) => policy(path) !== "withheld");
  const closed = await unreadable(options, files);
  const left = [...closed].filter(validPath);
  const found = {
    kind: "commits" as const,
    head,
    uncommitted,
    uncommittedFiles: files.filter((path) => !closed.has(path)).slice(0, listLimit),
    ...leftOutFields([
      ...stays.map(ownTool),
      ...left.map((path) => ({
        root: 0,
        path,
        reason: "link" as const,
        unreadable: true as const,
      })),
    ]),
  };
  if (!head || !(await descends(head, start, options)))
    return { ...found, ahead: null, pack: null };
  const known = await git(["cat-file", "-e", `${tip ?? start}^{commit}`], {
    ...options,
    allow: [1, 128],
  });
  const range = [head, `^${start}`, ...(tip && known ? [`^${tip}`] : [])];
  const ahead = await count(range, options);
  const result = { ...found, ahead };
  if (!ahead || ahead > commitLimit) return { ...result, pack: null };
  const commits = ((await gitText(["rev-list", ...range], options)) ?? "").split("\n").slice(0, -1);
  const trees = await gitText(
    ["rev-list", "--objects", "--filter=blob:none", "--missing=allow-any", ...range],
    options,
  );
  const added = (await introduced(commits, options)) ?? [];
  const wanted = new Set(
    added.flatMap(({ path, mode, object }) =>
      mode === absent || mode === gitlink || (path && policy(path) === "withheld") ? [] : [object],
    ),
  );
  // Asking for a file that was kept back fails here, so ask what there is.
  const present = await objectSizes(["--batch-all-objects"], options);
  const ids = (trees ?? "").split("\n").map((line) => line.split(" ", 1)[0] ?? "");
  const packed = [...ids.filter(Boolean), ...[...wanted].filter((id) => present.has(id))];
  const { digest } = await blobs.create((temporary) => packObjects(packed, options, temporary));
  return { ...result, pack: digest };
}

interface Layer {
  readonly branch: string;
  readonly tip: string;
}

export interface CommitImport {
  readonly cwd: string;
  /** An empty folder for this import alone. */
  readonly scratch: string;
  /** The commit the sandbox started from. */
  readonly start: string;
  readonly branch: string;
  /** Where the branch is now. */
  readonly tip: string | null;
  /** Someone chose `branch`, so the commits go there or nowhere. */
  readonly named?: boolean;
  /** The branches the thread made, the newest first. */
  readonly layers?: readonly Layer[];
  readonly apply: boolean;
  /** `tip` is what a checkout is at. The project gets the commits, and no branch moves. */
  readonly forCheckout?: boolean | undefined;
  /** Where a branch is that earlier commits came to. Those were checked then. */
  readonly brought?: string | null | undefined;
  /** Returns the checked commits as a pack. */
  readonly packed?: boolean | undefined;
  /** No commit may add one of these to a file. */
  readonly values?: readonly ComputeSavedValue[];
  /** What came along and is still the same in the thread's worktree. Says how many would change. */
  readonly stillThere?:
    | {
        readonly files: readonly string[];
        /** The sandbox has another version of these, in no commit. */
        readonly changed: ReadonlySet<string>;
      }
    | undefined;
  readonly received: {
    readonly head: string;
    readonly uncommitted: number;
    readonly uncommittedFiles?: readonly string[] | undefined;
    readonly leftOut?: ComputeLeftOut | undefined;
    readonly ahead: number | null;
    readonly packs: readonly ComputeDigest[];
    /** The packs may lack older commits. */
    readonly cut?: boolean;
    /** Uncommitted changes to bring as one more commit. */
    readonly changes: readonly ComputeSnapshotEntry[];
    /** The changes it began with that are gone, and the commit they were beside. */
    readonly gone?: { readonly since: string | null; readonly paths: readonly string[] };
    readonly message?: string | undefined;
  };
}

/** Uncommitted files of the one who started this work. No commit can say what became of them. */
export interface UndoneChanges {
  readonly deleted: readonly string[];
  /** Back at what is committed. */
  readonly restored: readonly string[];
}

export async function branchTip(options: GitOptions, branch: string) {
  const ref = `refs/heads/${branch}`;
  if (!(await git(["check-ref-format", ref], { ...options, allow: [1] })))
    throw failure("invalid_request", "workspace");
  const tip = await gitLine(["rev-parse", "-q", "--verify", `${ref}^{commit}`], {
    ...options,
    allow: [1],
  });
  return tip || null;
}

/** Those of the branches that exist, in the same order. */
export async function layerTips(options: GitOptions, branches: readonly string[]) {
  if (!branches.length) return [];
  const refs = branches.map((branch) => `refs/heads/${branch}`);
  const args = ["for-each-ref", "--format=%(refname) %(objectname)", ...refs];
  const found = new Map(
    ((await gitText(args, options)) ?? "")
      .split("\n")
      .map((line) => line.split(" ", 2) as [string, string]),
  );
  return branches.flatMap((branch): Layer[] => {
    const tip = found.get(`refs/heads/${branch}`);
    return tip ? [{ branch, tip }] : [];
  });
}

/** What a folder is at. */
export async function checkedOut(cwd: string) {
  const options: GitOptions = { cwd, allow: [1] };
  const commit = await gitLine(["rev-parse", "-q", "--verify", "HEAD^{commit}"], options);
  const branch = await gitLine(["symbolic-ref", "-q", "--short", "HEAD"], options);
  return { commit: commit || null, branch: branch || null };
}

const unfinishedFiles = [
  ["rebase", "rebase-merge"],
  ["rebase", "rebase-apply"],
  ["merge", "MERGE_HEAD"],
  ["cherry-pick", "CHERRY_PICK_HEAD"],
  ["revert", "REVERT_HEAD"],
  // Between two of several commits.
  ["cherry-pick", "sequencer"],
  ["bisect", "BISECT_LOG"],
] as const;

/** The Git command a checkout is in the middle of. A move of `HEAD` would get lost in it. */
export async function unfinishedIn(cwd: string) {
  const names = unfinishedFiles.flatMap(([, file]) => ["--git-path", file]);
  const paths = ((await gitText(["rev-parse", ...names], { cwd })) ?? "").split("\n");
  for (const [at, [command]] of unfinishedFiles.entries())
    if (NodeFS.existsSync(NodePath.resolve(cwd, paths[at] ?? ""))) return command;
  return null;
}

export const isCheckedOut = async (options: GitOptions, branch: string) =>
  Boolean(
    await gitLine(["for-each-ref", "--format=%(worktreepath)", `refs/heads/${branch}`], options),
  );

/** Without the changes a child found at its start and left as they were, and which of those are gone. */
function ownChanges(
  { entries, leftOut }: ComputeSnapshotManifest,
  inherited: readonly ComputeSnapshotEntry[],
) {
  // One path can have a staged state and another one in the worktree.
  const states = (all: readonly ComputeSnapshotEntry[]) => {
    const byPath = new Map<string, string>();
    for (const { path, layer, value } of sortEntries(all))
      byPath.set(path, `${byPath.get(path) ?? ""}${fingerprint([layer, value])}`);
    return byPath;
  };
  const [now, before] = [states(entries), states(inherited)];
  const left = new Set(leftOut?.files.map(({ path }) => path));
  return {
    changes: entries.filter(({ path }) => now.get(path) !== before.get(path)),
    gone: [...before.keys()].filter((path) => !now.has(path) && !left.has(path)),
  };
}

/** How many files that came along are uncommitted and still as they were. */
export function untouchedFiles(
  snapshot: ComputeSnapshotManifest,
  started: readonly ComputeSnapshotEntry[],
) {
  const count = (entries: readonly ComputeSnapshotEntry[]) =>
    new Set(entries.map(({ path }) => path)).size;
  return count(snapshot.entries) - count(ownChanges(snapshot, started).changes);
}

async function undoneChanges(
  { since, paths }: NonNullable<CommitImport["received"]["gone"]>,
  head: string,
  options: GitOptions,
): Promise<UndoneChanges | null> {
  if (!paths.length) return null;
  const between = ["diff-tree", "-r", "-z", "--name-only", "--no-renames"];
  const allow = [1, 128];
  const committed = new Set(
    since ? await gitRecords([...between, since, head], { ...options, allow }) : [],
  );
  const undone = paths.filter((path) => !committed.has(path));
  if (!undone.length) return null;
  const there = await headEntries(head, options);
  return {
    deleted: undone.filter((path) => !there.has(path)),
    restored: undone.filter((path) => there.has(path)),
  };
}

/** What a snapshot says of the commits. Its packs also hold the ones before the start. */
export async function savedCommits(
  snapshot: ComputeSnapshotManifest,
  blobs: Blobs,
  inherited?: ComputeSnapshotManifest,
) {
  const [saved, ...others] = snapshot.bases;
  if (!saved || others.length) throw failure("unsupported_surface", "roots");
  const base = readBase(await blobs.read(saved.treeDigest));
  const { commit: head, shallow } = base;
  const { changes, gone: paths } = ownChanges(snapshot, inherited?.entries ?? []);
  const gone = { since: inherited?.bases[0]?.commit ?? null, paths };
  const uncommitted = new Set(changes.map(({ path }) => path)).size;
  const files = changes.filter((entry) => !staysInSandbox(entry)).map(({ path }) => path);
  const uncommittedFiles = [...new Set(files)].slice(0, listLimit);
  const cut = shallow.length > 0;
  const packs = packsOf(base).map(({ digest }) => digest);
  const stays = new Set(changes.filter(staysInSandbox).map(({ path }) => path));
  const left = leftOutFields([...stays].map(ownTool));
  const found = { head, uncommitted, uncommittedFiles, ...left, ahead: 0, packs, cut };
  return { kind: "commits" as const, ...found, changes, gone };
}

const identity = ({
  name = "T3 Code",
  email = "t3-code@localhost",
}: Awaited<ReturnType<typeof readAuthor>>) => [
  "-c",
  `user.name=${name}`,
  "-c",
  `user.email=${email}`,
];

/** Commits what a snapshot has beside `head`, staged or not. */
async function commitChanges(
  repository: GitOptions,
  head: string,
  entries: readonly ComputeSnapshotEntry[],
  author: Awaited<ReturnType<typeof readAuthor>>,
  message: string | undefined,
  blobs: Blobs,
) {
  // Of a file with both layers, the worktree's comes last and is what the file has now.
  const latest = new Map(sortEntries(entries).map((entry) => [entry.path, entry]));
  await applyIndex(repository, { commit: head }, [...latest.values()], blobs);
  const tree = await gitLine(["write-tree", "--missing-ok"], repository);
  if (!tree || tree === (await gitLine(["rev-parse", `${head}^{tree}`], repository))) return head;
  const commit = ["commit-tree", tree, "-p", head, "-m"];
  // A person's own message is said once, and has the time it was said.
  if (message)
    return (await gitLine([...identity(author), ...commit, message], repository)) ?? head;
  const date = await gitLine(["log", "-1", "--format=@%ct +0000", head], repository);
  const options = withDate(repository, date ?? "");
  return (await gitLine([...identity(author), ...commit, "Uncommitted changes"], options)) ?? head;
}

/** Copies these files as they are now, for a look at what is in them. */
async function copyFiles(
  { cwd, user }: GitOptions,
  paths: readonly string[],
  objectAt: (path: string) => string | undefined,
  blobs: Blobs,
) {
  const files: Uncommitted[number][] = [];
  const requests = paths.map((path) => ({ path }));
  await readFiles(cwd, user, requests, async ({ path }, found, content) => {
    if (found.kind !== "file" && found.kind !== "symlink") return;
    const source = found.kind === "file" ? content : found.destination;
    const { digest } = await blobs.create((temporary) =>
      NodeFSP.writeFile(temporary, source, { mode: 0o600 }),
    );
    const object = objectAt(path);
    files.push({ path, digest, ...(object && { object }) });
  });
  return blobs.put(uncommittedBytes(files));
}

/**
 * Runs in the sandbox. What T3 never takes out stays as it is, also if the agent has staged it, and
 * so does what the user there can't read.
 */
export async function commitAll(
  options: GitOptions,
  {
    message,
    expectedHead,
    list,
    without = [],
  }: Omit<Extract<ComputeWorkspaceCommand, { kind: "commit" }>, "kind">,
  blobs: Blobs,
): Promise<Extract<ComputeWorkerResult, { kind: "committed" | "uncommitted" }>> {
  const headOf = () => gitLine(["rev-parse", "HEAD^{commit}"], options);
  if ((await headOf()) !== expectedHead) throw failure("busy", "workspace");
  // Git makes no commit of chosen files in the middle of either.
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD"])
    if (await gitLine(["rev-parse", "-q", "--verify", name], { ...options, allow: [1] }))
      throw failure("unsupported_surface", "merge");
  await indexEntries(options);
  const changed = await gitRecords(allChanges, options);
  const stays = new Set(without);
  const mine = changed.flatMap((record) => {
    const path = record.slice(3);
    // A folder in this list is a repository of its own.
    return path.endsWith("/") || namePolicy(path) === "withheld" || stays.has(path)
      ? []
      : [{ path, added: record.startsWith("??") }];
  });
  if (list) {
    const head = await headEntries(expectedHead, options);
    const paths = mine.map(({ path }) => path).filter(validPath);
    const files = await copyFiles(options, paths, (path) => head.get(path)?.object, blobs);
    return { kind: "uncommitted", files };
  }
  const closed = await unreadable(
    options,
    mine.map(({ path }) => path),
  );
  const files = mine.filter(({ path }) => !closed.has(path));
  if (!files.length) return { kind: "committed", head: expectedHead };
  const only = (paths: readonly { readonly path: string }[]) => ({
    ...options,
    input: paths.map(({ path }) => `${path}\0`).join(""),
  });
  const listed = ["--pathspec-from-file=-", "--pathspec-file-nul"];
  const added = files.filter((file) => file.added);
  if (added.length) await git(["--literal-pathspecs", "add", ...listed], only(added));
  const commit = ["commit", "-q", "--only", "--no-verify", "--no-gpg-sign", "-m", message];
  const [name, email] = await Promise.all(
    ["user.name", "user.email"].map((key) => gitLine(["config", key], { ...options, allow: [1] })),
  );
  const author = { ...(name && { name }), ...(email && { email }) };
  // Nothing is left to commit of a file that was staged and then deleted.
  const input = { ...only(files), allow: [1] };
  await git(["--literal-pathspecs", ...identity(author), ...commit, ...listed], input);
  return { kind: "committed", head: (await headOf()) ?? expectedHead };
}

/** Runs in the sandbox. Only adds a branch or moves one of T3's forward, and checks nothing out. */
export async function receiveCommits(
  options: GitOptions,
  {
    branch,
    head,
    pack,
  }: Pick<Extract<ComputeWorkspaceCommand, { kind: "receive" }>, "branch" | "head" | "pack">,
  blobs: Blobs,
) {
  await blobs.verify(pack);
  const input = NodeFS.createReadStream(blobs.path(pack));
  await git(["index-pack", "--stdin"], { ...options, input });
  // What the commits build on may have gone since, with an earlier sandbox.
  if (!(await git(["rev-list", "--quiet", head, "--not", "HEAD"], { ...options, allow: [1, 128] })))
    throw failure("not_found", "expired");
  if (await descends("HEAD", head, options)) return null;
  for (let at = 1; at < 100; at++) {
    const name = at === 1 ? branch : `${branch}-${at}`;
    const tip = await branchTip(options, name);
    if (tip === head) return name;
    if (tip && (!(await descends(head, tip, options)) || (await isCheckedOut(options, name))))
      continue;
    const from = tip ?? "0".repeat(head.length);
    if (
      await git(["update-ref", `refs/heads/${name}`, head, from], { ...options, allow: [1, 128] })
    )
      return name;
    throw failure("busy", "workspace");
  }
  throw failure("busy", "workspace");
}

/**
 * Checks commits a sandbox sent, in scratch repositories beside the project. Only when all of them
 * pass and `apply` is set does the project get their objects and its branch the new commit. No file
 * is checked out and no hook runs.
 */
export async function importCommits(
  input: CommitImport,
  blobs: Blobs,
): Promise<ComputeCommits & { readonly pack?: ComputeDigest; readonly undone?: UndoneChanges }> {
  const { cwd, scratch, start, branch, tip, named, layers = [], apply } = input;
  const { forCheckout, brought, packed, received, stillThere, values = [] } = input;
  const { uncommitted, uncommittedFiles, leftOut, ahead, packs, cut, gone, message } = received;
  const changes = received.changes.filter((entry) => !staysInSandbox(entry));
  let { head } = received;
  const project: GitOptions = { cwd };
  const problems: ComputeCommitProblem[] = [];
  const outcome = {
    branch,
    base: start,
    head,
    applied: tip === head,
    commits: [] as ComputeCommits["commits"],
    ciFiles: [] as readonly string[],
    uncommitted,
    ...(uncommittedFiles?.length && { uncommittedFiles }),
    ...(leftOut && { leftOut }),
    problems,
  };
  const refuse = (
    rule: ComputeCommitProblem["rule"],
    commit = head,
    total?: number,
    layer?: ComputeCommitProblem["layer"],
  ) => ({
    ...outcome,
    problems: [
      { rule, commit, ...(total === undefined ? {} : { count: total }), ...(layer && { layer }) },
    ],
  });
  if (!packed && !forCheckout) {
    // Also where nothing is new: they stay in the list until they are pushed, whichever layer has them.
    const tips = new Set([...(tip ? [tip] : []), ...layers.map((layer) => layer.tip)]);
    const unpushed = [`--max-count=${commitLimit}`, ...tips, `^${start}`, "--not", "--remotes"];
    const { commits: here } = tips.size ? await readCommits(unpushed, project) : { commits: [] };
    if (here.length) Object.assign(outcome, { brought: here });
  }
  const at = layers.findIndex((layer) => layer.branch === branch);
  if (tip !== head && !changes.length) {
    const holders: Layer[] = [];
    for (const layer of named ? layers.slice(at, at + 1) : layers)
      if (await descends(layer.tip, head, project)) holders.push(layer);
    const holder = holders.find((layer) => layer.tip === head) ?? holders[0];
    if (holder) return { ...outcome, branch: holder.branch, applied: holder.tip === head };
  }
  if (ahead === null) {
    if (named && tip && at >= 0) return refuse("diverged", tip);
    const below = named ? undefined : layers.find((layer) => layer.branch !== branch);
    return refuse("history", start, undefined, below && { branch: below.branch, is: "below" });
  }
  if (ahead > commitLimit) return refuse("too_many", head, ahead);

  const format = (await gitLine(["rev-parse", "--show-object-format"], project)) ?? "sha1";
  const gitPath = async (name: string) =>
    NodePath.resolve(cwd, (await gitLine(["rev-parse", "--git-path", name], project)) ?? name);
  const objects = await gitPath("objects");
  const shallow = await NodeFSP.readFile(await gitPath("shallow")).catch(() => null);
  const open = async (name: string, alternates: readonly string[]): Promise<GitOptions> => {
    const folder = NodePath.join(scratch, name);
    const args = ["init", "-q", "--bare", "--template=", `--object-format=${format}`, folder];
    await git(args, { cwd: scratch });
    if (alternates.length) {
      const list = `${alternates.map((path) => JSON.stringify(path)).join("\n")}\n`;
      await NodeFSP.mkdir(NodePath.join(folder, "objects", "info"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(folder, "objects", "info", "alternates"), list);
      if (shallow) await NodeFSP.writeFile(NodePath.join(folder, "shallow"), shallow);
    }
    return { cwd: folder };
  };
  // Holds only what the sandbox sent, so it shows what the sandbox really has.
  const sent = await open("sent", []);
  for (const pack of packs) {
    const stream = NodeFS.createReadStream(blobs.path(pack));
    await git(["index-pack", "--stdin"], { ...sent, input: stream });
  }
  const view = await open("view", [NodePath.join(sent.cwd, "objects"), objects]);
  if (!(await descends(head, start, view)))
    return cut ? refuse("too_many") : refuse("history", start);
  if (named)
    for (const later of layers.slice(0, Math.max(at, 0)))
      if (
        (await descends(head, later.tip, view)) &&
        !(tip && (await descends(tip, later.tip, project)))
      )
        return refuse("diverged", later.tip, undefined, { branch: later.branch, is: "above" });
  if (tip && !(await descends(head, tip, view))) {
    // A fix for a lower layer, or a rewrite of this one: only whoever made the commits knows.
    if (!named)
      for (const below of layers)
        if (await descends(head, below.tip, view)) {
          const fresh = await count([head, `^${start}`, `^${below.tip}`], view);
          return refuse("diverged", tip, fresh, { branch: below.branch, is: "below" });
        }
    return refuse("diverged", tip);
  }
  const undone = gone && (await undoneChanges(gone, head, view));
  if (undone) Object.assign(outcome, { undone });
  const sizes = await objectSizes(["--batch-all-objects"], sent);
  if (changes.length) {
    const before = head;
    head = await commitChanges(view, before, changes, await readAuthor(cwd), message, blobs);
    const made = await gitText(["rev-list", "--objects", head, `^${before}`], view);
    const ids = (made ?? "").replace(/ .*$/gm, "");
    for (const [id, size] of await objectSizes([], { ...view, input: ids })) sizes.set(id, size);
    Object.assign(outcome, { head, uncommitted: leftOut?.count ?? 0, applied: tip === head });
    delete outcome.uncommittedFiles;
  }
  const known = [start, tip, brought].flatMap((commit) => (commit ? [`^${commit}`] : []));
  const range = [head, ...known];
  const total = await count(range, view);
  if (total > commitLimit) return refuse("too_many", head, total);
  const { commits, files } = await readCommits(range, view);
  outcome.commits = commits;
  if (!files) return refuse("missing_content");
  const report = (
    rule: ComputeCommitProblem["rule"],
    { commit, path }: Introduced,
    value?: ComputeSavedValue,
  ) => problems.push({ rule, commit, ...(path ? { path } : {}), ...(value && heldValue(value)) });
  // Made here while the thread worked on this machine, and merged in its sandbox since.
  const ours = files.some(({ path }) => path && mayLack(path))
    ? await objectSizes([], { ...project, input: commits.map(({ id }) => id).join("\n") })
    : new Map<string, number>();
  const toRead = new Map<string, Introduced[]>();
  for (const file of files) {
    const { path, mode, before, object } = file;
    if (mode === gitlink || before.includes(gitlink) || path === ".gitmodules")
      report("submodule", file);
    else if (mode === absent) continue;
    else if (path === null || !validPath(path)) report("invalid_path", file);
    else if (mayLack(path) && ours.has(file.commit)) continue;
    else if (namePolicy(path) === "withheld") report("withheld_file", file);
    else {
      // The sandbox knows the IDs of files it never got. Naming one would publish that file.
      const size = sizes.get(object) ?? -1;
      if (size < 0) report("missing_content", file);
      else if (size > smallBlob && mode === symlink) report("unsafe_link", file);
      else if (size <= smallBlob || values.length)
        toRead.set(object, [...(toRead.get(object) ?? []), file]);
    }
  }
  let pointers: Set<string> | null = null;
  const holding: Array<{ readonly file: Introduced; readonly counts: SavedValueCounts }> = [];
  await gitBlobs([...toRead.keys()], view, async (id, size, content) => {
    const chunks: Buffer[] = [];
    const kept = async function* () {
      for await (const bytes of content) {
        if (size <= smallBlob) chunks.push(bytes);
        yield bytes;
      }
    };
    const counts = await countSavedValues(kept(), values);
    const holds = counts.some((times) => times > 0);
    const text = Buffer.concat(chunks).toString("utf8");
    for (const file of toRead.get(id) ?? []) {
      if (holds) holding.push({ file, counts });
      if (file.mode === symlink) {
        if (!safeLink(file.path ?? "", text)) report("unsafe_link", file);
      } else if (text.startsWith(lfsPointer)) {
        // The file behind a new pointer is only in the sandbox. A moved pointer's is not.
        pointers ??= new Set([...(await headEntries(start, view)).values()].map((e) => e.object));
        if (!pointers.has(id)) report("lfs_pointer", file);
      }
    }
  });
  if (holding.length) {
    // What the file already held is no secret of this sandbox, also where a commit brings it back.
    const atStart = await headEntries(start, view);
    const before = holding.map(({ file, counts }) => {
      const first = atStart.get(file.path ?? "")?.object;
      return { file, counts, from: first ? [...file.from, first] : file.from };
    });
    const earlier = await countInBlobs(new Set(before.flatMap(({ from }) => from)), view, values);
    for (const { file, counts, from } of before) {
      const value = addedSavedValue(
        values,
        counts,
        from.map((id) => earlier.get(id)),
      );
      if (value) report("withheld_file", file, value);
    }
  }
  if (problems.length) return { ...outcome, problems: problems.slice(0, problemLimit) };

  const between = ["diff-tree", "-r", "-z", "--name-only", "--no-renames", start, head];
  const committed = new Set(await gitRecords(between, view));
  outcome.ciFiles = [...committed].filter((path) => ciFile.test(path));
  if (stillThere) {
    const { files: still, changed: later } = stillThere;
    const either = still.filter((path) => committed.has(path) || later.has(path)).length;
    const replaces = { committed: still.filter((path) => committed.has(path)).length, either };
    if (either) Object.assign(outcome, { replaces });
  }
  if (!commits.length) return outcome;

  // Only what the checked commits need, whatever else was sent.
  const needed = await gitText(["rev-list", "--objects", ...range], view);
  const ids = (needed ?? "").split("\n").map((line) => line.split(" ", 1)[0] ?? "");
  const clean = NodePath.join(scratch, "clean.pack");
  await packObjects(
    ids.filter((id) => sizes.has(id)),
    view,
    clean,
  );
  // A withheld file that the thread itself committed is in neither store, and `--strict` asks for it.
  const check = packed ? "--fsck-objects" : "--strict";
  const index = (options: GitOptions) =>
    git(["index-pack", check, "--stdin"], {
      ...options,
      input: NodeFS.createReadStream(clean),
      allow: [1, 128],
    });
  // Another sandbox gets the pack, and it checks that it has what these commits build on.
  const beside = packed ? [NodePath.join(sent.cwd, "objects"), objects] : [objects];
  if (!(await index(await open("check", beside)))) return refuse("invalid_object");
  if (packed) {
    const { digest } = await blobs.create((path) => NodeFSP.copyFile(clean, path));
    return { ...outcome, pack: digest };
  }
  if (!forCheckout && (await isCheckedOut(project, branch))) return refuse("checked_out");
  if (!apply) return outcome;
  if (!(await index(project))) throw failure("unavailable", "storage");
  if (forCheckout) return outcome;
  // Fails if the branch moved since it was read.
  const moved = await git(
    ["update-ref", `refs/heads/${branch}`, head, tip ?? "0".repeat(head.length)],
    {
      ...project,
      allow: [1, 128],
    },
  );
  if (!moved) throw failure("busy", "workspace");
  return { ...outcome, applied: true };
}

export const ownToolsStay =
  "T3 never takes changes to a project's own Claude skills and commands out of a sandbox. Work on them belongs in a thread on the user's machine: tell the user which files these are.";

/** What a branch can't bring, for whoever started the work. */
export function undoneText({ deleted, restored }: UndoneChanges) {
  const named = (paths: readonly string[]) =>
    `${paths.slice(0, 20).join(", ")}${paths.length > 20 ? ` and ${paths.length - 20} more` : ""}`;
  return [
    ...(deleted.length ? [`Deleted or renamed: ${named(deleted)}.`] : []),
    ...(restored.length ? [`Set back to what is committed: ${named(restored)}.`] : []),
    "You have these files uncommitted, so no branch can bring that. Do the same here if you want it.",
  ].join(" ");
}

/** What is wrong and what to change, for whoever made the commits. */
export function problemText(
  { rule, commit, path, count: total, savedValue, savedValueRetired, layer }: ComputeCommitProblem,
  { branch, base, commits }: Pick<ComputeCommits, "branch" | "base" | "commits">,
): string {
  const id = commit.slice(0, 12);
  const subject = commits.find((c) => c.id === commit)?.subject;
  const where = subject ? `Commit ${id} ("${subject}")` : `Commit ${id}`;
  const file = path ? `\`${path}\`` : "a file";
  const rewrite = `Change that commit itself, for example with a fixup commit and \`git rebase -i --autosquash\`. A later commit on top does not help.`;
  switch (rule) {
    case "history":
      if (layer)
        return `HEAD no longer builds on ${id}, the commit this sandbox started from. If your new commits belong to an earlier layer, such as ${layer.branch}, call again with its name as \`branch\`. If not, run \`git rebase ${id}\`.`;
      return `HEAD no longer builds on ${id}, the commit this sandbox started from. Run \`git reset --soft ${id}\` and commit your work again.`;
    case "diverged":
      if (layer?.is === "above")
        return `HEAD also has the commits of ${layer.branch}, a later layer, and they must not go to ${branch}. Check out the last commit you pushed to ${branch}, commit your change there or cherry-pick it, and call again. Then merge it into your work for ${layer.branch} and push that too.`;
      if (layer)
        return `HEAD does not build on ${branch}, the newest layer, but on ${layer.branch}. If your new commits belong to ${layer.branch}, call again with \`branch: "${layer.branch}"\`, then merge them into the layers above. If they replace commits of ${branch}, run \`git reset --soft ${id}\` and commit your newer changes on top.`;
      return `Branch ${branch} is at ${id}, and HEAD no longer builds on it. T3 only adds commits to that branch. Run \`git reset --soft ${id}\` and commit your newer changes on top.`;
    case "too_many":
      return `${total ?? `More than ${commitLimit}`} commits are not on ${branch} yet, and T3 takes at most ${commitLimit} at once. Combine some of them, for example with \`git rebase -i ${base.slice(0, 12)}\`.`;
    case "checked_out":
      return `Branch ${branch} is checked out in a folder on the user's machine, so T3 does not move it. The user has to switch that folder to another branch first.`;
    case "withheld_file":
      if (path && mayLack(path))
        return `${where} adds or changes ${file}. ${ownToolsStay} Leave the file out. ${rewrite}`;
      if (savedValue && savedValueRetired)
        return `${where} adds or changes ${file}, which holds a saved value that was removed or replaced, ${savedValue}. T3 still never takes it out of a sandbox. Take it out of the file. If it is an ordinary word in this project and no secret, tell the user instead: where T3 lists the refused file, they can say that it wasn't a secret. ${rewrite}`;
      if (savedValue)
        return `${where} adds or changes ${file}, which holds the saved value ${savedValue}. T3 never takes one out of a sandbox. Have the program read it from the environment variable. ${rewrite}`;
      return `${where} adds or changes ${file}. Files with this name can hold credentials, so T3 never takes them out of a sandbox. Leave the file out. ${rewrite}`;
    case "missing_content":
      return `${where} contains ${file}, but its content is not in this sandbox, because the user's machine kept it back. Leave the file out. ${rewrite}`;
    case "submodule":
      return `${where} adds, changes or removes a submodule (${file}). T3 can't take submodule changes out of a sandbox yet. Leave them out. ${rewrite}`;
    case "lfs_pointer":
      return `${where} adds ${file} as a Git LFS pointer. The file behind it exists only in this sandbox. Leave it out, or commit the file without LFS. ${rewrite}`;
    case "unsafe_link":
      return `${where} contains the symbolic link ${file}, which points outside the repository or at a file T3 keeps back. Remove it or point it at a file in the repository. ${rewrite}`;
    case "invalid_path":
      return `${where} contains ${file}, whose name T3 can't use: a name must be valid UTF-8 without a backslash. Rename it. ${rewrite}`;
    case "invalid_object":
      return `Git's own check refuses an object in the commits up to ${id}. Run \`git reset --soft ${base.slice(0, 12)}\` and make the commits again with normal Git commands.`;
  }
}
