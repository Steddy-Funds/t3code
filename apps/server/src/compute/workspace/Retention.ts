import type { ComputeDigest, ComputeSnapshotManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { Store } from "../Core.ts";
import type { Blobs } from "./Blobs.ts";
import { attempt } from "./Failure.ts";
import { entryBlobs, readBase } from "./Manifest.ts";
import { runLogName } from "./RunLogs.ts";

/** How long what an ended run left is kept: its log, and the files it started from. */
const KEPT_MS = 14 * 24 * 60 * 60_000;
/** And how much of it in all. */
const KEPT_BYTES = 5 * 1024 ** 3;

/** What a restore of the snapshot reads, with the size of each. Null for what is gone. */
export async function snapshotContents(blobs: Blobs, snapshot: ComputeSnapshotManifest) {
  const contents = new Map<ComputeDigest, number | null>();
  const add = async (id: ComputeDigest) => void contents.set(id, await blobs.size(id));
  await add(snapshot.digest);
  for (const { treeDigest } of snapshot.bases) {
    await add(treeDigest);
    if (contents.get(treeDigest) === null) continue;
    const { pack } = readBase(await blobs.read(treeDigest));
    if (pack) await add(pack.digest);
  }
  for (const id of entryBlobs(snapshot)) await add(id);
  return contents;
}

/**
 * Drops from before `beforeMs` the snapshots nothing names and the content nothing needs. What ended
 * runs left goes when its time is up or its thread is deleted, and before that when there is too much
 * of it: files before logs, and of each what does not fit after that of later runs. A run record
 * always keeps its list of files and its instructions, and a skill bundle its files.
 */
export const removeUnused = Effect.fn("ComputeWorkspaces.removeUnused")(function* (
  store: Store,
  blobs: Blobs,
  logs: string,
  beforeMs: number,
) {
  yield* store.snapshots.removeUnused(beforeMs);
  const used = new Set<ComputeDigest>(yield* store.runs.instructions());
  for (const { value: bundle } of yield* store.skillBundles.all()) {
    used.add(bundle.digest);
    for (const { digest } of bundle.files) used.add(digest);
  }
  for (const { value: snapshot } of yield* store.snapshots.inUse(beforeMs))
    for (const id of (yield* attempt(() => snapshotContents(blobs, snapshot))).keys()) used.add(id);

  const { ended, sizeBytes: logBytes } = yield* removeLogs(store, logs, beforeMs - KEPT_MS);
  let room = KEPT_BYTES - logBytes;
  for (const digest of new Set(ended.flatMap(({ snapshots }) => snapshots))) {
    const snapshot = yield* store.snapshots.get(digest);
    if (!snapshot) continue;
    const contents = yield* attempt(() => snapshotContents(blobs, snapshot.value));
    const more = [...contents].filter(([id]) => !used.has(id));
    const sizeBytes = more.reduce((sum, [, size]) => sum + (size ?? 0), 0);
    if (sizeBytes > room) continue;
    room -= sizeBytes;
    for (const [id] of more) used.add(id);
  }
  yield* attempt(() => blobs.retain(used, beforeMs));
});

/** Returns the ended runs that still keep what they left, the last to end first. */
const removeLogs = Effect.fn("ComputeWorkspaces.removeLogs")(function* (
  store: Store,
  directory: string,
  endedAfterMs: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  // Read before the runs, so that it names no log of a run that starts meanwhile.
  const names = (yield* fileSystem.exists(directory))
    ? new Set(yield* fileSystem.readDirectory(directory))
    : new Set<string>();
  const runs = yield* store.runs.kept();
  const ended = runs.filter(({ endedAtMs }) => endedAtMs !== null && endedAtMs > endedAfterMs);
  const going = runs.filter(({ endedAtMs }) => endedAtMs === null);
  for (const { attemptId } of going) names.delete(runLogName(attemptId));
  let sizeBytes = 0;
  for (const { attemptId } of ended) {
    const name = runLogName(attemptId);
    if (!names.has(name)) continue;
    const { size } = yield* fileSystem.stat(`${directory}/${name}`);
    if (sizeBytes + Number(size) > KEPT_BYTES) continue;
    sizeBytes += Number(size);
    names.delete(name);
  }
  for (const name of names) yield* fileSystem.remove(`${directory}/${name}`, { force: true });
  return { ended, sizeBytes };
});
