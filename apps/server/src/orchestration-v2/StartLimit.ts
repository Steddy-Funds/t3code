import type { RunAttemptId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

export const START_LIMIT_MS = 5 * 60_000;

export class ProviderStartTimeoutError extends Schema.TaggedError<ProviderStartTimeoutError>()(
  "ProviderStartTimeoutError",
  { waitedFor: Schema.String },
) {
  override get message() {
    return `The provider did not ${this.waitedFor} within the ${START_LIMIT_MS / 60_000} minutes a start has, so T3 Code gave up on it. Send the message again; if it keeps failing, check the provider and the server logs.`;
  }
}

export const isStartTimeout = (error: unknown): boolean =>
  Predicate.isTagged(error, "ProviderStartTimeoutError") ||
  (Predicate.hasProperty(error, "cause") && isStartTimeout(error.cause));

export interface StartLimit {
  readonly within: <A, E, R>(
    waitedFor: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | ProviderStartTimeoutError, R>;
}

export const makeStartLimits = () => {
  const spent = new Map<RunAttemptId, number>();
  return {
    forAttempt: (attemptId: RunAttemptId): StartLimit => ({
      within: Effect.fn("StartLimit.within")(function* <A, E, R>(
        waitedFor: string,
        effect: Effect.Effect<A, E, R>,
      ) {
        const startedAt = yield* Clock.currentTimeMillis;
        const before = spent.get(attemptId) ?? 0;
        const working = yield* Effect.forkDetach(effect, { startImmediately: true });
        const timeout = Effect.sleep(Math.max(0, START_LIMIT_MS - before)).pipe(
          Effect.andThen(Effect.forkDetach(Fiber.interrupt(working))),
          Effect.andThen(Effect.fail(new ProviderStartTimeoutError({ waitedFor }))),
        );
        return yield* Fiber.join(working).pipe(
          Effect.raceFirst(timeout),
          Effect.onInterrupt(() => Fiber.interrupt(working)),
          Effect.ensuring(
            Effect.map(Clock.currentTimeMillis, (now) =>
              spent.set(attemptId, before + now - startedAt),
            ),
          ),
        );
      }),
    }),
    forget: (attemptId: RunAttemptId) => Effect.sync(() => void spent.delete(attemptId)),
  };
};
