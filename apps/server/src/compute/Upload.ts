// Large files for a provider whose own file command is faster than the worker's connection. It runs
// on the machine that has the command, so the main of a linked server uses it without knowing.
// oxlint-disable effecttsgo/node-builtin-import -- It keeps chunks as the content store does.
import type {
  ComputeDigest,
  ComputeFailure,
  ComputeWorkerRequest,
  ComputeWorkerResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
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

/** Smaller ones are there sooner over the connection, which is open but can take seconds for each chunk. */
const largeBytes = 3 * chunkBytes;
/**
 * Small, so that a pack of a few MB also takes all of the calls at once. Single ones hang on a fast
 * line, and end only after 30 seconds.
 */
const partBytes = 8 * chunkBytes;
/** Of all uploads of this server together. */
const atOnce = 8;
const tries = 3;
/** One that takes this long, and three times as long as others did, gets another beside it. */
const lateMs = 8_000;
const range = (count: number) => Array.from({ length: count }, (_, index) => index);

interface Line {
  readonly put: (from: string, to: string) => Effect.Effect<void, ComputeFailure>;
  readonly request: ComputeWorkerChannel["request"];
  /** Runs a root script in the sandbox and fails if that does. */
  readonly run: (script: string) => Effect.Effect<void, ComputeFailure>;
}

export const makeUpload = Effect.gen(function* () {
  const slots = yield* Semaphore.make(atOnce);
  /**
   * Keeps the chunks of a blob in `folder` until the final one comes. The worker gets that one, or
   * an empty one in its place, after the others arrived, and checks the digest. What the command
   * can't bring goes over the connection, and if the digest is wrong, all of it.
   */
  return (folder: string, { put, request, run }: Line) => {
    /** Which try brought each part. They stay for the next caller if this one is stopped. */
    const there = new Map<ComputeDigest, Map<number, number>>();
    return Effect.fn("ComputeUpload.request")(function* (message: ComputeWorkerRequest) {
      const { command, context } = message;
      if (command.kind !== "stageBlob" || (command.final && command.offset === 0))
        return yield* request(message);
      const { digest, offset, base64, final } = command;
      const { workspaceId } = context;
      const kept = NodePath.join(folder, fingerprint([workspaceId, digest]));
      const part = (index: number) => NodePath.join(kept, String(index));
      const bytes = Buffer.from(base64, "base64");
      yield* attempt(async () => {
        await NodeFSP.mkdir(kept, { recursive: true, mode: 0o700 });
        const at = offset % partBytes;
        await writeChunk(part((offset - at) / partBytes), at, bytes);
      });
      if (!final) return { kind: "ack" } satisfies ComputeWorkerResult;
      const moved = yield* CopyMoved;
      const end = offset + bytes.length;
      const parts = range(Math.ceil(end / partBytes));
      const arrived = there.get(digest) ?? new Map<number, number>();
      const missing = () => parts.filter((index) => !arrived.has(index));
      const byCommand = Effect.gen(function* () {
        there.set(digest, arrived);
        const took: number[] = [];
        const isLate = (ms: number) => {
          const usual = took.toSorted((a, b) => a - b)[Math.floor(took.length / 2)];
          return usual !== undefined && ms >= Math.max(lateMs, 3 * usual);
        };
        const bring: (index: number, nth: number) => Effect.Effect<void, ComputeFailure> =
          Effect.fnUntraced(function* (index, nth) {
            const startedAt = yield* Clock.currentTimeMillis;
            const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - startedAt);
            const failed = yield* Deferred.make<void>();
            const late = elapsed.pipe(Effect.delay("1 second"), Effect.repeat({ until: isLate }));
            const one = put(part(index), partPath(digest, index, nth)).pipe(
              Effect.andThen(elapsed),
              Effect.map((ms) => {
                took.push(ms);
                arrived.set(index, nth);
              }),
              Effect.tapError(() => Deferred.succeed(failed, undefined)),
            );
            if (nth === tries) return yield* one;
            const next = Effect.raceFirst(Deferred.await(failed), late).pipe(
              Effect.andThen(bring(index, nth + 1)),
            );
            yield* Effect.race(one, next);
          });
        let lost = 0;
        yield* Effect.forEach(
          missing(),
          (index) =>
            Effect.suspend(() =>
              lost < atOnce ? Effect.andThen(bring(index, 1), moved) : Effect.void,
            ).pipe(
              slots.withPermit,
              Effect.catch(({ code, reason }) => {
                lost++;
                return Effect.logWarning("Part of a large file goes over the slower connection", {
                  part: index + 1,
                  parts: parts.length,
                  code,
                  reason,
                });
              }),
            ),
          { concurrency: atOnce, discard: true },
        );
      });
      const byConnection = (indexes: ReadonlyArray<number>) =>
        Effect.forEach(
          indexes.flatMap((index) =>
            range(partBytes / chunkBytes).map((at) => ({ index, at: at * chunkBytes })),
          ),
          Effect.fnUntraced(function* ({ index, at }) {
            const start = index * partBytes + at;
            if (start >= offset) return;
            // Another caller with the same blob was done first. The final chunk tells.
            const chunk = yield* Effect.option(attempt(() => readChunk(part(index), Infinity, at)));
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
        const last = arrived.has(parts.length - 1)
          ? { ...message, command: { ...command, offset: end, base64: "" } }
          : message;
        return yield* run(joinParts(workspaceId, digest, arrived, partBytes)).pipe(
          // The script removes them, whatever becomes of it.
          Effect.ensuring(Effect.sync(() => there.delete(digest))),
          Effect.andThen(request(last)),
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
