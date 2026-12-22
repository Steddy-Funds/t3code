// Large files for a provider whose own file command is faster than the worker's connection. It runs
// on the machine that has the command, so the main of a linked server uses it without knowing.
// oxlint-disable effecttsgo/node-builtin-import -- It keeps chunks as the content store does.
import type { ComputeFailure, ComputeWorkerRequest, ComputeWorkerResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ComputeWorkerChannel } from "./ComputePorts.ts";
import { failure, fingerprint, operationId } from "./Core.ts";
import { joinParts, partPath } from "./worker/Bootstrap.ts";
import { chunkBytes, readChunk, writeChunk } from "./workspace/Blobs.ts";
import { attempt } from "./workspace/Failure.ts";

/** Smaller ones are there sooner over the connection, which is already open. */
const largeBytes = 8 * 1024 ** 2;
/** Boat's command gives up after 30 seconds, whatever the size. */
const partBytes = 100 * chunkBytes;
const range = (count: number) => Array.from({ length: count }, (_, index) => index);

interface Line {
  readonly put: (from: string, to: string) => Effect.Effect<void, ComputeFailure>;
  readonly request: ComputeWorkerChannel["request"];
  /** Runs a root script in the sandbox and fails if that does. */
  readonly run: (script: string) => Effect.Effect<void, ComputeFailure>;
}

export const makeUpload = Effect.gen(function* () {
  const slots = yield* Semaphore.make(8);

  /**
   * Keeps the chunks of a blob in `folder` until the final one comes. The worker gets that one
   * after the others arrived and checks the digest, so it doesn't matter what `put` reports. If the
   * digest is wrong or anything fails, all of them go over the connection.
   */
  return (folder: string, { put, request, run }: Line) =>
    Effect.fn("ComputeUpload.request")(function* (message: ComputeWorkerRequest) {
      const { command, context } = message;
      if (command.kind !== "stageBlob" || (command.final && command.offset === 0))
        return yield* request(message);
      const { digest, offset, base64, final } = command;
      const { workspaceId } = context;
      const name = fingerprint([workspaceId, digest]);
      const kept = NodePath.join(folder, name);
      const part = (index: number) => NodePath.join(kept, String(index));
      const partOf = (at: number) => part(Math.floor(at / partBytes));
      if (!final) {
        yield* attempt(async () => {
          await NodeFSP.mkdir(kept, { recursive: true, mode: 0o700 });
          await writeChunk(partOf(offset), offset % partBytes, Buffer.from(base64, "base64"));
        });
        return { kind: "ack" } satisfies ComputeWorkerResult;
      }
      const parts = range(Math.ceil(offset / partBytes));
      const byCommand = Effect.gen(function* () {
        if (offset < largeBytes) return yield* failure("unsupported_surface", "provider");
        yield* Effect.forEach(
          parts,
          (index) =>
            put(part(index), partPath(name, index)).pipe(Effect.ignore, slots.withPermits(1)),
          { concurrency: "unbounded", discard: true },
        );
        yield* run(joinParts(workspaceId, digest, name, parts.length));
        return yield* request(message);
      });
      const byConnection = Effect.gen(function* () {
        yield* Effect.forEach(
          range(Math.ceil(offset / chunkBytes)),
          Effect.fnUntraced(function* (index) {
            const at = index * chunkBytes;
            const read = attempt(() => readChunk(partOf(at), Infinity, at % partBytes));
            // Another caller with the same blob was done first. The final chunk tells.
            const chunk = yield* Effect.option(read);
            if (Option.isNone(chunk)) return;
            yield* request({
              ...message,
              operationId: operationId(),
              command: {
                ...command,
                offset: at,
                base64: chunk.value.bytes.toString("base64"),
                final: false,
              },
            });
          }),
          { concurrency: 8, discard: true },
        );
        return yield* request({ ...message, operationId: operationId() });
      });
      return yield* byCommand.pipe(
        Effect.catch(() => byConnection),
        Effect.ensuring(
          attempt(() => NodeFSP.rm(kept, { recursive: true, force: true })).pipe(Effect.ignore),
        ),
      );
    });
});
