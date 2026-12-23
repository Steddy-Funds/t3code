// NDJSON framing shared by both ends of the supervisor pipe. Each `event` or `data` frame is
// answered with an `ack` result once consumed, so one slow reader can't fill the shared pipe.
import {
  COMPUTE_CHUNK_MAX_BASE64,
  ComputeWorkerFrame,
  type ComputeFailure,
  type ComputeWorkerCommand,
  type ComputeWorkerRequest,
} from "@t3tools/contracts";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { failure } from "../Core.ts";

export type Bytes = Stream.Stream<Uint8Array, ComputeFailure>;
export type Correlation = Pick<ComputeWorkerRequest, "version" | "operationId" | "target">;
export type FrameSink = (frame: ComputeWorkerFrame) => Effect.Effect<void, ComputeFailure>;

/** How many `event` or `data` frames of one operation may be unanswered. */
export const WINDOW = 8;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DATA_BYTES = (COMPUTE_CHUNK_MAX_BASE64 / 4) * 3;
// A page can hold dozens of connections whose other end reads nothing. Each keeps a full window.
const CONNECT_BYTES = 32 * 1024;
const broken = () => failure("unavailable", "protocol");

const encode = Schema.encodeEffect(Schema.fromJsonString(ComputeWorkerFrame));
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(ComputeWorkerFrame));

export const encodeFrame = (frame: ComputeWorkerFrame) =>
  encode(frame).pipe(
    Effect.map((line) => new TextEncoder().encode(`${line}\n`)),
    Effect.mapError(broken),
  );

export const correlation = ({ operationId, target }: Correlation): Correlation => ({
  version: 1,
  operationId,
  target,
});

/** Fails on the first malformed or oversized line: nothing after it can be trusted. */
export const decodeFrames = <E>(incoming: Stream.Stream<Uint8Array, E>) =>
  Stream.suspend(() => {
    let held: Uint8Array[] = [];
    let size = 0;
    return incoming.pipe(
      Stream.mapError(() => failure("unavailable", "channel")),
      Stream.mapEffect((chunk) => {
        const lines: string[] = [];
        let rest = chunk;
        for (let end = rest.indexOf(10); end !== -1; end = rest.indexOf(10)) {
          lines.push(Buffer.concat([...held, rest.subarray(0, end)]).toString("utf8"));
          held = [];
          size = 0;
          rest = rest.subarray(end + 1);
        }
        if (rest.length) held.push(rest);
        size += rest.length;
        return size > MAX_FRAME_BYTES ? Effect.fail(broken()) : Effect.succeed(lines);
      }),
      Stream.flatMap(Stream.fromIterable),
      Stream.mapEffect((line) => decode(line).pipe(Effect.mapError(broken))),
    );
  });

export const dataFrames = (chunk: Uint8Array, kind: ComputeWorkerCommand["kind"]) => {
  const size = kind === "connect" ? CONNECT_BYTES : DATA_BYTES;
  return Array.from({ length: Math.ceil(chunk.length / size) }, (_, index) =>
    Base64.encode(chunk.subarray(index * size, (index + 1) * size)),
  );
};

export const decodeData = (base64: string) =>
  Result.match(Base64.decode(base64), {
    onSuccess: Effect.succeed,
    onFailure: () => Effect.fail(broken()),
  });
