// Carries one TCP connection as a byte stream, on a machine and in a sandbox.
// oxlint-disable effecttsgo/node-builtin-import -- Also bundled for the sandbox, and a cut connection has to be reset.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeStream from "@effect/platform-node/NodeStream";
import type { ComputeFailure, ComputeWorkerCommand } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Scope from "effect/Scope";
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
export const carry = (
  open: Effect.Effect<NodeNet.Socket, ComputeFailure>,
  outgoing: Bytes,
): Effect.Effect<Bytes, ComputeFailure, Scope.Scope> =>
  Effect.gen(function* () {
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

const dial = (host: string, port: number) =>
  Effect.callback<NodeNet.Socket, ComputeFailure>((resume) => {
    const socket = NodeNet.connect({ host, port, allowHalfOpen: true, noDelay: true });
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

const isLocal = (address = "") =>
  address.startsWith("127.") ||
  Object.values(NodeOS.networkInterfaces()).some((found) =>
    found?.some((own) => own.address === address),
  );

/** Connects from this machine, to anything but this T3 itself. */
export const connectFrom =
  (ownPort: number) =>
  (
    { host = "localhost", port }: Extract<ComputeWorkerCommand, { kind: "connect" }>,
    outgoing: Bytes,
  ): Bytes =>
    Stream.unwrap(
      carry(
        Effect.flatMap(dial(host, port), (socket) => {
          const address = socket.remoteAddress?.replace(/^::ffff:/i, "");
          if (port !== ownPort || !isLocal(address)) return Effect.succeed(socket);
          socket.destroy();
          return Effect.fail(failure("denied", "policy"));
        }),
        outgoing,
      ).pipe(Effect.orElseSucceed(() => answered(false))),
    );
