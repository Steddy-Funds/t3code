import type { ComputeTargetRef } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { ComputeWorkerChannel } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { connectWorker, frameStream } from "./Host.ts";

/**
 * Serves file operations from a second worker that runs as the job account. A job shares that
 * account and may kill it (`pkill node`), so it is started again whenever it ends.
 */
export const makeFileHelper = Effect.fn("ComputeWorker.fileHelper")(function* (options: {
  readonly target: ComputeTargetRef;
  readonly command: readonly [string, ...string[]];
  readonly environment: Record<string, string>;
}) {
  const { target, environment } = options;
  const [file, ...args] = options.command;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  let current = yield* Deferred.make<ComputeWorkerChannel>();

  yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(file, args, { cwd: "/", env: environment, stderr: "ignore" }),
    );
    const { bytes, send } = yield* frameStream;
    yield* bytes.pipe(Stream.run(child.stdin), Effect.ignore, Effect.forkScoped);
    const { channel, closed } = yield* connectWorker({ incoming: child.stdout, send, target });
    yield* Deferred.succeed(current, channel);
    yield* closed;
    current = yield* Deferred.make<ComputeWorkerChannel>();
  }).pipe(
    Effect.scoped,
    Effect.ignore,
    Effect.andThen(Effect.sleep("250 millis")),
    Effect.forever,
    Effect.forkScoped,
  );

  return Effect.fn("ComputeWorker.files")(function* (
    message: Parameters<ComputeWorkerChannel["request"]>[0],
  ) {
    const channel = yield* Effect.suspend(() => Deferred.await(current)).pipe(
      Effect.timeoutOrElse({
        duration: "15 seconds",
        orElse: () => Effect.fail(failure("unavailable", "channel")),
      }),
    );
    const { command } = message;
    const changes =
      command.kind === "dispatch" && ["write", "patch"].includes(command.operation.kind);
    return yield* channel
      .request(message)
      .pipe(
        Effect.mapError((error) =>
          changes && error.code === "unavailable" ? failure("outcome_unknown", "workspace") : error,
        ),
      );
  });
});
