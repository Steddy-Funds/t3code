import type { AuthSessionId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

export class LinkStops extends Context.Service<
  LinkStops,
  {
    readonly stoppedThreads: (sessionId: AuthSessionId) => number;
    readonly keep: (counts: ReadonlyMap<AuthSessionId, number>) => Effect.Effect<void>;
    readonly changed: Stream.Stream<AuthSessionId>;
  }
>()("t3/auth/LinkStops") {}

const make = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<AuthSessionId>();
  let current: ReadonlyMap<AuthSessionId, number> = new Map();
  const stoppedThreads = (sessionId: AuthSessionId) => current.get(sessionId) ?? 0;
  return LinkStops.of({
    stoppedThreads,
    keep: Effect.fn("LinkStops.keep")(function* (counts) {
      const before = current;
      current = counts;
      const changed = [...new Set([...before.keys(), ...counts.keys()])].filter(
        (sessionId) => (before.get(sessionId) ?? 0) !== stoppedThreads(sessionId),
      );
      yield* PubSub.publishAll(changes, changed);
    }),
    changed: Stream.fromPubSub(changes),
  });
});

export const layer = Layer.effect(LinkStops, make);
