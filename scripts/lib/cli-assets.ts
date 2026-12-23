// oxlint-disable effecttsgo/node-builtin-import -- Build configs read this before any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** SEA assets keyed by file name: the embedded CLI's modules, which bin.ts serves, and the sandbox worker. */
export function cliAssets(cliAssetDir: string): Record<string, string> {
  return Object.fromEntries(
    NodeFS.readdirSync(cliAssetDir)
      .filter((name) => name.endsWith(".mjs") || name === "compute-worker.tar")
      .map((name) => [name, NodePath.join(cliAssetDir, name)]),
  );
}
