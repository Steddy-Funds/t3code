import type { ComputeDigest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { Store } from "../Core.ts";
import type { Blobs } from "./Blobs.ts";
import { attempt } from "./Failure.ts";
import { entryBlobs, readBase } from "./Manifest.ts";

/**
 * Drops snapshots from before `beforeMs` that no binding or unfinished run names, then all content
 * nothing names. Run records keep their instructions, and skill bundles their files.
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
  for (const { value: snapshot } of yield* store.snapshots.all()) {
    used.add(snapshot.digest);
    for (const digest of entryBlobs(snapshot)) used.add(digest);
    for (const { treeDigest } of snapshot.bases) {
      used.add(treeDigest);
      if ((yield* attempt(() => blobs.size(treeDigest))) === null) continue;
      const { pack } = yield* attempt(async () => readBase(await blobs.read(treeDigest)));
      if (pack) used.add(pack.digest);
    }
  }
  yield* attempt(() => blobs.retain(used, beforeMs));
});
