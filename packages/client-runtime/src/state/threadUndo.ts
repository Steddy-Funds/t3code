import {
  DEFAULT_PIN_TAG,
  type PinTagDefinition,
  type PinTagSlug,
  pinTagSlugs,
} from "@t3tools/contracts";

// Shared across hook instances so sidebar, header and menu actions invalidate each other.
const currentActions = new Map<string, symbol>();
const listeners = new Set<() => void>();

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  for (const listener of listeners) listener();
}

export function begin(kind: string, threadKey: string) {
  const key = JSON.stringify([kind, threadKey]);
  const token = Symbol();
  currentActions.set(key, token);
  notify();
  const isCurrent = () => currentActions.get(key) === token;
  return {
    isCurrent,
    finish: () => {
      if (isCurrent()) {
        currentActions.delete(key);
        notify();
      }
    },
  };
}

export function invalidate(kind: string, threadKey: string) {
  currentActions.delete(JSON.stringify([kind, threadKey]));
  notify();
}

export type ThreadUndoStep =
  | { readonly action: "unsettle"; readonly restoreUnsettledAt?: string | null }
  | { readonly action: "unsnooze" }
  | {
      readonly action: "pin";
      readonly orderKey?: string;
      readonly pinTags?: ReadonlyArray<PinTagSlug>;
    }
  | { readonly action: "reorderActive"; readonly orderKey: string }
  | { readonly action: "snooze"; readonly snoozedUntil: string };

export type ThreadUndoPlan = readonly [ThreadUndoStep, ...ThreadUndoStep[]];

export function planThreadUndo(
  action: "settle" | "snooze" | "unpin",
  thread?: {
    readonly pinnedAt?: string | null;
    readonly pinOrderKey?: string | null;
    readonly activeOrderKey?: string | null;
    readonly unsettledAt?: string | null;
    readonly snoozedUntil?: string | null;
    readonly source?: { readonly tags?: ReadonlyArray<string> | undefined };
  } | null,
): ThreadUndoPlan {
  if (action === "snooze") return [{ action: "unsnooze" }];
  // The class from before the change: unpin and settle strip it on the server.
  const pinClass =
    thread == null ? undefined : pinTagSlugs({ ...thread, tags: thread.source?.tags })[0];
  const pin: ThreadUndoStep = {
    action: "pin",
    ...(thread?.pinOrderKey != null ? { orderKey: thread.pinOrderKey } : {}),
    ...(pinClass === undefined ? {} : { pinTags: pinClass === DEFAULT_PIN_TAG ? [] : [pinClass] }),
  };
  // Pinning clears snooze on the server; restore it after restoring pin placement.
  const snooze =
    thread?.snoozedUntil != null
      ? [{ action: "snooze" as const, snoozedUntil: thread.snoozedUntil }]
      : [];
  if (action === "unpin") return [pin, ...snooze];
  // Settling clears a manual active position; pinned threads are placed by their pin instead.
  const placement: ThreadUndoStep[] =
    thread?.pinnedAt != null
      ? [pin]
      : thread?.activeOrderKey != null
        ? [{ action: "reorderActive", orderKey: thread.activeOrderKey }]
        : [];
  const unsettle: ThreadUndoStep =
    thread == null
      ? { action: "unsettle" }
      : { action: "unsettle", restoreUnsettledAt: thread.unsettledAt ?? null };
  return [unsettle, ...placement, ...snooze];
}

/**
 * What an undo `pin` step sends. A thread pinned again meanwhile (on another device) keeps the
 * class it has now: the step sends no class, which the server reads as keep.
 */
export function pinUndoInput(
  step: Extract<ThreadUndoStep, { readonly action: "pin" }>,
  current: { readonly pinnedAt?: string | null } | null | undefined,
): { readonly orderKey?: string; readonly pinTags?: ReadonlyArray<PinTagSlug> } {
  return {
    ...(step.orderKey === undefined ? {} : { orderKey: step.orderKey }),
    ...(step.pinTags === undefined || current?.pinnedAt != null ? {} : { pinTags: step.pinTags }),
  };
}

/**
 * The class an undo pins the thread back into, as its catalog reads it, so the list can show it;
 * null if still pinned. A class the catalog no longer has reads as plain Pin.
 */
export function pinUndoRevealedClass(
  step: Extract<ThreadUndoStep, { readonly action: "pin" }>,
  current: { readonly pinnedAt?: string | null } | null | undefined,
  catalog: ReadonlyArray<PinTagDefinition> | null,
): PinTagSlug | null {
  if (current?.pinnedAt != null) return null;
  const slug = step.pinTags?.[0];
  return slug !== undefined && catalog?.some((definition) => definition.slug === slug)
    ? slug
    : DEFAULT_PIN_TAG;
}

/**
 * True when a step cancelled a change that was still waiting to sync. The server never applied
 * it, so the rest of the plan has nothing to restore and would fail against the offline host.
 */
export function cancelledOnDevice(value: unknown): boolean {
  return typeof value === "object" && value !== null && "cancelledOnDevice" in value;
}

export async function executeThreadUndo<Result>(
  plan: ThreadUndoPlan,
  execute: (step: ThreadUndoStep) => Promise<Result>,
  succeeded: (result: Result) => boolean,
): Promise<Result> {
  let result = await execute(plan[0]);
  for (const step of plan.slice(1)) {
    if (!succeeded(result)) return result;
    // A snooze can expire before Undo runs, and the server rejects an expired restore.
    // @effect-diagnostics-next-line globalDate:off
    if (step.action === "snooze" && Date.parse(step.snoozedUntil) <= Date.now()) continue;
    result = await execute(step);
  }
  return result;
}
