import type { OrchestrationV2ThreadShell, ThreadBudgetAlerts } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface ThreadBudgetAlert {
  readonly kind: keyof ThreadBudgetAlerts;
  readonly key: string;
  readonly at: DateTime.Utc;
}

const KINDS = ["stopped", "late", "over"] as const;

export const unseenBudgetAlert = ({
  budget,
  lastVisitedAt,
  settledOverride,
}: Pick<
  OrchestrationV2ThreadShell,
  "budget" | "lastVisitedAt" | "settledOverride"
>): ThreadBudgetAlert | null => {
  if (budget?.alerts === undefined || settledOverride === "settled") return null;
  const { alerts } = budget;
  const newest = KINDS.flatMap((kind) => {
    const alert = alerts[kind];
    return alert === undefined ? [] : [{ kind, ...alert }];
  }).reduce<ThreadBudgetAlert | null>(
    (latest, alert) =>
      latest === null || DateTime.isGreaterThan(alert.at, latest.at) ? alert : latest,
    null,
  );
  if (newest === null) return null;
  const isSeen = lastVisitedAt != null && DateTime.isGreaterThanOrEqualTo(lastVisitedAt, newest.at);
  return isSeen ? null : newest;
};

export const hasResultSince = (
  { at }: ThreadBudgetAlert,
  latestRunCompletedAt: DateTime.Utc | null | undefined,
): boolean => latestRunCompletedAt != null && DateTime.isGreaterThan(latestRunCompletedAt, at);
