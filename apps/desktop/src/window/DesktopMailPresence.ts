import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";

const IDLE_SECONDS = 120;
const HEARTBEAT_MS = 30_000;

export const watchMailPresence = Effect.fn("desktop.window.watchMailPresence")(function* (
  publish: (active: boolean) => Effect.Effect<void>,
) {
  const power = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const events = yield* Queue.sliding<void>(1);
  let loaded = false;
  let locked = false;
  let suspended = false;
  let last: { active: boolean; at: number } | undefined;
  const wake = () => {
    if (loaded) Queue.offerUnsafe(events, undefined);
  };

  yield* power.onSimpleEvent("lock-screen", () => {
    locked = true;
    wake();
  });
  yield* power.onSimpleEvent("unlock-screen", () => {
    locked = false;
    wake();
  });
  yield* power.onSimpleEvent("suspend", () => {
    suspended = true;
    wake();
  });
  yield* power.onSimpleEvent("resume", () => {
    suspended = false;
    wake();
  });

  const sample = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const idle = yield* power.getSystemIdleTime;
    const active =
      !locked &&
      !suspended &&
      idle < IDLE_SECONDS &&
      (yield* power.getSystemIdleState(IDLE_SECONDS)) !== "locked";
    if (!last || active !== last.active || now - last.at >= HEARTBEAT_MS) {
      last = { active, at: now };
      yield* publish(active);
    }
    const heartbeat = last.at + HEARTBEAT_MS - now;
    const nextCheck = active ? (IDLE_SECONDS - idle) * 1_000 : 5_000;
    const delay = locked || suspended ? heartbeat : Math.min(heartbeat, nextCheck);
    yield* Queue.take(events).pipe(Effect.timeoutOption(delay));
  });
  yield* Queue.take(events).pipe(Effect.andThen(Effect.forever(sample)), Effect.forkScoped);

  return () => {
    loaded = true;
    last = undefined;
    wake();
  };
});
