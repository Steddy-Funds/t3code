// oxlint-disable effecttsgo/node-builtin-import -- The standalone guest and the controller share the rules for the kept folder.
import type {
  ComputeKept,
  ComputeLeftOut,
  ComputeSnapshotEntry,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { failure, fingerprint, keepFolder } from "../Core.ts";
import { isMissing, type Blobs } from "./Blobs.ts";
import { isFailure } from "./Failure.ts";
import type { JobUser } from "./Git.ts";
import { safeLink, sandboxPolicy, validPath } from "./Policy.ts";
import { readRoot, saveChanges, type LeafCache, type RootState } from "./Tree.ts";

/** From the project's folder. */
const KEEP = "../keep";
/** A sandbox can send as little as 1 Mbit a second on each connection. */
const KEPT = { fileBytes: 25 * 1024 ** 2, bytes: 100 * 1024 ** 2, files: 2_000 };

/**
 * How long a save waits for these files after everything else is here. Until it is written, a sandbox
 * that falls silent or a restart loses the project's files with it, so the first save waits only for
 * what comes at once. Whoever needs the rest saves again, with more patience.
 */
export const KeptPatience = Context.Reference<Duration.Input>("t3/compute/KeptPatience", {
  defaultValue: () => SHORT,
});
const SHORT = "5 seconds";
export const PATIENT = "4 minutes";
/** Takes only what is here already. */
export const NO_PATIENCE = 0;
export const isPatient = (patience: Duration.Input) =>
  patience !== SHORT && patience !== NO_PATIENCE;

/** Ends once somebody else waits for the workspace. Then a save waits for these files no longer. */
export const KeptCut = Context.Reference<Effect.Effect<void>>("t3/compute/KeptCut", {
  defaultValue: () => Effect.never,
});

type LeftFile = ComputeLeftOut["files"][number];

const sizeOf = ({ value }: Pick<ComputeSnapshotEntry, "value">) =>
  value.kind === "file" ? value.sizeBytes : 0;

const isThere = (path: string) =>
  NodeFSP.lstat(path).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });

export const bySize = (a: ComputeSnapshotEntry, b: ComputeSnapshotEntry) => sizeOf(a) - sizeOf(b);

/**
 * In which order a save takes files until it is full: what lies closest to the top first, so that no
 * dependencies somewhere below push out the thread's own notes, and small files before large ones.
 */
const byPlace = (a: { path: string; size: number }, b: { path: string; size: number }) =>
  a.path.split("/").length - b.path.split("/").length || a.size - b.size;

function fits(sizes: ReadonlyMap<string, number>) {
  const taken = new Set<string>();
  let bytes = 0;
  for (const { path, size } of [...sizes].map(([path, size]) => ({ path, size })).sort(byPlace)) {
    if (size > KEPT.fileBytes || bytes + size > KEPT.bytes || taken.size >= KEPT.files) continue;
    taken.add(path);
    bytes += size;
  }
  return taken;
}

function take({ changes, leftOut, withheld }: RootState, repository: boolean) {
  const left: LeftFile[] = [
    ...leftOut.map((file) => ({ root: 0, ...file })),
    ...withheld.map((path) => ({ root: 0, path, reason: "name" as const })),
    ...(repository ? [{ root: 0, path: ".git", reason: "repository" as const }] : []),
  ];
  const taken: Array<RootState["changes"][number]> = [];
  let bytes = 0;
  // Links count as files too, and a file can have grown since it was chosen.
  const inOrder = changes.map((change) => ({ change, path: change.path, size: sizeOf(change) }));
  for (const { change, path, size: sizeBytes } of inOrder.sort(byPlace)) {
    const { exception, value } = change;
    const hasRoom =
      sizeBytes <= KEPT.fileBytes && bytes + sizeBytes <= KEPT.bytes && taken.length < KEPT.files;
    if (exception || !hasRoom)
      left.push({
        root: 0,
        path,
        reason: exception ?? "size",
        ...(value.kind === "file" && { sizeBytes }),
      });
    else {
      taken.push(change);
      bytes += sizeBytes;
    }
  }
  return { taken, left };
}

async function look(folder: string, user: JobUser | undefined, cache: LeafCache) {
  const found = await isThere(folder);
  if (!found) return null;
  const state = await readRoot(folder, user, cache, { large: () => true, fits }, true);
  const repository = (await isThere(NodePath.join(folder, ".git"))) !== null;
  return {
    state,
    ...take(state, repository),
    // A file that is left out may go on growing.
    seen: fingerprint([{ ...state, leftOut: [] }, repository]),
  };
}

export interface KeptSave {
  readonly kept?: ComputeKept;
  /** Null where there is no such folder. */
  readonly seen: string | null;
}

/**
 * Copies the files of the `keep` folder beside the project into `blobs`. Whatever is wrong with
 * them, or while something goes on changing them, the project is still saved.
 */
export async function saveKept(
  context: { readonly roots: readonly string[]; readonly threadId: ThreadId },
  user: JobUser | undefined,
  cache: LeafCache,
  blobs: Blobs,
  tries = 3,
): Promise<KeptSave> {
  const {
    roots: [root],
    threadId,
  } = context;
  const folder = root === undefined ? null : keepFolder(root);
  if (folder === null) return { seen: null };
  try {
    const before = await look(folder, user, cache);
    if (!before) return { seen: null };
    const { state, taken, left, seen } = before;
    await saveChanges(folder, user, { ...state, changes: taken }, blobs);
    if ((await look(folder, user, cache))?.seen !== seen) throw failure("busy", "workspace");
    if (!taken.length && !left.length) return { seen };
    const entries = taken
      .map(({ path, layer, value }) => ({
        root: 0,
        path,
        layer,
        value,
        approval: "policy" as const,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    const files = left.toSorted((a, b) => (a.path < b.path ? -1 : 1)).slice(0, 100);
    return {
      seen,
      kept: { threadId, entries, ...(left.length && { leftOut: { count: left.length, files } }) },
    };
  } catch (error) {
    const changes = isFailure(error) && error.code === "busy";
    if (changes && tries > 1) {
      cache.clear();
      return saveKept(context, user, cache, blobs, tries - 1);
    }
    const older = changes ? ("late" as const) : ("unread" as const);
    return { seen: older, kept: { threadId, entries: [], older } };
  }
}

/** Refuses unless a save that saw `seen` has everything that is in the folder now. */
export async function checkKeptSaved(
  root: string | undefined,
  user: JobUser | undefined,
  seen: string | null,
) {
  const folder = root === undefined ? null : keepFolder(root);
  const now = folder === null ? null : await look(folder, user, new Map());
  if ((now?.seen ?? null) !== seen) throw failure("snapshot_mismatch", "workspace");
  if (now?.left.length) throw failure("unsupported_surface", "workspace");
}

/**
 * Writes the files as plain ones that only this user reads. Links stay out, and no file can run by
 * itself. One that this disk can't have, such as a name that differs only in its case, is left out.
 */
export async function writeKept(folder: string, { entries }: ComputeKept, blobs: Blobs) {
  const next = `${folder}.next`;
  await NodeFSP.rm(next, { recursive: true, force: true });
  await NodeFSP.mkdir(next, { recursive: true, mode: 0o700 });
  let left = 0;
  for (const { path, value } of entries) {
    if (value.kind !== "file") continue;
    const file = NodePath.join(next, path);
    try {
      await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(file, blobs.stream(value.digest), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error)) throw error;
      left++;
    }
  }
  await NodeFSP.rm(folder, { recursive: true, force: true });
  await NodeFSP.rename(next, folder);
  return left;
}

export const keptBlobs = ({ kept }: { readonly kept?: ComputeKept | undefined }) =>
  new Set(kept?.entries.flatMap(({ value }) => (value.kind === "file" ? [value.digest] : [])));

/** A worker writes the list, so it is checked again wherever it is read. */
export function checkKept({ entries, leftOut }: ComputeKept) {
  const seen = new Set<string>();
  let bytes = 0;
  for (const entry of entries) {
    const { root, path, layer, value, approval } = entry;
    bytes += sizeOf(entry);
    if (
      root !== 0 ||
      layer !== "worktree" ||
      approval !== "policy" ||
      seen.has(path) ||
      !validPath(path) ||
      sandboxPolicy(path) !== "policy" ||
      value.kind === "deleted" ||
      sizeOf(entry) > KEPT.fileBytes ||
      (value.kind === "symlink" && !safeLink(path, value.destination, true))
    )
      throw failure("snapshot_mismatch", "policy");
    seen.add(path);
  }
  if (
    bytes > KEPT.bytes ||
    entries.length > KEPT.files ||
    (leftOut && (leftOut.count < leftOut.files.length || !leftOut.files.every(isLeftFile)))
  )
    throw failure("snapshot_mismatch", "policy");
}
const isLeftFile = ({ root, path }: LeftFile) => root === 0 && validPath(path);

/** Everything a save left out, with the `keep` folder's files as they lie beside the project. */
export function allLeftOut({
  leftOut,
  kept,
}: {
  readonly leftOut?: ComputeLeftOut | undefined;
  readonly kept?: ComputeKept | undefined;
}): ComputeLeftOut | undefined {
  // The files on their way are named, unless the folder changed all the time and nobody knows them.
  const named = kept?.leftOut?.files.some(isKeptLate) === true;
  const older: LeftFile[] =
    kept?.older && !named ? [{ root: 0, path: KEEP, reason: "link", kept: kept.older }] : [];
  const count = (leftOut?.count ?? 0) + older.length + (kept?.leftOut?.count ?? 0);
  if (!count) return undefined;
  const files = (kept?.leftOut?.files ?? []).map((file): LeftFile => ({
    ...file,
    path: `${KEEP}/${file.path}`,
    reason: "link",
    kept: file.kept ?? file.reason,
  }));
  // First, since who waits for the rest looks for it here.
  const late = [...older, ...files.filter(isKeptLate)];
  const others = files.filter((file) => !isKeptLate(file));
  return { count, files: [...late, ...(leftOut?.files ?? []), ...others].slice(0, 100) };
}
const isKeptLate = ({ kept }: LeftFile) => kept === "late";
/**
 * The files that are here, and for one that isn't yet, what was saved of it before. With all of them
 * here, the folder is complete, however short the wait was.
 */
export async function keptSoFar(
  kept: ComputeKept,
  before: readonly ComputeSnapshotEntry[],
  blobs: Blobs,
): Promise<ComputeKept> {
  const earlier = new Map(before.map((entry) => [entry.path, entry]));
  const isHere = async ({ value }: ComputeSnapshotEntry) =>
    value.kind !== "file" ||
    ((await blobs.renew(value.digest)) && (await blobs.size(value.digest)) === value.sizeBytes);
  const entries: ComputeSnapshotEntry[] = [];
  const late: LeftFile[] = [];
  let bytes = 0;
  // What was saved before keeps its place, whatever new files arrived.
  const known = kept.entries.filter(({ path }) => earlier.has(path));
  const added = kept.entries.filter(({ path }) => !earlier.has(path));
  for (const entry of [...known, ...added]) {
    const old = earlier.get(entry.path);
    const found = (await isHere(entry)) ? entry : old && (await isHere(old)) ? old : undefined;
    if (found !== entry)
      late.push({
        root: 0,
        path: entry.path,
        reason: "link",
        kept: "late",
        sizeBytes: sizeOf(entry),
      });
    if (!found || bytes + sizeOf(found) > KEPT.bytes) continue;
    entries.push(found);
    bytes += sizeOf(found);
  }
  if (!late.length) return kept;
  const { leftOut } = kept;
  return {
    ...kept,
    leftOut: {
      count: late.length + (leftOut?.count ?? 0),
      files: [...late, ...(leftOut?.files ?? [])].slice(0, 100),
    },
    entries: entries.sort((a, b) => (a.path < b.path ? -1 : 1)),
    older: "late",
  };
}
/** Whether another save can bring the rest of it. */
export const isLate = (left: ComputeLeftOut | undefined) => left?.files.some(isKeptLate) === true;
