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
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { failure } from "../Core.ts";

export type Bytes = Stream.Stream<Uint8Array, ComputeFailure>;
export type Correlation = Pick<ComputeWorkerRequest, "version" | "operationId" | "target">;
export type FrameSink = (frame: ComputeWorkerFrame) => Effect.Effect<void, ComputeFailure>;

/** Whether a call carries bytes both ways instead of having a result. */
export const isTunnel = ({ command }: Pick<ComputeWorkerRequest, "command">) =>
  ["tunnel", "connect", "listen", "accept", "machinePort"].includes(command.kind);

/** How many `event` or `data` frames of one operation may be unanswered. */
export const WINDOW = 8;
/**
 * What all ports of a sandbox together may have on its way in one direction. A command waits behind
 * no more than that, about 0.7 seconds on the slowest line that was measured (0.1 MB/s).
 */
const PORT_FRAMES = 3;
const PORT_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DATA_BYTES = (COMPUTE_CHUNK_MAX_BASE64 / 4) * 3;
// A page can hold dozens of connections whose other end reads nothing. Each keeps a full window.
const CONNECT_BYTES = 32 * 1024;
const bytesIn = (kind: ComputeWorkerCommand["kind"]) =>
  kind === "accept" ? PORT_BYTES : kind === "connect" ? CONNECT_BYTES : DATA_BYTES;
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

const pieces = (chunk: Uint8Array, bytes: number) =>
  Array.from({ length: Math.ceil(chunk.length / bytes) }, (_, index) =>
    Base64.encode(chunk.subarray(index * bytes, (index + 1) * bytes)),
  );

type DataFrame = Extract<ComputeWorkerFrame, { kind: "data" }>;
type ReceivedFrame = Extract<ComputeWorkerFrame, { kind: "received" }>;
const frameKey = ({ operationId, sequence }: DataFrame | ReceivedFrame) =>
  `${sequence} ${operationId}`;

/**
 * The part of the pipe that all ports share. A frame leaves it on arrival, not once it is read: a
 * program that stops reading would hold up the other ports.
 */
export const makePortLane = Effect.fnUntraced(function* (send: FrameSink) {
  const scope = yield* Effect.scope;
  const room = yield* Semaphore.make(PORT_FRAMES);
  const onTheWay = new Set<string>();
  const answers = yield* Queue.dropping<ReceivedFrame>(PORT_FRAMES);
  yield* Stream.fromQueue(answers).pipe(Stream.runForEach(send), Effect.ignore, Effect.forkScoped);
  const received = (frame: DataFrame | ReceivedFrame) =>
    Effect.suspend(() => (onTheWay.delete(frameKey(frame)) ? room.release(1) : Effect.void));
  return {
    /** A call that is cut off doesn't wait here. Its frame may be out already, so it keeps its room. */
    send: (frame: DataFrame) =>
      Effect.uninterruptibleMask((restore) =>
        restore(room.take(1)).pipe(
          Effect.andThen(Effect.sync(() => onTheWay.add(frameKey(frame)))),
          Effect.andThen(
            send({ ...frame, awaited: true }).pipe(
              Effect.tapError(() => received(frame)),
              Effect.forkIn(scope),
            ),
          ),
          Effect.flatMap((sending) => restore(Fiber.join(sending))),
        ),
      ),
    received,
    /** Never waits, so that reading goes on. The other end can't have more than fit unanswered. */
    answer: ({ version, operationId, target, sequence }: DataFrame) =>
      Queue.offerUnsafe(answers, { kind: "received", version, operationId, target, sequence })
        ? Effect.void
        : Effect.fail(broken()),
  };
});
export type PortLane = Effect.Success<ReturnType<typeof makePortLane>>;

/** Sends a byte stream as numbered frames, then `end`. Used by both ends of a tunnel. */
export const sendData = Effect.fn("ComputeWorker.sendData")(function* (
  pipe: { readonly send: FrameSink; readonly lane: PortLane },
  message: ComputeWorkerRequest,
  bytes: Bytes,
  credit: Semaphore.Semaphore,
) {
  const { kind } = message.command;
  const send = kind === "accept" ? pipe.lane.send : pipe.send;
  let sequence = 0;
  yield* bytes.pipe(
    Stream.flatMap((chunk) => Stream.fromIterable(pieces(chunk, bytesIn(kind)))),
    Stream.runForEach((base64) =>
      credit
        .take(1)
        .pipe(
          Effect.andThen(
            send({ kind: "data", ...correlation(message), sequence: sequence++, base64 }),
          ),
        ),
    ),
  );
  yield* pipe.send({ kind: "end", ...correlation(message) });
});

export const decodeData = (base64: string) =>
  Result.match(Base64.decode(base64), {
    onSuccess: Effect.succeed,
    onFailure: () => Effect.fail(broken()),
  });
