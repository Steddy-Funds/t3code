import type { ComputeTargetRef } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { ComputeWorkerChannel } from "../ComputePorts.ts";
import { failure } from "../Core.ts";
import { connectWorker, frameStream } from "./Host.ts";

const PATIENCE = "15 seconds";
/** Each takes some 50 MB, and short tasks can come faster than one every few seconds. */
const UNUSED_MS = 20_000;

interface Helper {
  readonly channel: ComputeWorkerChannel;
  readonly kill: Effect.Effect<void>;
}

/**
 * Serves file operations and connections from a second worker that runs as the job account. A job shares that
 * account and may kill or freeze it, so a new one follows whenever it ends or stops answering. It
 * runs only while it is used and for a short while after.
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
  const wanted = Latch.makeUnsafe(false);
  let uses = 0;
  let usedAtMs = 0;
  /** Holds the helper until the scope closes. */
  const use = Effect.acquireRelease(
    Effect.sync(() => {
      uses++;
      wanted.openUnsafe();
    }),
    () =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        usedAtMs = now;
        if (--uses === 0) wanted.closeUnsafe();
      }),
  );

  yield* Effect.gen(function* () {
    yield* wanted.await;
    const mine = current;
    // At once with the last look at `uses`: whoever comes later waits for the next helper.
    const replace = Effect.sync(() => {
      if (current === mine) current = Deferred.makeUnsafe<Helper>();
    });
    const unused = Effect.gen(function* () {
      const left = uses ? UNUSED_MS : usedAtMs + UNUSED_MS - (yield* Clock.currentTimeMillis);
      if (left > 0) return yield* Effect.as(Effect.sleep(left), false);
      if (uses) return false;
      yield* replace;
      return true;
    }).pipe(Effect.repeat({ until: (is) => is }));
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
    yield* Deferred.succeed(mine, {
      channel,
      kill: child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore),
    });
    yield* Effect.raceFirst(Effect.andThen(closed, replace), unused);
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
    yield* use;
    const helper = yield* running;
    const { command } = message;
    const changes =
      command.kind === "dispatch" && ["write", "patch"].includes(command.operation.kind);
    return yield* answered(helper.channel.request(message), helper).pipe(
      Effect.mapError((error) =>
        changes && error.code === "unavailable" ? failure("outcome_unknown", "workspace") : error,
      ),
    );
  }, Effect.scoped);

  const tunnel: ComputeWorkerChannel["tunnel"] = (message, outgoing) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* use;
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
