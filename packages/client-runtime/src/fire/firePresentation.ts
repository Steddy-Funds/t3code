import type {
  FireDelivery,
  FireMoveInput,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadPlace,
} from "@t3tools/contracts";
import { msg, type M } from "gt-i18n";

export interface FireDestination {
  readonly id: string;
  readonly label: string;
  readonly open: FireDelivery["to"] | null;
  readonly movable: FireDelivery | null;
}

export function fireMoveRequest(origin: ScopedThreadRef, delivery: FireDelivery, to: ThreadPlace) {
  const input: FireMoveInput = {
    firedThreadId: origin.threadId,
    deliveryId: delivery.id,
    to: { environmentId: to.environmentId, threadId: to.threadId },
  };
  return { environmentId: origin.environmentId, input };
}

export function fireDestinations(deliveries: ReadonlyArray<FireDelivery>, m: M): FireDestination[] {
  const movedTo = new Set(
    deliveries.flatMap((delivery) =>
      delivery.state === "moved" && delivery.movedTo ? [delivery.movedTo] : [],
    ),
  );
  const rows: FireDestination[] = [];
  for (const delivery of deliveries) {
    const { id, to, state, started } = delivery;
    const title = to.title || m(msg("Untitled thread"));
    if (state === "moved") {
      if (delivery.leftRunning) {
        rows.push({ id, label: m(msg`${{ title }} is still running`), open: to, movable: null });
      } else if (!deliveries.some((other) => other.id === delivery.movedTo)) {
        rows.push({ id, label: m(msg`Moved from ${{ title }}`), open: null, movable: null });
      }
      continue;
    }
    const label =
      state === "failed"
        ? m(msg`Not delivered to ${{ title }}`)
        : state === "held"
          ? m(msg`Waiting for ${{ title }}`)
          : state === null
            ? m(msg`Delivery status unknown for ${{ title }}`)
            : movedTo.has(id)
              ? m(msg`Moved to ${{ title }}`)
              : started
                ? m(msg`Started ${{ title }}`)
                : m(msg`Added to ${{ title }}`);
    rows.push({
      id,
      label,
      open: state === "failed" ? null : to,
      movable:
        (state === "sent" || state === "failed") && delivery.candidates?.length ? delivery : null,
    });
  }
  return rows;
}

type RoutingThread = Pick<
  OrchestrationV2ThreadShell,
  "status" | "lastError" | "pendingRuntimeRequest" | "latestRunCompletedAt"
>;

export function awaitingFireDelivery(thread: RoutingThread): boolean {
  return (
    !thread.pendingRuntimeRequest &&
    !thread.lastError &&
    (thread.status === "queued" ||
      thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting" ||
      (thread.status === "idle" && !thread.latestRunCompletedAt))
  );
}

export function fireAttention(
  thread: RoutingThread & Pick<OrchestrationV2ThreadShell, "fired">,
): "stuck" | "waiting" | null {
  if (!thread.fired) return null;
  const { deliveries } = thread.fired;
  if (
    thread.pendingRuntimeRequest ||
    thread.lastError ||
    thread.status === "failed" ||
    deliveries.some(({ state }) => state === "failed") ||
    (!deliveries.length && !awaitingFireDelivery(thread))
  )
    return "stuck";
  return deliveries.some(({ state }) => state === "held") ? "waiting" : null;
}

export function fireRoutingStatus(thread: RoutingThread, m: M): string {
  if (thread.pendingRuntimeRequest) return m(msg("Needs your input"));
  if (awaitingFireDelivery(thread)) return m(msg("Finding a thread…"));
  return thread.lastError || m(msg("Not delivered"));
}
