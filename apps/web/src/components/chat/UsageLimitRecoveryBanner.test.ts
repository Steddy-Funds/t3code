import { type OrchestrationV2BudgetStop, RunId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const runId = RunId.make("run-1");
const resetAt = new Date(2026, 11, 25, 15, 40).toISOString();

const snoozedUntil = new Date(2026, 11, 28, 9, 0).toISOString();

it.each([
  ["a pause", "paused", false, /^Paused, budget opens around .*15:40$/, true],
  ["a snoozed pause", "paused", false, /^Paused, budget opens around .*15:40$/, true, snoozedUntil],
  ["a pause whose time has come", "paused", true, /^Paused, budget opens soon$/, true],
  ["a stop whose cause is still read", "checking", false, /^Stopped, checking why$/, false],
  ["a stop that stays", "stopped", true, /^Usage limit reached$/, false],
  ["a provider's own limit", undefined, false, /^Usage limit reached$/, true],
] as const)(
  "says what %s means",
  (_name, state, resetPassed, title, canChange, snooze?: string) => {
    const budgetStop: OrchestrationV2BudgetStop | undefined =
      state === undefined ? undefined : state === "paused" ? { state, until: resetAt } : { state };
    const item = usageLimitRecoveryBannerItem({
      runId,
      errorCode: null,
      resetAt,
      stoppedAt: new Date(0).toISOString(),
      settled: false,
      requestPending: false,
      snoozedUntil: snooze ?? null,
      recovery: { runId, resetAt, autoResume: state !== "stopped", snooze: false },
      budgetStop,
      timestampFormat: "24-hour",
      resetPassed,
      displayPassed: resetPassed,
      onChange: () => Promise.resolve(),
    });
    expect(item.title).toMatch(title);
    expect(item.actions != null).toBe(canChange);
  },
);
