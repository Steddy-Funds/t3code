import type { ComputeDigest, ComputeFailure } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";

import type { ComputeWorkspaceAccess } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { chunkBytes, joinedLimit, readChunk, sizeLimit, type Blobs } from "./Blobs.ts";
import { attempt } from "./Failure.ts";

const concurrency = 4;
/** Pieces of one blob. One at a time, a distant sandbox gets about 1 MB a second on any line. */
const pieces = { concurrency: 8, discard: true } as const;
/** The offsets of all pieces but the last one, which has to come at the end. */
const before = (last: number, from = 0) =>
  Array.from({ length: Math.max(0, last - from) }, (_, index) => (from + index) * chunkBytes);
/** Joining takes some round trips too. */
const fewest = 4;
/** Whether an older linked server on the way doesn't know the command. A cut line says nothing about that. */
const isRefused = ({ code, reason }: ComputeFailure) =>
  code !== "unavailable" || reason === "protocol";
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

  const fetchBlob = Effect.fnUntraced(function* (
    access: ComputeWorkspaceAccess,
    digest: ComputeDigest,
  ) {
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
  });
  const fetchOnce = (access: ComputeWorkspaceAccess, digest: ComputeDigest) =>
    lock.withLock(digest, fetchBlob(access, digest));

  const missing = (ids: Iterable<ComputeDigest>) =>
    attempt(async () => {
      const found: ComputeDigest[] = [];
      for (const digest of new Set(ids)) if (!(await blobs.renew(digest))) found.push(digest);
      return found;
    });

  /** Fetches the small ones as joined blobs, and answers with those that are left. */
  const fetchJoined = Effect.fnUntraced(function* (
    access: ComputeWorkspaceAccess,
    ids: ReadonlyArray<ComputeDigest>,
  ) {
    let left = ids;
    while (left.length >= fewest) {
      const joined = yield* access
        .request({ kind: "joinBlobs", digests: left })
        .pipe(Effect.catchIf(isRefused, () => Effect.succeed(null)));
      if (joined?.kind !== "joined") break;
      const { digest } = joined;
      const sizes = joined.sizes.filter((size) => size !== null);
      if (!sizes.length) break;
      yield* fetchOnce(access, digest);
      yield* attempt(() => blobs.split(digest, sizes, "synced"));
      const next = yield* missing(left);
      if (next.length === left.length) break;
      left = next;
    }
    return left;
  });

  const download = Effect.fn("ComputeTransfer.download")(function* (
    access: ComputeWorkspaceAccess,
    ids: Iterable<ComputeDigest>,
  ) {
    const all = yield* missing(ids);
    const groups = Array.from({ length: Math.ceil(all.length / joinedLimit.count) }, (_, index) =>
      all.slice(index * joinedLimit.count, (index + 1) * joinedLimit.count),
    );
    const left = yield* Effect.forEach(groups, (group) => fetchJoined(access, group), {
      concurrency,
    });
    yield* Effect.forEach(left.flat(), (digest) => fetchOnce(access, digest), {
      concurrency,
      discard: true,
    });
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

  /** As `upload`, but joins small ones, since each alone takes two round trips. */
  const uploadMany = Effect.fn("ComputeTransfer.uploadMany")(function* (
    access: ComputeWorkspaceAccess,
    ids: Iterable<ComputeDigest>,
    project?: ComputeDigest,
  ) {
    const { groups, large } = yield* attempt(async () => {
      const large: ComputeDigest[] = [];
      const groups: ComputeDigest[][] = [];
      let room = 0;
      for (const digest of new Set(ids)) {
        const size = (await blobs.size(digest)) ?? 0;
        if (size > chunkBytes) {
          large.push(digest);
          continue;
        }
        let group = groups.at(-1);
        if (!group || size > room || group.length === joinedLimit.count) {
          groups.push((group = []));
          room = joinedLimit.bytes;
        }
        group.push(digest);
        room -= size;
      }
      return { groups, large };
    });
    const left = yield* Effect.forEach(
      groups,
      Effect.fnUntraced(function* (group) {
        if (group.length < fewest) return group;
        const { joined, sizes } = yield* attempt(async () => {
          const all: Buffer[] = [];
          for (const digest of group) all.push(await blobs.read(digest));
          return { joined: await blobs.put(Buffer.concat(all)), sizes: all.map((b) => b.length) };
        });
        const split = access.request({ kind: "splitBlob", digest: joined, sizes });
        return yield* split.pipe(
          // It may be there from a try that the line cut short.
          Effect.catchIf(
            (error) => error.code === "snapshot_mismatch",
            () => upload(access, [joined], project).pipe(Effect.andThen(split)),
          ),
          Effect.as([]),
          Effect.catchIf(isRefused, () => Effect.succeed(group)),
        );
      }),
      { concurrency },
    );
    yield* upload(access, [...left.flat(), ...large], project);
  });
  return { download, upload, uploadMany };
});
