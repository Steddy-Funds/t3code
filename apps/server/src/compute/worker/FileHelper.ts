import type { ComputeTargetRef } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { ComputeWorkerChannel } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { connectWorker, frameStream } from "./Host.ts";

const PATIENCE = "15 seconds";

interface Helper {
  readonly channel: ComputeWorkerChannel;
  readonly kill: Effect.Effect<void>;
}

/**
 * Serves file operations and connections from a second worker that runs as the job account. A job shares that
 * account and may kill or freeze it, so it is started again whenever it ends or stops answering.
 */
export const makeFileHelper = Effect.fn("ComputeWorker.fileHelper")(function* (options: {
  readonly target: ComputeTargetRef;
  readonly command: readonly [string, ...string[]];
  readonly environment: Record<string, string>;
}) {
  const { target, environment } = options;
  const [file, ...args] = options.command;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  let current = yield* Deferred.make<Helper>();

  yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(file, args, {
        cwd: "/",
        env: environment,
        stderr: "ignore",
        // A frozen process never acts on SIGTERM.
        killSignal: "SIGKILL",
      }),
    );
    const { bytes, send } = yield* frameStream;
    yield* bytes.pipe(Stream.run(child.stdin), Effect.ignore, Effect.forkScoped);
    const { channel, closed } = yield* connectWorker({ incoming: child.stdout, send, target });
    yield* Deferred.succeed(current, {
      channel,
      kill: child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
    });
    yield* closed;
    current = yield* Deferred.make<Helper>();
  }).pipe(
    Effect.scoped,
    Effect.ignore,
    Effect.andThen(Effect.sleep("250 millis")),
    Effect.forever,
    Effect.forkScoped,
  );

  const answered = <A, E, R>(answer: Effect.Effect<A, E, R>, { kill }: Helper) =>
    answer.pipe(
      Effect.timeoutOrElse({
        duration: PATIENCE,
        orElse: () => kill.pipe(Effect.andThen(Effect.fail(failure("unavailable", "channel")))),
      }),
    );

  const running = Effect.suspend(() => Deferred.await(current)).pipe(
    Effect.timeoutOrElse({
      duration: PATIENCE,
      orElse: () => Effect.fail(failure("unavailable", "channel")),
    }),
  );

  const request = Effect.fn("ComputeWorker.files")(function* (
    message: Parameters<ComputeWorkerChannel["request"]>[0],
  ) {
    const helper = yield* running;
    const { command } = message;
    const changes =
      command.kind === "dispatch" && ["write", "patch"].includes(command.operation.kind);
    return yield* answered(helper.channel.request(message), helper).pipe(
      Effect.mapError((error) =>
        changes && error.code === "unavailable" ? failure("outcome_unknown", "workspace") : error,
      ),
    );
  });

  const tunnel: ComputeWorkerChannel["tunnel"] = (message, outgoing) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const helper = yield* running;
        const connected = yield* Deferred.make<void>();
        return helper.channel.tunnel(message, outgoing).pipe(
          Stream.tap(() => Deferred.succeed(connected, undefined)),
          Stream.interruptWhen(
            answered(Deferred.await(connected), helper).pipe(Effect.andThen(Effect.never)),
          ),
        );
      }),
    );

  return { request, tunnel };
});
