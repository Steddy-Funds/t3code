import type { ThreadId } from "@t3tools/contracts";

const ORIGIN_KEY = "t3:fire:origin-threads";

function localThreads() {
  const times = new Map<string, number>();
  try {
    const value: unknown = JSON.parse(localStorage.getItem(ORIGIN_KEY) ?? "{}");
    if (value && typeof value === "object") {
      const since = Date.now() - 24 * 60 * 60_000;
      for (const [id, time] of Object.entries(value)) {
        if (typeof time === "number" && time >= since) times.set(id, time);
      }
    }
  } catch {
    return times;
  }
  return times;
}

export function isLocallyFiredThread(threadId: ThreadId) {
  return localThreads().has(threadId);
}

export function markLocallyFiredThread(threadId: ThreadId) {
  const times = localThreads();
  times.set(threadId, Date.now());
  try {
    localStorage.setItem(ORIGIN_KEY, JSON.stringify(Object.fromEntries(times)));
  } catch {
    return;
  }
}
