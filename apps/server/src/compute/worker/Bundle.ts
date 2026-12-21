import * as NodeModule from "node:module";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export interface WorkerBundle {
  /** Arguments for `tar` that write the worker and its terminal addon to stdout. */
  readonly archive: ReadonlyArray<string>;
}

const requireHere = NodeModule.createRequire(import.meta.url);

/** The worker this build ships, or null: a source checkout or single executable can't create. */
export const workerBundle = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const script = yield* path.fromFileUrl(
    new URL(
      import.meta.url.endsWith(".ts") ? "../../../dist/compute-worker.mjs" : "./compute-worker.mjs",
      import.meta.url,
    ),
  );
  if (!(yield* fs.exists(script))) return null;
  const pty = path.dirname(requireHere.resolve("node-pty/package.json"));
  const parts = ["package.json", "lib"];
  for (const target of ["linux-x64", "linux-arm64"]) {
    const prebuild = path.join("prebuilds", target);
    if (yield* fs.exists(path.join(pty, prebuild))) parts.push(prebuild);
  }
  return {
    archive: [
      "-cf",
      "-",
      "-C",
      path.dirname(script),
      path.basename(script),
      "-C",
      path.dirname(pty),
      ...parts.map((part) => path.join(path.basename(pty), part)),
    ],
  } satisfies WorkerBundle;
}).pipe(
  // Resolving a missing package throws.
  Effect.catchCause((cause) =>
    Effect.logError("The sandbox worker can't be packed, so T3 won't create sandboxes", cause).pipe(
      Effect.as(null),
    ),
  ),
);
