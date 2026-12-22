import * as NodeSea from "node:sea";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** A tar of the worker and its terminal addon for every sandbox architecture. */
export type WorkerBundle = Uint8Array;

const NAME = "compute-worker.tar";

/** The worker this build ships, or null: a source checkout that was never built can't create. */
export const workerBundle = Effect.gen(function* () {
  if (NodeSea.isSea()) return new Uint8Array(NodeSea.getRawAsset(NAME));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = new URL(
    import.meta.url.endsWith(".ts") ? `../../../dist/${NAME}` : `./${NAME}`,
    import.meta.url,
  );
  const file = yield* path.fromFileUrl(url);
  return (yield* fs.exists(file)) ? yield* fs.readFile(file) : null;
}).pipe(
  // Reading a missing asset throws.
  Effect.catchCause((cause) =>
    Effect.logError("The sandbox worker can't be read, so T3 won't create sandboxes", cause).pipe(
      Effect.as(null),
    ),
  ),
);
