import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Electron from "electron";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import { LEAVE_MAILBOX_CHANNEL } from "../ipc/channels.ts";

const IDLE_SECONDS = 120;
const HEARTBEAT_MS = 30_000;

export const leaveMailbox = (window: Electron.BrowserWindow) =>
  Effect.callback<void>((resume) => {
    if (window.isDestroyed() || window.webContents.isDestroyed() || window.webContents.isCrashed())
      return resume(Effect.void);
    const contents = window.webContents;
    const ipc = contents.ipc;
    const sent = () => resume(Effect.void);
    ipc.once(LEAVE_MAILBOX_CHANNEL, sent);
    contents.send(LEAVE_MAILBOX_CHANNEL);
    return Effect.sync(() => {
      ipc.removeListener(LEAVE_MAILBOX_CHANNEL, sent);
    });
  }).pipe(Effect.timeoutOption("1 second"), Effect.ignoreCause);

export const watchMailPresence = Effect.fn("desktop.window.watchMailPresence")(function* <E>(
  publish: (active: boolean) => Effect.Effect<void, E>,
) {
  const power = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const events = yield* Queue.unbounded<"load" | "close" | "check">();
  let loaded = false;
  let locked = false;
  let suspended = false;
  let last: { active: boolean; at: number } | undefined;
  const wake = () => Queue.offerUnsafe(events, "check");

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
    const now = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n);
    const idle = yield* power.getSystemIdleTime;
    const active =
      !locked &&
      !suspended &&
      idle < IDLE_SECONDS &&
      (yield* power.getSystemIdleState(IDLE_SECONDS)) !== "locked";
    if (!last || active !== last.active || (active && now - last.at >= HEARTBEAT_MS)) {
      yield* publish(active);
      last = { active, at: now };
    }
    if (locked || suspended) return null;
    if (!active) return 5_000;
    return Math.min(last.at + HEARTBEAT_MS - now, (IDLE_SECONDS - idle) * 1_000);
  });

  let delay: number | null = null;
  yield* Effect.gen(function* () {
    const event =
      delay === null
        ? yield* Queue.take(events)
        : yield* Queue.take(events).pipe(
            Effect.timeoutOption(delay),
            Effect.map(Option.getOrElse(() => "check" as const)),
          );
    if (event !== "check") {
      loaded = event === "load";
      last = undefined;
    }
    delay = loaded ? yield* sample.pipe(Effect.catchCause(() => Effect.succeed(1_000))) : null;
  }).pipe(Effect.forever, Effect.forkScoped);

  return (event: "load" | "close" = "load") => {
    Queue.offerUnsafe(events, event);
  };
});
