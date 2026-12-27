import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { FireDelivery, ScopedThreadRef, ThreadId } from "@t3tools/contracts";

export interface FireResultNotice {
  readonly key: string;
  readonly origin: ScopedThreadRef;
  readonly delivery: FireDelivery;
}

export function nextFireResult(
  threads: readonly Pick<EnvironmentThreadShell, "environmentId" | "source">[],
  local: (id: ThreadId) => boolean,
  seen: ReadonlySet<string>,
) {
  let next: FireResultNotice | null = null;
  for (const { source, environmentId } of threads) {
    if (
      !source.fired?.deliveries.length ||
      source.archivedAt ||
      source.deletedAt ||
      !local(source.id)
    )
      continue;
    const origin = { environmentId, threadId: source.id };
    for (const delivery of source.fired.deliveries) {
      if (delivery.state !== "sent" && delivery.state !== "failed") continue;
      const key = JSON.stringify([environmentId, source.id, delivery.id, delivery.state]);
      if (seen.has(key) || (next && next.delivery.at <= delivery.at)) continue;
      next = { key, origin, delivery };
    }
  }
  return next;
}

const STORAGE_KEY = "t3:fire:shown-deliveries";
const shown = new Map<string, number>();

export function seenFireResults(now: number): ReadonlySet<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (saved && typeof saved === "object") {
      for (const [key, at] of Object.entries(saved)) if (typeof at === "number") shown.set(key, at);
    }
  } catch {}
  for (const [key, at] of shown) if (now - at >= 86_400_000) shown.delete(key);
  return new Set(shown.keys());
}

export function rememberFireResult(key: string) {
  shown.set(key, Date.now());
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(shown)));
  } catch {}
}
