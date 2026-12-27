import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { FireBackgroundOutcome } from "../../native/appIntents";
import {
  BACKGROUND_FIRE_RECONNECT_WINDOW_MS,
  createFireBackgroundSettlementCoordinator,
  fireDeliverySettlementOutcome,
  type FireBackgroundTargetStatus,
} from "./fireBackgroundSettlement";
import type { FireQueueItem } from "./fireQueueModel";

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ScheduledTimer {
  readonly delayMs: number;
  readonly onTimeout: () => void;
  cancelled: boolean;
  fired: boolean;
}

function makeVoiceItem(id: string, overrides: Partial<FireQueueItem> = {}): FireQueueItem {
  return {
    id,
    commandId: `fire:${id}`,
    threadId: `thread:${id}`,
    messageId: `message:${id}`,
    firedAt: "2026-01-01T00:00:00Z",
    source: "voice-note",
    status: "pending",
    audioFileName: `${id}.m4a`,
    durationMs: 14_000,
    ...overrides,
  };
}

function makeHarness(initial?: {
  readonly appState?: string;
  readonly targetStatus?: FireBackgroundTargetStatus;
  readonly items?: ReadonlyArray<FireQueueItem>;
}) {
  let appState = initial?.appState ?? "background";
  let targetStatus: FireBackgroundTargetStatus = initial?.targetStatus ?? "ready";
  let items: ReadonlyArray<FireQueueItem> = initial?.items ?? [];

  let wakeCalls = 0;
  let drainCalls = 0;
  const settled: Array<{ readonly itemId: string; readonly outcome: FireBackgroundOutcome }> = [];
  const reloadDeferreds: Array<Deferred<ReadonlyArray<FireQueueItem>>> = [];
  const networkDeferreds: Array<Deferred<{ readonly isConnected?: boolean | null }>> = [];
  const timers: Array<ScheduledTimer> = [];

  const coordinator = createFireBackgroundSettlementCoordinator({
    getAppState: () => appState,
    wakeConnection: () => {
      wakeCalls += 1;
    },
    getNetworkState: () => {
      const deferred = makeDeferred<{ readonly isConnected?: boolean | null }>();
      networkDeferreds.push(deferred);
      return deferred.promise;
    },
    reloadQueue: () => {
      const deferred = makeDeferred<ReadonlyArray<FireQueueItem>>();
      reloadDeferreds.push(deferred);
      return deferred.promise;
    },
    getQueuedItem: (itemId) => items.find((item) => item.id === itemId),
    getTargetStatus: () => targetStatus,
    drainQueue: () => {
      drainCalls += 1;
    },
    notifySettled: (itemId, outcome) => {
      settled.push({ itemId, outcome });
    },
    scheduleTimeout: (delayMs, onTimeout) => {
      const entry: ScheduledTimer = { delayMs, onTimeout, cancelled: false, fired: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
  });

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  return {
    coordinator,
    settled,
    reloadDeferreds,
    networkDeferreds,
    timers,
    get wakeCalls() {
      return wakeCalls;
    },
    get drainCalls() {
      return drainCalls;
    },
    setAppState(next: string) {
      appState = next;
    },
    setTargetStatus(next: FireBackgroundTargetStatus) {
      targetStatus = next;
    },
    setItems(next: ReadonlyArray<FireQueueItem>) {
      items = next;
    },
    firePendingTimers() {
      for (const timer of timers) {
        if (!timer.cancelled && !timer.fired) {
          timer.fired = true;
          timer.onTimeout();
        }
      }
    },
    flushMicrotasks,
  };
}

describe("fireDeliverySettlementOutcome", () => {
  it("settles sent only for fire.send and queued for local scratch outbox enqueue", () => {
    const environmentId = EnvironmentId.make("env-1");
    expect(fireDeliverySettlementOutcome({ environmentId, method: "fire.send" })).toBe("sent");
    expect(fireDeliverySettlementOutcome({ environmentId, method: "scratch" })).toBe("queued");
  });
});

describe("createFireBackgroundSettlementCoordinator", () => {
  it("wakes background connections, drains when ready, and settles sent/failed/queued/cancelled once", async () => {
    const sentItem = makeVoiceItem("item-sent");
    const failedItem = makeVoiceItem("item-failed");
    const queuedItem = makeVoiceItem("item-queued");
    const cancelledItem = makeVoiceItem("item-cancelled");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "ready",
      items: [sentItem],
    });

    harness.coordinator.onQueueChanged({ itemId: sentItem.id });
    expect(harness.wakeCalls).toBe(1);
    harness.reloadDeferreds[0]!.resolve([sentItem]);
    await harness.flushMicrotasks();

    expect(harness.drainCalls).toBe(1);
    expect(harness.timers).toHaveLength(0);

    harness.coordinator.markProcessing(sentItem.id);
    expect(harness.coordinator.settle(sentItem.id, "sent")).toBe(true);
    expect(harness.coordinator.settle(sentItem.id, "queued")).toBe(false);

    harness.setAppState("active");
    harness.setItems([failedItem, queuedItem, cancelledItem]);
    harness.coordinator.onQueueChanged({ itemId: failedItem.id });
    harness.coordinator.onQueueChanged({ itemId: queuedItem.id });
    harness.coordinator.onQueueChanged({ itemId: cancelledItem.id });
    expect(harness.wakeCalls).toBe(1);

    harness.reloadDeferreds[1]!.resolve([failedItem, queuedItem, cancelledItem]);
    harness.reloadDeferreds[2]!.resolve([failedItem, queuedItem, cancelledItem]);
    harness.reloadDeferreds[3]!.resolve([failedItem, queuedItem, cancelledItem]);
    await harness.flushMicrotasks();

    harness.coordinator.settle(failedItem.id, "failed");
    harness.coordinator.settle(queuedItem.id, "queued");
    harness.coordinator.settle(cancelledItem.id, "cancelled");

    expect(harness.settled).toEqual([
      { itemId: "item-sent", outcome: "sent" },
      { itemId: "item-failed", outcome: "failed" },
      { itemId: "item-queued", outcome: "queued" },
      { itemId: "item-cancelled", outcome: "cancelled" },
    ]);
  });

  it("fast-settles cancelled when the notified item is missing from the reloaded disk queue", async () => {
    const harness = makeHarness({ appState: "background", targetStatus: "ready", items: [] });

    harness.coordinator.onQueueChanged({ itemId: "missing-item" });
    harness.reloadDeferreds[0]!.resolve([]);
    await harness.flushMicrotasks();

    expect(harness.settled).toEqual([{ itemId: "missing-item", outcome: "cancelled" }]);
    expect(harness.drainCalls).toBe(0);
    expect(harness.timers).toHaveLength(0);
  });

  it("replays cached terminal outcomes when onQueueChanged arrives after overlapping delivery", async () => {
    const harness = makeHarness({ appState: "background", targetStatus: "ready", items: [] });

    expect(harness.coordinator.settle("already-sent", "sent")).toBe(false);
    expect(harness.coordinator.settle("already-failed", "failed")).toBe(false);
    expect(harness.coordinator.settle("already-cancelled", "cancelled")).toBe(false);
    expect(harness.settled).toEqual([]);

    harness.coordinator.onQueueChanged({ itemId: "already-sent" });
    harness.coordinator.onQueueChanged({ itemId: "already-failed" });
    harness.coordinator.onQueueChanged({ itemId: "already-cancelled" });

    expect(harness.settled).toEqual([
      { itemId: "already-sent", outcome: "sent" },
      { itemId: "already-failed", outcome: "failed" },
      { itemId: "already-cancelled", outcome: "cancelled" },
    ]);
    expect(harness.reloadDeferreds).toHaveLength(0);

    for (let index = 0; index < 33; index += 1) {
      harness.coordinator.settle(`cached-${index}`, "sent");
    }
    harness.coordinator.onQueueChanged({ itemId: "cached-0" });
    expect(harness.reloadDeferreds).toHaveLength(1);
    harness.reloadDeferreds[0]!.resolve([]);
    await harness.flushMicrotasks();
    expect(harness.settled.at(-1)).toEqual({ itemId: "cached-0", outcome: "cancelled" });

    harness.coordinator.onQueueChanged({ itemId: "cached-32" });
    expect(harness.settled.at(-1)).toEqual({ itemId: "cached-32", outcome: "sent" });
  });

  it("waits for reconnect after a stale-socket transient failure and settles sent on retry", async () => {
    const item = makeVoiceItem("stale-socket-item");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "ready",
      items: [item],
    });

    harness.coordinator.onQueueChanged({ itemId: item.id });
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();
    expect(harness.drainCalls).toBe(1);

    harness.coordinator.markProcessing(item.id);
    harness.setTargetStatus("offline");
    harness.coordinator.requeue(item.id);

    expect(harness.settled).toEqual([]);
    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]!.delayMs).toBe(BACKGROUND_FIRE_RECONNECT_WINDOW_MS);
    expect(harness.networkDeferreds).toHaveLength(1);

    harness.networkDeferreds[0]!.resolve({ isConnected: true });
    await harness.flushMicrotasks();
    expect(harness.settled).toEqual([]);

    harness.setTargetStatus("loading");
    expect(harness.coordinator.onTargetsChanged()).toBe(false);
    expect(harness.timers).toHaveLength(1);

    harness.setTargetStatus("ready");
    expect(harness.coordinator.onTargetsChanged()).toBe(true);
    expect(harness.timers[0]!.cancelled).toBe(true);
    expect(harness.drainCalls).toBe(2);

    harness.coordinator.markProcessing(item.id);
    harness.coordinator.settle(item.id, "sent");
    expect(harness.settled).toEqual([{ itemId: "stale-socket-item", outcome: "sent" }]);
  });

  it("settles queued immediately on requeue when target is ready, unavailable, or reconnect budget is exhausted", async () => {
    const readyFail = makeVoiceItem("ready-fail");
    const unavailableFail = makeVoiceItem("unavailable-fail");
    const budgetFail = makeVoiceItem("budget-fail");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "ready",
      items: [readyFail, unavailableFail, budgetFail],
    });

    harness.coordinator.onQueueChanged({ itemId: readyFail.id });
    harness.reloadDeferreds[0]!.resolve([readyFail, unavailableFail, budgetFail]);
    await harness.flushMicrotasks();
    harness.coordinator.markProcessing(readyFail.id);
    harness.coordinator.requeue(readyFail.id);
    expect(harness.settled).toEqual([{ itemId: "ready-fail", outcome: "queued" }]);

    harness.coordinator.onQueueChanged({ itemId: unavailableFail.id });
    harness.reloadDeferreds[1]!.resolve([unavailableFail, budgetFail]);
    await harness.flushMicrotasks();
    harness.coordinator.markProcessing(unavailableFail.id);
    harness.setTargetStatus("unavailable");
    harness.coordinator.requeue(unavailableFail.id);
    expect(harness.settled.at(-1)).toEqual({ itemId: "unavailable-fail", outcome: "queued" });

    harness.setTargetStatus("offline");
    harness.coordinator.onQueueChanged({ itemId: budgetFail.id });
    harness.reloadDeferreds[2]!.resolve([budgetFail]);
    await harness.flushMicrotasks();
    harness.networkDeferreds[0]!.resolve({ isConnected: true });
    await harness.flushMicrotasks();

    harness.setTargetStatus("ready");
    harness.coordinator.onTargetsChanged();
    harness.coordinator.markProcessing(budgetFail.id);
    harness.setTargetStatus("offline");
    harness.coordinator.requeue(budgetFail.id);

    expect(harness.settled.at(-1)).toEqual({ itemId: "budget-fail", outcome: "queued" });
    expect(harness.timers).toHaveLength(1);
  });

  it("fast-settles queued when fire targets are unavailable", async () => {
    const item = makeVoiceItem("unavailable-item");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "unavailable",
      items: [item],
    });

    harness.coordinator.onQueueChanged({ itemId: item.id });
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();

    expect(harness.settled).toEqual([{ itemId: "unavailable-item", outcome: "queued" }]);
    expect(harness.drainCalls).toBe(0);
    expect(harness.timers).toHaveLength(0);
    expect(harness.networkDeferreds).toHaveLength(0);
  });

  it("fast-settles queued when targets are offline and network state reports disconnected", async () => {
    const item = makeVoiceItem("offline-item");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "offline",
      items: [item],
    });

    harness.coordinator.onQueueChanged({ itemId: item.id });
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();

    expect(harness.settled).toEqual([]);
    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]!.delayMs).toBe(BACKGROUND_FIRE_RECONNECT_WINDOW_MS);
    expect(harness.networkDeferreds).toHaveLength(1);

    harness.networkDeferreds[0]!.resolve({ isConnected: false });
    await harness.flushMicrotasks();

    expect(harness.settled).toEqual([{ itemId: "offline-item", outcome: "queued" }]);
    expect(harness.timers[0]!.cancelled).toBe(true);
  });

  it("waits for reconnect when online, cancels reconnect timeout once ready, and settles sent", async () => {
    const item = makeVoiceItem("reconnect-item");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "offline",
      items: [item],
    });

    harness.coordinator.onQueueChanged({ itemId: item.id });
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();

    harness.networkDeferreds[0]!.resolve({ isConnected: true });
    await harness.flushMicrotasks();

    expect(harness.settled).toEqual([]);
    expect(harness.drainCalls).toBe(0);
    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]!.cancelled).toBe(false);

    harness.setTargetStatus("loading");
    expect(harness.coordinator.onTargetsChanged()).toBe(false);
    expect(harness.timers).toHaveLength(1);

    harness.setTargetStatus("ready");
    expect(harness.coordinator.onTargetsChanged()).toBe(true);
    expect(harness.timers[0]!.cancelled).toBe(true);
    expect(harness.drainCalls).toBe(1);

    harness.coordinator.markProcessing(item.id);
    harness.firePendingTimers();
    expect(harness.settled).toEqual([]);

    harness.coordinator.settle(item.id, "sent");
    expect(harness.settled).toEqual([{ itemId: "reconnect-item", outcome: "sent" }]);
  });

  it("settles queued when the reconnect window expires without reaching a ready target", async () => {
    const item = makeVoiceItem("timeout-item");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "loading",
      items: [item],
    });

    harness.coordinator.onQueueChanged({ itemId: item.id });
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();

    harness.networkDeferreds[0]!.resolve({ isConnected: true });
    await harness.flushMicrotasks();
    expect(harness.settled).toEqual([]);

    harness.firePendingTimers();
    expect(harness.settled).toEqual([{ itemId: "timeout-item", outcome: "queued" }]);
  });

  it("settles pending entries as queued on dispose, cancels timers, and ignores later events", async () => {
    const item = makeVoiceItem("disposed-item");
    const harness = makeHarness({
      appState: "background",
      targetStatus: "offline",
      items: [item],
    });

    harness.coordinator.onQueueChanged({ itemId: item.id });
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();

    expect(harness.timers).toHaveLength(1);
    harness.coordinator.dispose();
    expect(harness.timers[0]!.cancelled).toBe(true);
    expect(harness.settled).toEqual([{ itemId: "disposed-item", outcome: "queued" }]);

    harness.networkDeferreds[0]!.resolve({ isConnected: false });
    harness.firePendingTimers();
    harness.coordinator.settle(item.id, "sent");
    await harness.flushMicrotasks();

    expect(harness.settled).toEqual([{ itemId: "disposed-item", outcome: "queued" }]);
  });

  it("still reloads and drains when onQueueChanged arrives without an itemId", async () => {
    const item = makeVoiceItem("legacy-item");
    const harness = makeHarness({ appState: "background", targetStatus: "ready", items: [item] });

    harness.coordinator.onQueueChanged();
    expect(harness.wakeCalls).toBe(0);
    harness.reloadDeferreds[0]!.resolve([item]);
    await harness.flushMicrotasks();

    expect(harness.drainCalls).toBe(1);
    expect(harness.settled).toEqual([]);
  });
});
