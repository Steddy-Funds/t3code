import type { FireBackgroundOutcome, FireQueueChangedEvent } from "../../native/appIntents";
import type { FireQueueItem, FireQueueTarget, fireTargetStatus } from "./fireQueueModel";

export const BACKGROUND_FIRE_RECONNECT_WINDOW_MS = 6_000;

export type FireBackgroundTargetStatus = ReturnType<typeof fireTargetStatus>;

export interface FireBackgroundSettlementDeps {
  readonly getAppState: () => string | null | undefined;
  readonly wakeConnection: () => void;
  readonly getNetworkState: () => Promise<{ readonly isConnected?: boolean | null }>;
  readonly reloadQueue: () => Promise<ReadonlyArray<FireQueueItem>>;
  readonly getQueuedItem: (itemId: string) => FireQueueItem | undefined;
  readonly getTargetStatus: (pinned?: FireQueueTarget) => FireBackgroundTargetStatus;
  readonly drainQueue: () => void;
  readonly notifySettled: (itemId: string, outcome: FireBackgroundOutcome) => void;
  readonly reconnectWindowMs?: number;
  readonly scheduleTimeout?: (delayMs: number, onTimeout: () => void) => () => void;
}

export interface FireBackgroundSettlementCoordinator {
  readonly onQueueChanged: (event?: FireQueueChangedEvent) => void;
  readonly onTargetsChanged: () => boolean;
  readonly markProcessing: (itemId: string) => void;
  readonly settle: (itemId: string, outcome: FireBackgroundOutcome) => boolean;
  readonly dispose: () => void;
}

interface PendingSettlement {
  phase: "reloading" | "waiting-target" | "processing";
  cancelReconnectTimer: (() => void) | null;
  offlineProbeStarted: boolean;
}

function defaultScheduleTimeout(delayMs: number, onTimeout: () => void): () => void {
  const timer = setTimeout(onTimeout, delayMs);
  return () => clearTimeout(timer);
}

export function createFireBackgroundSettlementCoordinator(
  deps: FireBackgroundSettlementDeps,
): FireBackgroundSettlementCoordinator {
  const reconnectWindowMs = deps.reconnectWindowMs ?? BACKGROUND_FIRE_RECONNECT_WINDOW_MS;
  const scheduleTimeout = deps.scheduleTimeout ?? defaultScheduleTimeout;
  const pending = new Map<string, PendingSettlement>();
  let disposed = false;

  const clearReconnectTimer = (entry: PendingSettlement) => {
    if (entry.cancelReconnectTimer !== null) {
      const cancel = entry.cancelReconnectTimer;
      entry.cancelReconnectTimer = null;
      cancel();
    }
  };

  const settle = (itemId: string, outcome: FireBackgroundOutcome): boolean => {
    if (disposed) return false;
    const entry = pending.get(itemId);
    if (!entry) return false;
    pending.delete(itemId);
    clearReconnectTimer(entry);
    deps.notifySettled(itemId, outcome);
    return true;
  };

  const evaluateWaitingItem = (itemId: string, item: FireQueueItem | undefined): boolean => {
    const entry = pending.get(itemId);
    if (!entry || entry.phase === "processing") return false;
    if (!item) {
      settle(itemId, "queued");
      return false;
    }
    if (item.status === "failed") {
      settle(itemId, "failed");
      return false;
    }
    if (item.status === "transcribing" || item.status === "sending") {
      clearReconnectTimer(entry);
      entry.phase = "processing";
      return false;
    }

    const status = deps.getTargetStatus(item.target);
    if (status === "ready") {
      clearReconnectTimer(entry);
      entry.phase = "waiting-target";
      return true;
    }
    if (status === "unavailable") {
      settle(itemId, "queued");
      return false;
    }

    entry.phase = "waiting-target";
    if (entry.cancelReconnectTimer === null) {
      entry.cancelReconnectTimer = scheduleTimeout(reconnectWindowMs, () => {
        settle(itemId, "queued");
      });
    }
    if (!entry.offlineProbeStarted) {
      entry.offlineProbeStarted = true;
      void Promise.resolve()
        .then(() => deps.getNetworkState())
        .then((networkState) => {
          if (disposed) return;
          const current = pending.get(itemId);
          if (!current || current.phase === "processing") return;
          if (networkState.isConnected !== false) return;
          const latestItem = deps.getQueuedItem(itemId);
          if (latestItem && deps.getTargetStatus(latestItem.target) === "ready") return;
          settle(itemId, "queued");
        })
        .catch(() => undefined);
    }
    return false;
  };

  const onQueueChanged = (event?: FireQueueChangedEvent): void => {
    if (disposed) return;
    const itemId = event?.itemId;
    if (!itemId) {
      void deps
        .reloadQueue()
        .then((items) => {
          if (!disposed && items.some((item) => item.status === "pending")) {
            deps.drainQueue();
          }
        })
        .catch(() => undefined);
      return;
    }

    if (deps.getAppState() !== "active") {
      deps.wakeConnection();
    }

    if (!pending.has(itemId)) {
      pending.set(itemId, {
        phase: "reloading",
        cancelReconnectTimer: null,
        offlineProbeStarted: false,
      });
    }

    void deps
      .reloadQueue()
      .then((items) => {
        if (disposed) return;
        let readyForItem = false;
        if (pending.has(itemId)) {
          const item = items.find((candidate) => candidate.id === itemId);
          readyForItem = evaluateWaitingItem(itemId, item);
        }
        const hasOtherPending = items.some(
          (candidate) => candidate.id !== itemId && candidate.status === "pending",
        );
        if (readyForItem || hasOtherPending) {
          deps.drainQueue();
        }
      })
      .catch(() => {
        settle(itemId, "queued");
      });
  };

  const onTargetsChanged = (): boolean => {
    if (disposed) return false;
    let shouldDrain = false;
    for (const [itemId, entry] of Array.from(pending.entries())) {
      if (entry.phase !== "waiting-target") continue;
      if (evaluateWaitingItem(itemId, deps.getQueuedItem(itemId))) {
        shouldDrain = true;
      }
    }
    if (shouldDrain) {
      deps.drainQueue();
    }
    return shouldDrain;
  };

  const markProcessing = (itemId: string): void => {
    if (disposed) return;
    const entry = pending.get(itemId);
    if (!entry) return;
    clearReconnectTimer(entry);
    entry.phase = "processing";
  };

  const dispose = (): void => {
    disposed = true;
    for (const entry of pending.values()) {
      clearReconnectTimer(entry);
    }
    pending.clear();
  };

  return {
    onQueueChanged,
    onTargetsChanged,
    markProcessing,
    settle,
    dispose,
  };
}
