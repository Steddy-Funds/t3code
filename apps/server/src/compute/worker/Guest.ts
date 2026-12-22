// The guest end of the supervisor pipe: serves one ComputeWorkerChannel over NDJSON frames.
import type {
  ComputeFailure,
  ComputeTargetRef,
  ComputeWorkerFrame,
  ComputeWorkerRequest,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { ComputeWorkerChannel } from "../ComputePorts.ts";
import { failure, sameTarget } from "../Core.ts";
import {
  correlation,
  decodeData,
  decodeFrames,
  isTunnel,
  makePortLane,
  sendData,
  WINDOW,
  type FrameSink,
} from "./Frames.ts";

interface Call {
  readonly fiber: Fiber.Fiber<void>;
  readonly credit: Semaphore.Semaphore;
  readonly input: Queue.Queue<Uint8Array, ComputeFailure | Cause.Done>;
}

/** Announces the target, then serves until the pipe closes. */
export const serveWorker = Effect.fn("ComputeWorker.serve")(function* (pipe: {
  readonly incoming: Stream.Stream<Uint8Array, unknown>;
  readonly send: FrameSink;
  readonly target: ComputeTargetRef;
  readonly channel: ComputeWorkerChannel;
}) {
  const { send, target, channel } = pipe;
  const calls = new Map<string, Call>();
  const lane = yield* makePortLane(send);

  const answer = Effect.fnUntraced(function* (
    request: ComputeWorkerRequest,
    call: Pick<Call, "credit" | "input">,
  ) {
    const id = correlation(request);
    if (request.command.kind === "events") {
      yield* channel
        .events(request)
        .pipe(
          Stream.runForEach((event) =>
            call.credit.take(1).pipe(Effect.andThen(send({ kind: "event", ...id, event }))),
          ),
        );
      return yield* send({ kind: "end", ...id });
    }
    if (isTunnel(request))
      return yield* sendData(
        { send, lane },
        request,
        channel.tunnel(
          request,
          Stream.fromQueue(call.input).pipe(
            Stream.tap(() => send({ kind: "result", ...id, result: { kind: "ack" } })),
          ),
        ),
        call.credit,
      );
    yield* send({ kind: "result", ...id, result: yield* channel.request(request) });
  });

  const receive = Effect.fnUntraced(function* (frame: ComputeWorkerFrame) {
    if (!sameTarget(frame.target, target)) return yield* failure("denied", "generation");
    if (frame.kind === "ready") return yield* failure("invalid_request", "protocol");
    if (frame.kind === "received") return yield* lane.received(frame);
    if (frame.kind === "data" && frame.awaited) yield* lane.answer(frame);
    const call = calls.get(frame.operationId);
    if (frame.kind === "request") {
      if (call) return yield* failure("invalid_request", "protocol");
      const { kind: _kind, ...request } = frame;
      const credit = yield* Semaphore.make(WINDOW);
      const input = yield* Queue.make<Uint8Array, ComputeFailure | Cause.Done>({
        capacity: 2 * WINDOW,
        strategy: "dropping",
      });
      const fiber = yield* answer(request, { credit, input }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : send({
                kind: "failure",
                ...correlation(request),
                failure: cause.reasons.find(Cause.isFailReason)?.error ?? failure("unavailable"),
              }).pipe(Effect.ignore),
        ),
        Effect.ensuring(Effect.sync(() => calls.delete(request.operationId))),
        Effect.forkScoped({ startImmediately: false }),
      );
      calls.set(request.operationId, { fiber, credit, input });
      return;
    }
    // The call may have finished while the host's frame was in flight.
    if (!call) return;
    switch (frame.kind) {
      case "data":
        if (!Queue.offerUnsafe(call.input, yield* decodeData(frame.base64)))
          return yield* failure("invalid_request", "protocol");
        return;
      case "end":
        yield* Queue.end(call.input);
        return;
      case "result":
        yield* call.credit.release(1);
        return;
      case "failure":
        yield* Fiber.interrupt(call.fiber).pipe(Effect.forkScoped);
        return;
      case "event":
        return yield* failure("invalid_request", "protocol");
    }
  });

  yield* send({ kind: "ready", version: 1, target });
  yield* decodeFrames(pipe.incoming).pipe(Stream.runForEach(receive));
}, Effect.scoped);
