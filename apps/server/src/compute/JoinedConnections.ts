import type { ComputeFailure } from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { failure } from "./Core.ts";
import type { Bytes } from "./worker/Frames.ts";
import { afterWaiting, isOpened } from "./worker/Sockets.ts";

/** One end: sends the bytes it is given there and has those that come back, after its first byte. */
type End = (outgoing: Stream.Stream<Uint8Array>) => Bytes;
type Pipe = Queue.Queue<Uint8Array, Cause.Done>;

/** For what is still on its way to one side once the other has closed. The way in can be slow. */
const LAST_BYTES = "5 minutes";

/**
 * Carries what each of two ends sends to the other, until both have closed. `to` is opened once
 * `from` is. If one is cut off, so is the other.
 */
export const joinConnections = Effect.fn("ComputeController.joinConnections")(function* (
  from: End,
  to: End,
) {
  const makePipe = Queue.bounded<Uint8Array, Cause.Done>(8);
  const there: Pipe = yield* makePipe;
  const back: Pipe = yield* makePipe;
  const opened = yield* Deferred.make<void>();
  const pump = (end: End, input: Pipe, output: Pipe, onOpen: Effect.Effect<unknown>) => {
    let open = false;
    return end(Stream.fromQueue(input)).pipe(
      Stream.filter((chunk) => chunk.length > 0),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          if (open) return yield* Queue.offer(output, chunk);
          const first = afterWaiting(chunk);
          if (!first.length) return;
          if (!isOpened(first)) return yield* failure("unavailable", "job");
          open = true;
          yield* onOpen;
          if (first.length > 1) yield* Queue.offer(output, first.subarray(1));
        }),
      ),
      // Only a whole connection ends the other side. One that was cut off resets it.
      Effect.andThen(
        Effect.suspend(() =>
          open ? Queue.end(output) : Effect.fail(failure("unavailable", "job")),
        ),
      ),
      // Nobody reads its input from here on, so what the other end still sends is let go.
      Effect.ensuring(Queue.shutdown(input)),
    );
  };
  const first = yield* pump(from, back, there, Deferred.succeed(opened, undefined)).pipe(
    Effect.forkScoped,
  );
  const second = yield* Deferred.await(opened).pipe(
    Effect.andThen(pump(to, there, back, Effect.void)),
    Effect.forkScoped,
  );
  const ended: Effect.Effect<void, ComputeFailure> = Effect.raceFirst(
    Fiber.join(first),
    Fiber.join(second),
  );
  yield* ended;
  yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
    concurrency: 2,
    discard: true,
  }).pipe(Effect.timeoutOption(LAST_BYTES));
}, Effect.scoped);
