// Large files for a provider whose own file command is faster than the worker's connection. It runs
// on the machine that has the command, so the main of a linked server uses it without knowing.
// oxlint-disable effecttsgo/node-builtin-import -- It keeps chunks as the content store does.
import type {
  ComputeDigest,
  ComputeFailure,
  ComputeWorkerRequest,
  ComputeWorkerResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ComputeWorkerChannel } from "./ComputePorts.ts";
import { fingerprint, operationId } from "./Core.ts";
import { joinParts, partPath } from "./worker/Bootstrap.ts";
import { chunkBytes, readChunk, writeChunk } from "./workspace/Blobs.ts";
import { attempt } from "./workspace/Failure.ts";
import { CopyMoved } from "./WorkspaceAccess.ts";

/** Smaller ones are there sooner over the connection, which is already open. */
const largeBytes = 8 * 1024 ** 2;
/** Boat's command gives up after 30 seconds, whatever the size, also where several share a line. */
const partBytes = 32 * chunkBytes;
/** Of all uploads of this server together. */
const atOnce = 4;
const range = (count: number) => Array.from({ length: count }, (_, index) => index);

interface Line {
  readonly put: (from: string, to: string) => Effect.Effect<void, ComputeFailure>;
  readonly request: ComputeWorkerChannel["request"];
  /** Runs a root script in the sandbox and fails if that does. */
  readonly run: (script: string) => Effect.Effect<void, ComputeFailure>;
}

export const makeUpload = Effect.gen(function* () {
  const slots = yield* Semaphore.make(atOnce);
  const lonely = yield* Semaphore.make(1);
  /** Takes the slots one after the other: all at once are never free while others upload. */
  const alone = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    range(atOnce)
      .reduce((held) => slots.withPermit(held), effect)
      .pipe(lonely.withPermit);

  /**
   * Keeps the chunks of a blob in `folder` until the final one comes. The worker gets that one
   * after the others arrived, and checks the digest. What the command can't bring goes over the
   * connection, and if the digest is wrong, all of it.
   */
  return (folder: string, { put, request, run }: Line) => {
    /** The parts in the sandbox. They stay for the next caller if this one is stopped. */
    const there = new Map<ComputeDigest, Set<number>>();
    return Effect.fn("ComputeUpload.request")(function* (message: ComputeWorkerRequest) {
      const { command, context } = message;
      if (command.kind !== "stageBlob" || (command.final && command.offset === 0))
        return yield* request(message);
      const { digest, offset, base64, final } = command;
      const { workspaceId } = context;
      const kept = NodePath.join(folder, fingerprint([workspaceId, digest]));
      const part = (index: number) => NodePath.join(kept, String(index));
      if (!final) {
        yield* attempt(async () => {
          await NodeFSP.mkdir(kept, { recursive: true, mode: 0o700 });
          const at = offset % partBytes;
          await writeChunk(part((offset - at) / partBytes), at, Buffer.from(base64, "base64"));
        });
        return { kind: "ack" } satisfies ComputeWorkerResult;
      }
      const moved = yield* CopyMoved;
      const parts = range(Math.ceil(offset / partBytes));
      const arrived = there.get(digest) ?? new Set<number>();
      const missing = () => parts.filter((index) => !arrived.has(index));
      const byCommand = Effect.gen(function* () {
        there.set(digest, arrived);
        const send = (index: number) =>
          put(part(index), partPath(digest, index)).pipe(
            Effect.andThen(Effect.sync(() => arrived.add(index))),
            Effect.andThen(moved),
          );
        let failed = 0;
        yield* Effect.forEach(
          missing(),
          (index) =>
            Effect.suspend(() => (failed < atOnce ? send(index) : Effect.void)).pipe(
              slots.withPermit,
              Effect.catch(() => Effect.sync(() => void failed++)),
            ),
          { concurrency: atOnce, discard: true },
        );
        yield* Effect.forEach(missing(), (index) => alone(send(index)), { discard: true });
      }).pipe(
        Effect.catch(({ code, reason }) =>
          Effect.logWarning("Part of a large file goes over the slower connection", {
            code,
            reason,
            parts: parts.length,
            missing: missing().length,
          }),
        ),
      );
      const byConnection = (indexes: ReadonlyArray<number>) =>
        Effect.forEach(
          indexes.flatMap((index) =>
            range(partBytes / chunkBytes).map((at) => ({ index, at: at * chunkBytes })),
          ),
          Effect.fnUntraced(function* ({ index, at }) {
            const start = index * partBytes + at;
            if (start >= offset) return;
            // Another caller with the same blob was done first. The final chunk tells.
            const chunk = yield* Effect.option(
              attempt(() => readChunk(part(index), Infinity, at)),
            );
            if (Option.isNone(chunk)) return;
            yield* request({
              ...message,
              operationId: operationId(),
              command: {
                ...command,
                offset: start,
                base64: chunk.value.bytes.toString("base64"),
                final: false,
              },
            });
            yield* moved;
          }),
          { concurrency: 8, discard: true },
        );
      return yield* Effect.gen(function* () {
        if (offset >= largeBytes) yield* byCommand;
        yield* byConnection(missing());
        if (!arrived.size) return yield* request(message);
        return yield* run(joinParts(workspaceId, digest, [...arrived], partBytes)).pipe(
          // The script removes them, whatever becomes of it.
          Effect.ensuring(Effect.sync(() => there.delete(digest))),
          Effect.andThen(request(message)),
          Effect.catch(({ code, reason }) =>
            Effect.logWarning("A large file did not arrive whole and is sent again", {
              code,
              reason,
            }).pipe(
              Effect.andThen(byConnection(parts)),
              Effect.andThen(request({ ...message, operationId: operationId() })),
            ),
          ),
        );
      }).pipe(
        Effect.ensuring(
          attempt(() => NodeFSP.rm(kept, { recursive: true, force: true })).pipe(Effect.ignore),
        ),
      );
    });
  };
});
