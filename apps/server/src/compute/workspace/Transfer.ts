import type { ComputeDigest } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { chunkBytes, readChunk, sizeLimit, type Blobs } from "./Blobs.ts";
import { attempt } from "./Failure.ts";

const concurrency = 4;
/** Pieces of one blob. One at a time, a distant sandbox gets about 1 MB a second on any line. */
const pieces = { concurrency: 8, discard: true } as const;
/** The offsets of all pieces but the last one, which has to come at the end. */
const before = (last: number, from = 0) =>
  Array.from({ length: Math.max(0, last - from) }, (_, index) => (from + index) * chunkBytes);
/** What `uploadMany` joins at most: both sides hold it in memory. */
const joinedLimit = { count: 10_000, bytes: 32 * 1024 ** 2 };
const lastOf = (size: number) => Math.max(0, Math.ceil(size / chunkBytes) - 1);

/** Sends the file at `path` to the worker's store, unless that has it. */
export const send = Effect.fn("ComputeTransfer.send")(function* (
  access: Pick<ComputeWorkspaceAccess, "request">,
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
  const last = lastOf(size);
  yield* Effect.forEach(before(last), stage, pieces);
  yield* stage(last * chunkBytes);
});

/**
 * Whether the worker has the blob now, also from another thread of the project. An older linked
 * server on the way refuses the question, and then the blob is sent.
 */
export const reuse = (
  access: Pick<ComputeWorkspaceAccess, "request">,
  digest: ComputeDigest,
  project: ComputeDigest,
) =>
  access.request({ kind: "reuseBlob", digest, project }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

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
            const fetch = Effect.fnUntraced(function* (offset: number) {
              const chunk = yield* access.request({ kind: "fetchBlob", digest, offset });
              if (chunk.kind !== "blob" || chunk.digest !== digest || chunk.offset !== offset)
                return yield* failure("snapshot_mismatch", "protocol");
              const { base64, final, total } = chunk;
              const bytes = Buffer.from(base64, "base64");
              if (!bytes.length && !final) return yield* failure("snapshot_mismatch", "protocol");
              yield* attempt(() => blobs.stage(digest, offset, bytes, final));
              return { final, total, end: offset + bytes.length };
            });
            let { final, end, total } = yield* fetch(0);
            if (total !== undefined && total <= sizeLimit && end === chunkBytes) {
              const last = lastOf(total);
              yield* Effect.forEach(before(last, 1), fetch, pieces);
              end = last * chunkBytes;
            }
            while (!final) ({ final, end } = yield* fetch(end));
          }),
        ),
      { concurrency, discard: true },
    );
  });

  const upload = Effect.fn("ComputeTransfer.upload")(function* (
    access: ComputeWorkspaceAccess,
    ids: Iterable<ComputeDigest>,
    project?: ComputeDigest,
  ) {
    yield* Effect.forEach(
      new Set(ids),
      Effect.fnUntraced(function* (digest) {
        yield* attempt(() => blobs.verify(digest));
        const size = (yield* attempt(() => blobs.size(digest))) ?? 0;
        if (project && size > chunkBytes && (yield* reuse(access, digest, project))) return;
        yield* send(access, digest, blobs.path(digest), size);
      }),
      { concurrency, discard: true },
    );
  });

  /** As `upload`, but sends the small ones as one blob, since each alone takes two round trips. */
  const uploadMany = Effect.fn("ComputeTransfer.uploadMany")(function* (
    access: ComputeWorkspaceAccess,
    ids: Iterable<ComputeDigest>,
  ) {
    const all = new Set(ids);
    const small = new Map<ComputeDigest, Buffer>();
    let total = 0;
    for (const digest of all) {
      const size = (yield* attempt(() => blobs.size(digest))) ?? 0;
      if (size > chunkBytes || total + size > joinedLimit.bytes) continue;
      if (small.size === joinedLimit.count) break;
      small.set(digest, yield* attempt(() => blobs.read(digest)));
      total += size;
    }
    const pieces = [...small.values()];
    const joined = yield* attempt(() => blobs.put(Buffer.concat(pieces)));
    const split = access.request({
      kind: "splitBlob",
      digest: joined,
      sizes: pieces.map((piece) => piece.length),
    });
    const sent = yield* split.pipe(
      Effect.catchIf(
        (error) => error.code === "snapshot_mismatch",
        () => send(access, joined, blobs.path(joined), total).pipe(Effect.andThen(split)),
      ),
      Effect.as(true),
      // An older linked server on the way refuses the command.
      Effect.orElseSucceed(() => false),
    );
    yield* upload(access, sent ? [...all].filter((digest) => !small.has(digest)) : all);
  });
  return { download, upload, uploadMany };
});
