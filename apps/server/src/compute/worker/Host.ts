// The host end of the supervisor pipe. The guest is untrusted: a frame for another target, an
// unknown sequence or an unrequested reply closes the pipe instead of reaching a caller.
import type {
  ComputeFailure,
  ComputeTargetRef,
  ComputeWorkerFrame,
  ComputeWorkerRequest,
  ComputeWorkerResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { ComputeWorkerChannel } from "../ComputePorts.ts";
import { failure, sameTarget } from "../Core.ts";
import {
  correlation,
  dataFrames,
  decodeData,
  decodeFrames,
  encodeFrame,
  WINDOW,
  type Bytes,
  type FrameSink,
} from "./Frames.ts";

type Reply = Exclude<ComputeWorkerFrame, { kind: "ready" | "request" }>;

export interface WorkerPipe {
  readonly incoming: Stream.Stream<Uint8Array, unknown>;
  readonly send: FrameSink;
  readonly target: ComputeTargetRef;
  /** How long the guest may take to say that it is ready. */
  readonly within?: Duration.Input;
}

export interface ConnectedWorker {
  readonly channel: ComputeWorkerChannel;
  readonly closed: Effect.Effect<void>;
}

/** A sink for frames and the bytes it yields, for a guest reached through a process's stdin. */
export const frameStream = Effect.gen(function* () {
  const queue = yield* Queue.bounded<Uint8Array>(16);
  const send: FrameSink = Effect.fnUntraced(function* (frame) {
    if (!(yield* Queue.offer(queue, yield* encodeFrame(frame))))
      return yield* failure("unavailable", "channel");
  });
  // Once nothing reads the bytes, a waiting sender must fail instead of hanging.
  return { bytes: Stream.fromQueue(queue).pipe(Stream.ensuring(Queue.shutdown(queue))), send };
});

/** Waits for the guest's handshake, then multiplexes calls. The pipe lives as long as the scope. */
export const connectWorker = Effect.fn("ComputeWorker.connect")(function* (pipe: WorkerPipe) {
  const { send, target } = pipe;
  const scope = yield* Effect.scope;
  const operations = new Map<string, Queue.Queue<Reply, ComputeFailure>>();
  const ready = yield* Deferred.make<void, ComputeFailure>();
  const closed = yield* Deferred.make<void>();
  let open = false;

  const route = Effect.fnUntraced(function* (frame: ComputeWorkerFrame) {
    if (!sameTarget(frame.target, target)) return yield* failure("unavailable", "generation");
    if (frame.kind === "ready") {
      if (open) return yield* failure("unavailable", "protocol");
      open = true;
      yield* Deferred.succeed(ready, undefined);
      return;
    }
    if (!open || frame.kind === "request") return yield* failure("unavailable", "protocol");
    // A reply can still be in flight after its caller was interrupted.
    const replies = operations.get(frame.operationId);
    if (!replies) return;
    if (!Queue.offerUnsafe(replies, frame)) return yield* failure("unavailable", "protocol");
  });

  yield* decodeFrames(pipe.incoming).pipe(
    Stream.runForEach(route),
    // Also when the scope closes: a call still waiting then must fail instead of hanging.
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        open = false;
        const error =
          Exit.isFailure(exit) && exit.cause.reasons.some((r) => r._tag === "Fail")
            ? failure("unavailable", "protocol")
            : failure("unavailable", "channel");
        for (const replies of operations.values()) yield* Queue.fail(replies, error);
        yield* Deferred.fail(ready, error);
        yield* Deferred.succeed(closed, undefined);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  // Every outstanding call gets a queue big enough for its window, so the pipe never waits on it.
  const begin = Effect.fnUntraced(function* (request: ComputeWorkerRequest) {
    if (!sameTarget(request.target, target)) return yield* failure("denied", "generation");
    if (!open) return yield* failure("unavailable", "channel");
    if (operations.has(request.operationId)) return yield* failure("busy", "idempotency");
    const replies = yield* Queue.make<Reply, ComputeFailure>({
      capacity: 4 * WINDOW,
      strategy: "dropping",
    });
    operations.set(request.operationId, replies);
    let finished = false;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        operations.delete(request.operationId);
        // A pipe that hangs must not hold up the caller that gave up on it.
        if (!finished && open)
          yield* send({
            kind: "failure",
            ...correlation(request),
            failure: failure("unavailable", "channel"),
          }).pipe(Effect.ignore, Effect.forkIn(scope));
      }),
    );
    yield* send({ kind: "request", ...request });
    return {
      replies,
      finish: Effect.sync(() => {
        finished = true;
      }),
      ack: send({ kind: "result", ...correlation(request), result: { kind: "ack" } }),
    };
  });

  const request: ComputeWorkerChannel["request"] = Effect.fn("ComputeWorker.call")(
    function* (message): Effect.fn.Return<ComputeWorkerResult, ComputeFailure, never> {
      return yield* Effect.gen(function* () {
        const { replies, finish } = yield* begin(message);
        const frame = yield* Queue.take(replies);
        yield* finish;
        if (frame.kind === "failure") return yield* frame.failure;
        if (frame.kind !== "result") return yield* failure("unavailable", "protocol");
        return frame.result;
      }).pipe(Effect.scoped);
    },
  );

  /** Yields each streamed frame and acknowledges it once the consumer asks for the next. */
  const replies = (
    message: ComputeWorkerRequest,
    started: (
      call: Effect.Success<ReturnType<typeof begin>>,
      credit: Semaphore.Semaphore,
    ) => Effect.Effect<unknown, never, Scope.Scope>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const call = yield* begin(message);
        const credit = yield* Semaphore.make(WINDOW);
        yield* started(call, credit);
        const next = Effect.gen(function* () {
          while (true) {
            const frame = yield* Queue.take(call.replies);
            if (frame.kind === "result" && frame.result.kind === "ack") {
              yield* credit.release(1);
              continue;
            }
            if (frame.kind === "end") {
              yield* call.finish;
              return undefined;
            }
            if (frame.kind === "failure") {
              yield* call.finish;
              return yield* frame.failure;
            }
            if (frame.kind === "result") return yield* failure("unavailable", "protocol");
            yield* call.ack;
            return [frame, undefined] as const;
          }
        });
        return Stream.unfold(undefined, () => next);
      }),
    );

  const events: ComputeWorkerChannel["events"] = (message) =>
    replies(message, () => Effect.void).pipe(
      Stream.mapEffect((frame) =>
        frame.kind === "event"
          ? Effect.succeed(frame.event)
          : Effect.fail(failure("unavailable", "protocol")),
      ),
    );

  const tunnel = (message: ComputeWorkerRequest, outgoing: Bytes): Bytes => {
    let expected = 0;
    return replies(message, (_call, credit) =>
      sendData(send, message, outgoing, credit).pipe(Effect.ignore, Effect.forkScoped),
    ).pipe(
      Stream.mapEffect((frame) =>
        frame.kind === "data" && frame.sequence === expected++
          ? decodeData(frame.base64)
          : Effect.fail(failure("unavailable", "protocol")),
      ),
    );
  };

  yield* Deferred.await(ready).pipe(
    Effect.timeoutOrElse({
      duration: pipe.within ?? "30 seconds",
      orElse: () => Effect.fail(failure("unavailable", "channel")),
    }),
  );
  return {
    channel: { request, events, tunnel },
    closed: Deferred.await(closed),
  } satisfies ConnectedWorker;
});

/** Sends a byte stream as numbered frames, then `end`. Used by both ends of a tunnel. */
export const sendData = Effect.fn("ComputeWorker.sendData")(function* (
  send: FrameSink,
  message: ComputeWorkerRequest,
  bytes: Bytes,
  credit: Semaphore.Semaphore,
) {
  let sequence = 0;
  yield* bytes.pipe(
    Stream.flatMap((chunk) => Stream.fromIterable(dataFrames(chunk, message.command.kind))),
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
  yield* send({ kind: "end", ...correlation(message) });
});
