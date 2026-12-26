import type { IsoDateTime } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { SignedOnlyRejectionError } from "../orchestration-v2/ThreadMessageIntake.ts";

const HELD_CHECK = Duration.seconds(5);
const LONGEST_PAUSE_MS = 5 * 60_000;
const isSignedOnlyRejection = Schema.is(SignedOnlyRejectionError);

export const growingPause = (failures: number) =>
  Duration.millis(Math.min(LONGEST_PAUSE_MS, 1_000 * 2 ** failures));

export type Outcome = "all_arrived" | "held";

interface Pause {
  readonly failures: number;
  readonly notBefore: number;
  readonly signedOnlyWarned: boolean;
}

interface Deliveries<Id, E1, E2> {
  readonly changes: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  readonly waiting: Effect.Effect<
    { readonly ready: ReadonlyArray<Id>; readonly nextAt: IsoDateTime | null },
    E1
  >;
  readonly deliverAll: (id: Id) => Effect.Effect<Outcome, E2>;
  readonly undelivered: string;
}

export const keepDelivering = Effect.fn("mailbox.keepDelivering")(function* <Id, E1, E2>({
  changes: subscribe,
  waiting,
  deliverAll,
  undelivered,
}: Deliveries<Id, E1, E2>) {
  const scope = yield* Effect.scope;
  const looks = yield* Queue.sliding<void>(1);
  const busy = new Set<Id>();
  const pauses = new Map<Id, Pause>();

  const carry = Effect.fn("mailbox.carry")(function* (id: Id) {
    const { failures, signedOnlyWarned } = pauses.get(id) ?? {
      failures: 0,
      signedOnlyWarned: false,
    };
    const pauseFor = (pause: Duration.Duration, failed: number, warned: boolean) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        pauses.set(id, {
          failures: failed,
          notBefore: now + Duration.toMillis(pause),
          signedOnlyWarned: warned,
        });
      });
    yield* deliverAll(id).pipe(
      Effect.flatMap((outcome) =>
        outcome === "held"
          ? pauseFor(HELD_CHECK, 0, false)
          : Effect.sync(() => {
              pauses.delete(id);
            }),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const failure = Cause.squash(cause);
        if (isSignedOnlyRejection(failure)) {
          const log = signedOnlyWarned ? Effect.logDebug : Effect.logWarning;
          return log("mail reply refused while Signed only is on; waiting to retry", {
            mailId: id,
            reason: failure.signedOnly.reason,
          }).pipe(Effect.andThen(pauseFor(growingPause(failures), failures + 1, true)));
        }
        const log = failures === 0 ? Effect.logWarning : Effect.logDebug;
        return log(undelivered, { mailId: id }, cause).pipe(
          Effect.andThen(pauseFor(growingPause(failures), failures + 1, signedOnlyWarned)),
        );
      }),
      Effect.ensuring(
        Effect.suspend(() => {
          busy.delete(id);
          return Queue.offer(looks, undefined);
        }),
      ),
    );
  });

  const look = Effect.gen(function* () {
    const { ready, nextAt } = yield* waiting;
    const now = yield* Clock.currentTimeMillis;
    const paused = ready.flatMap((id) => {
      const { notBefore } = pauses.get(id) ?? { notBefore: 0 };
      return !busy.has(id) && notBefore > now ? [notBefore - now] : [];
    });
    for (const id of ready) {
      if (busy.has(id) || (pauses.get(id)?.notBefore ?? 0) > now) continue;
      busy.add(id);
      yield* carry(id).pipe(Effect.forkIn(scope));
    }
    const naps = nextAt === null ? paused : [...paused, Math.max(0, Date.parse(nextAt) - now)];
    return naps.length === 0 ? null : Duration.millis(Math.min(...naps));
  }).pipe(
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
      return Effect.logWarning("the user's waiting messages can't be read", cause).pipe(
        Effect.as(HELD_CHECK),
      );
    }),
  );

  const changes = yield* subscribe;
  while (true) {
    const pause = yield* look;
    const news = Effect.raceFirst(PubSub.take(changes), Queue.take(looks));
    yield* pause === null ? news : Effect.timeoutOption(news, pause);
  }
}, Effect.scoped);
