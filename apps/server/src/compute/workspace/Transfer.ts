import type { ComputeDigest } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { chunkBytes, readChunk, type Blobs } from "./Blobs.ts";
import { attempt } from "./Failure.ts";

const concurrency = 4;

/** Sends the file at `path` to the worker's store, unless that has it. */
export const send = Effect.fn("ComputeTransfer.send")(function* (
  access: ComputeWorkspaceAccess,
  digest: ComputeDigest,
  path: string,
  size: number,
) {
  // Reading at the very end succeeds only when the worker already has the whole blob.
  const present = yield* access.request({ kind: "fetchBlob", digest, offset: size }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.code === "not_found",
      () => Effect.succeed(false),
    ),
  );
  if (present) return;
  const stage = Effect.fnUntraced(function* (offset: number) {
    const { bytes, final } = yield* attempt(() => readChunk(path, size, offset));
    const base64 = bytes.toString("base64");
    yield* access.request({ kind: "stageBlob", digest, offset, base64, final });
  });
  const last = Math.max(0, Math.ceil(size / chunkBytes) - 1);
  // One at a time, a distant sandbox gets about 1 MB a second whatever its bandwidth.
  yield* Effect.forEach(
    Array.from({ length: last }, (_, index) => index * chunkBytes),
    stage,
    {
      concurrency: 8,
      discard: true,
    },
  );
  yield* stage(last * chunkBytes);
});

/** Moves content between main's store and a worker's. Both sides verify every digest. */
export const makeTransfer = Effect.fn("ComputeTransfer.make")(function* (blobs: Blobs) {
  // Two captures can need the same content, and a partial download has one writer.
  const lock = yield* KeyedLock.make<ComputeDigest>();

  const download = Effect.fn("ComputeTransfer.download")(function* (
    access: ComputeWorkspaceAccess,
    ids: Iterable<ComputeDigest>,
  ) {
    yield* Effect.forEach(
      new Set(ids),
      (digest) =>
        lock.withLock(
          digest,
          Effect.gen(function* () {
            if (yield* attempt(() => blobs.renew(digest))) return;
            for (let offset = 0; ;) {
              const chunk = yield* access.request({ kind: "fetchBlob", digest, offset });
              if (chunk.kind !== "blob" || chunk.digest !== digest || chunk.offset !== offset)
                return yield* failure("snapshot_mismatch", "protocol");
              const bytes = Buffer.from(chunk.base64, "base64");
              if (!bytes.length && !chunk.final)
                return yield* failure("snapshot_mismatch", "protocol");
              yield* attempt(() => blobs.stage(digest, offset, bytes, chunk.final));
              offset += bytes.length;
              if (chunk.final) return;
            }
          }),
        ),
      { concurrency, discard: true },
    );
  });

  const upload = Effect.fn("ComputeTransfer.upload")(function* (
    access: ComputeWorkspaceAccess,
    ids: Iterable<ComputeDigest>,
  ) {
    yield* Effect.forEach(
      new Set(ids),
      Effect.fnUntraced(function* (digest) {
        yield* attempt(() => blobs.verify(digest));
        const size = yield* attempt(() => blobs.size(digest));
        yield* send(access, digest, blobs.path(digest), size ?? 0);
      }),
      { concurrency, discard: true },
    );
  });
  return { download, upload };
});
