// Carries one TCP connection as a byte stream, on a machine and in a sandbox.
import * as NodeNet from "node:net";
import * as NodeStream from "@effect/platform-node/NodeStream";
import type { ComputeFailure, ComputeWorkerCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { failure } from "../Core.ts";
import type { Bytes } from "./Frames.ts";

const OPENED = 1;
/**
 * The first byte of a call that opens something, which may then stay silent. It also passes a relay
 * that loses the reason of a failed stream.
 */
export const answered = (opened: boolean): Bytes =>
  Stream.succeed(Uint8Array.of(opened ? OPENED : 0));
export const isOpened = (chunk: Uint8Array) => chunk[0] === OPENED;

const WAITING = 2;
/** What a call sends until it has something to open. A relay ends one that stays silent. */
export const waiting: Bytes = Stream.fromEffectSchedule(
  Effect.succeed(Uint8Array.of(WAITING)),
  Schedule.spaced("1 minute"),
);
export const afterWaiting = (chunk: Uint8Array) => {
  const start = chunk.findIndex((byte) => byte !== WAITING);
  return chunk.subarray(start === -1 ? chunk.length : start);
};

const send = (socket: NodeNet.Socket, bytes: Uint8Array) =>
  Effect.callback<void, ComputeFailure>((resume) => {
    socket.write(bytes, (error) =>
      resume(error ? Effect.fail(failure("unavailable", "job")) : Effect.void),
    );
  });

/**
 * Its bytes until the other side closes, while `outgoing` goes there. One that is cut off before is
 * reset, so that nobody takes what came until then for everything.
 */
export const carry = Effect.fn("ComputeSockets.carry")(function* (
  open: Effect.Effect<NodeNet.Socket, ComputeFailure>,
  outgoing: Bytes,
) {
  const socket = yield* Effect.acquireRelease(
    open,
    (opened, exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit)) opened.destroySoon();
        else opened.resetAndDestroy();
      }),
    { interruptible: true },
  );
  yield* outgoing.pipe(
    Stream.runForEach((chunk) => send(socket, chunk)),
    Effect.andThen(Effect.sync(() => socket.end())),
    Effect.ignore,
    Effect.forkScoped,
  );
  return Stream.concat(
    answered(true),
    NodeStream.fromReadable({
      evaluate: () => socket,
      onError: () => failure("unavailable", "job"),
      closeOnDone: false,
    }),
  );
});

const dial = (port: number) =>
  Effect.callback<NodeNet.Socket, ComputeFailure>((resume) => {
    const socket = NodeNet.connect({ host: "localhost", port, allowHalfOpen: true, noDelay: true });
    // Stays for the whole connection: an error nobody listens to ends the process.
    socket.on("error", () => resume(Effect.fail(failure("unavailable", "job"))));
    socket.once("connect", () => resume(Effect.succeed(socket)));
    return Effect.sync(() => socket.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail(failure("unavailable", "job")),
    }),
  );

/** Connects to a port of this machine, but not to this T3 itself. */
export const connectFrom =
  (ownPort: number) =>
  ({ port }: Extract<ComputeWorkerCommand, { kind: "machinePort" }>, outgoing: Bytes): Bytes =>
    port === ownPort
      ? answered(false)
      : Stream.unwrap(
          carry(dial(port), outgoing).pipe(Effect.orElseSucceed(() => answered(false))),
        );
