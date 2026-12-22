import type { ComputeDigest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { Store } from "../Core.ts";
import type { Blobs } from "./Blobs.ts";
import { attempt } from "./Failure.ts";
import { entryBlobs, packsOf, readBase } from "./Manifest.ts";

/**
 * Drops from before `beforeMs` the snapshots nothing names and the content nothing needs. What an
 * ended run started from keeps its list of files, but not the files, so nobody can move from it.
 * Run records keep their instructions, and skill bundles their files.
 */
export const removeUnused = Effect.fn("ComputeWorkspaces.removeUnused")(function* (
  store: Store,
  blobs: Blobs,
  beforeMs: number,
) {
  yield* store.snapshots.removeUnused(beforeMs);
  const used = new Set<ComputeDigest>(yield* store.runs.instructions());
  for (const { value: bundle } of yield* store.skillBundles.all()) {
    used.add(bundle.digest);
    for (const { digest } of bundle.files) used.add(digest);
  }
  for (const { value: snapshot } of yield* store.snapshots.inUse(beforeMs)) {
    used.add(snapshot.digest);
    for (const digest of entryBlobs(snapshot)) used.add(digest);
    for (const { treeDigest } of snapshot.bases) {
      used.add(treeDigest);
      if ((yield* attempt(() => blobs.size(treeDigest))) === null) continue;
      const base = yield* attempt(async () => readBase(await blobs.read(treeDigest)));
      for (const { digest } of packsOf(base)) used.add(digest);
    }
  }
  yield* attempt(() => blobs.retain(used, beforeMs));
});
