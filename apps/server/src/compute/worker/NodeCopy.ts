// Node for the sandboxes on this host. The host keeps it unpacked: a local pipe carries it faster
// than a guest can decompress it, and no sandbox has to download it.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's digest needs the whole file in memory.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";
import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../../config.ts";
import { failure } from "../Core.ts";
import { NODE, nodeUrl, type NodeBuild } from "./Bootstrap.ts";

/** Resolves to the copy's path, after a download if there is none yet. */
export const makeNodeCopy = Effect.gen(function* () {
  const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const one = yield* Semaphore.make(1);
  const folder = path.join(providerStatusCacheDir, "compute-node");
  return Effect.fn("NodeCopy.get")(
    function* ([arch, sum]: NodeBuild) {
      const file = path.join(folder, `v${NODE}-${arch}.tar`);
      if (yield* fs.exists(file)) return file;
      // It holds nothing but an older version, or a download that was cut off.
      yield* fs.remove(folder, { recursive: true, force: true });
      yield* fs.makeDirectory(folder, { recursive: true });
      const hash = NodeCrypto.createHash("sha256");
      const response = yield* http
        .get(nodeUrl(arch))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      yield* response.stream.pipe(
        Stream.tap((chunk) => Effect.sync(() => hash.update(chunk))),
        NodeStream.pipeThroughSimple(() => NodeZlib.createGunzip()),
        Stream.run(fs.sink(`${file}.part`)),
      );
      if (hash.digest("hex") !== sum) return yield* failure("unavailable", "protocol");
      yield* fs.rename(`${file}.part`, file);
      return file;
    },
    one.withPermits(1),
    Effect.timeout("5 minutes"),
  );
});
export type NodeCopy = Effect.Success<typeof makeNodeCopy>;
