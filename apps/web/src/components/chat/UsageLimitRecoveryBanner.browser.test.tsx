import { type OrchestrationV2BudgetStop, RunId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { fakeTimers, render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { useUsageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const runId = RunId.make("run-1");
const HOUR_MS = 3_600_000;
const NOW_MS = Date.parse("2026-12-25T12:00:00.000Z");

function Banner(props: { budgetStop: OrchestrationV2BudgetStop | undefined; resetAt: string }) {
  const item = useUsageLimitRecoveryBannerItem({
    runId,
    errorCode: null,
    resetAt: props.resetAt,
    stoppedAt: new Date(0).toISOString(),
    settled: false,
    requestPending: false,
    snoozedUntil: null,
    recovery: { runId, resetAt: props.resetAt, autoResume: true, snooze: false },
    budgetStop: props.budgetStop,
    timestampFormat: "24-hour",
    onChange: async () => {},
  });
  return <ComposerBannerStack items={item === null ? [] : [item]} />;
}

it.each([
  [
    "a pause",
    "paused",
    1,
    /Paused: the gateway's budget is used up.*Goes on by itself around .*\d\d:\d\d/s,
    true,
  ],
  ["a pause whose time has come", "paused", -1, /Goes on by itself soon/, true],
  ["a stop whose cause is still read", "checking", 1, /Stopped, checking why/, false],
  [
    "a stop that stays",
    "stopped",
    -30,
    /Stopped: the gateway's budget was used up.*Send a message to go on/s,
    false,
  ],
  ["a provider's own limit", undefined, 1, /Usage limit reached.*Resumes/s, true],
] as const)("says what %s means", async (_name, state, inHours, words, canChange) => {
  using _timers = fakeTimers({ now: NOW_MS, shouldAdvanceTime: true });
  const resetAt = new Date(NOW_MS + inHours * HOUR_MS).toISOString();
  const budgetStop =
    state === undefined ? undefined : state === "paused" ? { state, until: resetAt } : { state };
  await using screen = await render(<Banner budgetStop={budgetStop} resetAt={resetAt} />);
  await expect.poll(() => screen.container.textContent).toMatch(words);
  expect(screen.container.textContent?.includes("Cancel auto-resume")).toBe(canChange);
  if (state !== undefined) expect(screen.container.textContent).not.toMatch(/limit reached/);
});
