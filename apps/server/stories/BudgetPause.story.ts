import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, type ThreadId } from "@t3tools/contracts";

import type { RefusalCause } from "../src/gatewayBudget/GatewayKeyBudget.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const MINUTE_MS = 60_000;
const refusedByCodex = {
  message: "You've hit your usage limit.",
  class: "usage_limit",
  resetInMs: 30 * MINUTE_MS,
} as const;
const ourBudget: RefusalCause = { by: "keyBudget", opensAt: 30 * MINUTE_MS };

const budgetStory = (name: string, gatewayCause: () => RefusalCause = () => ourBudget) =>
  Story.make({ name, continueThreadsAfterServerUpdate: false, gatewayCause });

const delegated = (parent: ThreadId, child: ThreadId) => [
  ...Story.runningTurn(parent, "Delegate the work"),
  Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
  ...Story.turnStarts(child),
  Story.emit(Provider.turnCompleted(parent)),
];

const isOpenFor = (parent: ThreadId, index = 0) =>
  Story.projection(parent, (p) => {
    assert.isDefined(p.subagents[index]);
    assert.isNull(p.subagents[index].result);
    assert.isNull(p.subagents[index].completedAt);
  });

const goesOnAndReports = (parent: ThreadId, child: ThreadId, result: string) => [
  ...Story.turnStarts(child, "Continue where you left off."),
  Story.emit(Provider.assistantMessage(child, result)),
  Story.emit(Provider.turnCompleted(child)),
  ...Story.turnStarts(parent, new RegExp(result)),
  Story.emit(Provider.turnCompleted(parent)),
];

describe("Spec: a thread stopped by the gateway key's budget", () => {
  const parent = Thread.ref("budget-parent");
  const child = Thread.ref("budget-child");

  it.effect("goes on by itself, and its parent hears the result alone", () =>
    budgetStory("budget-goes-on")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.projection(child, (p) => {
        const failure = p.turnItems.find((item) => item.type === "error")?.failure;
        assert.equal(failure?.outage, "key_budget");
        assert.isTrue(p.thread.limitRecovery?.autoResume);
      }),
      isOpenFor(parent),
      Story.advance("29 minutes"),
      Story.runs(child, ["failed"]),
      Story.advance("2 minutes"),
      goesOnAndReports(parent, child, "WORK_DONE"),
      Story.runs(child, ["failed", "completed"]),
      Story.runs(parent, ["completed", "completed"]),
      Story.projection(parent, (p) => assert.equal(p.subagents[0]?.status, "completed")),
    ),
  );

  it.effect("carries its follow-up task on instead of opening another", () =>
    budgetStory("budget-follow-up")(
      delegated(parent, child),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /WORK_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(
        Thread.send(child, "One more piece", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parent,
        }),
      ),
      Story.turnStarts(child, /One more piece/),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      isOpenFor(parent, 1),
      Story.advance("31 minutes"),
      goesOnAndReports(parent, child, "PIECE_DONE"),
      Story.projection(parent, (p) =>
        assert.deepEqual(
          p.subagents.map((task) => task.status),
          ["completed", "completed"],
        ),
      ),
    ),
  );

  it.effect("stays paused with a message in its queue, and reads it after going on", () =>
    budgetStory("budget-queued-message")(
      delegated(parent, child),
      Story.when(Thread.queue(child, "Check one more case")),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      isOpenFor(parent),
      Story.advance("31 minutes"),
      Story.turnStarts(child, "Continue where you left off."),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /Check one more case/),
      isOpenFor(parent),
    ),
  );

  it.effect("is still paused after a server restart", () =>
    budgetStory("budget-restart")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.advance("10 minutes"),
      Story.reconcile("startup"),
      isOpenFor(parent),
      Story.runs(parent, ["completed"]),
      Story.advance("21 minutes"),
      goesOnAndReports(parent, child, "WORK_DONE"),
      Story.runs(child, ["failed", "completed"]),
    ),
  );

  it.effect.each([
    ["was off", [Story.advanceAsleep("2 days"), Story.reconcile("startup")]],
    ["slept", [Story.advance("2 days")]],
  ] as const)(
    "is told as failed, and starts nothing, after the server %s for two days",
    ([, away]) =>
      budgetStory("budget-two-days")(
        delegated(parent, child),
        Story.emit(Provider.turnFailed(child, refusedByCodex)),
        isOpenFor(parent),
        ...away,
        Story.turnStarts(parent, /usage limit/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 hour"),
        Story.runs(child, ["failed"]),
        Story.runs(parent, ["completed", "completed"]),
      ),
  );

  it.effect("is told as failed once somebody stops it", () =>
    budgetStory("budget-stopped")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      isOpenFor(parent),
      Story.when(Thread.stop(child)),
      Story.turnStarts(parent, /usage limit/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("31 minutes"),
      Story.runs(child, ["failed"]),
    ),
  );

  it.effect("is told as failed once somebody moves it to another model", () =>
    budgetStory("budget-moved")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      isOpenFor(parent),
      Story.when(
        Thread.setModel(child, {
          instanceId: ProviderInstanceId.make("codex"),
          model: "another-model",
        }),
      ),
      Story.turnStarts(parent, /usage limit/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("31 minutes"),
      Story.runs(child, ["failed"]),
    ),
  );

  it.effect("goes on once when the budget is still closed at the first time given", () => {
    let opensAt = 30 * MINUTE_MS;
    return budgetStory("budget-closed-again", () => ({ by: "keyBudget", opensAt }))(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.advance("31 minutes"),
      Story.turnStarts(child, "Continue where you left off."),
      Story.projection(child, () => {
        opensAt = 90 * MINUTE_MS;
      }),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      isOpenFor(parent),
      Story.advance("58 minutes"),
      Story.runs(child, ["failed", "failed"]),
      isOpenFor(parent),
      Story.advance("2 minutes"),
      goesOnAndReports(parent, child, "WORK_DONE"),
      Story.runs(child, ["failed", "failed", "completed"]),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect.each([
    ["used-up logins", { by: "usedUpLogins", opensAt: 30 * MINUTE_MS, vendor: "codex" }],
    ["no reason the gateway knows", { by: "unknown" }],
  ] as const)("leaves a stop for %s to its parent", ([, cause]) =>
    budgetStory("budget-other-cause", () => cause)(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.turnStarts(parent, /usage limit/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("31 minutes"),
      Story.runs(child, ["failed"]),
    ),
  );

  it.effect("waits with an unread cause, and pauses once the gateway names the budget", () => {
    let cause: RefusalCause = { by: "unread" };
    return budgetStory("budget-read-later", () => cause)(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.advance("4 minutes"),
      isOpenFor(parent),
      Story.projection(child, (p) => {
        assert.notEqual(p.thread.limitRecovery?.autoResume, true);
        cause = ourBudget;
      }),
      Story.advance("1 minute"),
      isOpenFor(parent),
      Story.projection(child, (p) => assert.isTrue(p.thread.limitRecovery?.autoResume)),
      Story.advance("26 minutes"),
      goesOnAndReports(parent, child, "WORK_DONE"),
    );
  });

  it.effect("counts as an ordinary limit when the cause stays unread for ten minutes", () =>
    budgetStory("budget-never-read", () => ({ by: "unread" }))(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.advance("9 minutes"),
      isOpenFor(parent),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /usage limit/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("31 minutes"),
      Story.runs(child, ["failed"]),
    ),
  );
});
