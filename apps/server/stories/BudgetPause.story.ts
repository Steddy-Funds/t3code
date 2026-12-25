import { assert, describe, it } from "@effect/vitest";
import {
  type OrchestrationV2BudgetStop,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";

import type { RefusalCause } from "../src/gatewayBudget/GatewayKeyBudget.ts";
import { threadShellFromProjection } from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const MINUTE_MS = 60_000;
const refusedByCodex = {
  message: "You've hit your usage limit.",
  class: "usage_limit",
  resetInMs: 30 * MINUTE_MS,
} as const;
const ourBudget: RefusalCause = { by: "keyBudget", opensAt: 30 * MINUTE_MS };

const open: RefusalCause = { by: "unknown" };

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

const showsStop = (threadId: ThreadId, state: OrchestrationV2BudgetStop["state"] | undefined) => {
  let live: OrchestrationV2BudgetStop | undefined;
  return [
    Story.projection(threadId, (p) => {
      live = threadShellFromProjection(p).budgetStop;
      assert.equal(live?.state, state);
    }),
    Story.shell(threadId, ({ budgetStop }) => assert.deepEqual(budgetStop, live)),
  ];
};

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
      showsStop(child, "paused"),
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
    ["holds its next start", true],
    ["refuses its next start", false],
  ] as const)(
    "goes on once when a restart cuts its turn off and the closed budget %s",
    ([, isKnownClosed]) => {
      const other = Thread.ref("budget-other");
      return Story.make({
        name: "budget-cut-off",
        continueThreadsAfterServerUpdate: true,
        gatewayCause: () => ourBudget,
      })(
        delegated(parent, child),
        isKnownClosed
          ? [
              ...Story.runningTurn(other, "Something else"),
              Story.emit(Provider.turnFailed(other, refusedByCodex)),
            ]
          : [],
        Story.reconcile("startup"),
        isKnownClosed
          ? []
          : [
              ...Story.turnStarts(child, /Your last turn was cut short/),
              Story.emit(Provider.turnFailed(child, refusedByCodex)),
            ],
        isOpenFor(parent),
        Story.advance("10 minutes"),
        Story.reconcile("startup"),
        Story.runs(parent, ["completed"]),
        Story.advance("21 minutes"),
        isKnownClosed ? Story.turnStarts(other) : [],
        isKnownClosed ? Story.emit(Provider.turnCompleted(other)) : [],
        Story.advance("1 minute"),
        ...Story.turnStarts(child, /Continue where you left off|Your last turn was cut short/),
        Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /WORK_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("2 hours"),
        Story.runs(parent, ["completed", "completed"]),
        Story.projection(child, ({ runs }) =>
          assert.lengthOf(
            runs.filter(({ status }) => status === "completed"),
            1,
          ),
        ),
        Story.projection(parent, ({ subagents }) =>
          assert.equal(subagents[0]?.status, "completed"),
        ),
      );
    },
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
        showsStop(child, "stopped"),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("1 hour"),
        Story.runs(child, ["failed"]),
        Story.runs(parent, ["completed", "completed"]),
      ),
  );

  it.effect("answers a person at once, and goes on alone after the budget opens", () => {
    let isOpen = false;
    return budgetStory("budget-person", () => (isOpen ? open : ourBudget))(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      Story.advance("1 minute"),
      Story.when(
        Thread.send(parent, "From an agent", { createdBy: "agent", creationSource: "mcp" }),
      ),
      Story.advance("1 minute"),
      Story.runs(parent, ["completed", "starting"]),
      showsStop(parent, "paused"),
      Story.when(Thread.send(child, "From a person")),
      Story.turnStarts(child, "From a person"),
      Story.projection(child, () => {
        isOpen = true;
      }),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.advance("2 minutes"),
      Story.turnStarts(parent, /From an agent/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.turnStarts(parent, /WORK_DONE/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("31 minutes"),
      Story.runs(child, ["failed", "completed"]),
      Story.runs(parent, ["completed", "completed", "completed"]),
    );
  });

  it.effect("is told as failed once somebody stops it", () =>
    budgetStory("budget-stopped")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refusedByCodex)),
      isOpenFor(parent),
      Story.when(Thread.stop(child)),
      Story.turnStarts(parent, /usage limit/),
      showsStop(child, undefined),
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

  describe("tells the parent of a longer pause", () => {
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };
    const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-test" };
    const onTwoProviders = (name: string, gatewayCause: (instance: string) => RefusalCause) =>
      Story.make({
        name,
        defaultModel: claude,
        continueThreadsAfterServerUpdate: false,
        gatewayCause,
        providers: { claude: { driver: "claudeAgent" }, codex: { driver: "codex" } },
      });
    const closedUntil = (minute: number): RefusalCause => ({
      by: "keyBudget",
      opensAt: minute * MINUTE_MS,
    });
    const refusedUntil = (minute: number) => ({
      ...refusedByCodex,
      resetInMs: minute * MINUTE_MS,
    });
    const childOnCodex = [
      ...Story.runningTurn(parent, "Delegate the work"),
      Story.when(
        Thread.delegate(parent, "Do the work", {
          as: child,
          completionWake: "always",
          modelSelection: codex,
        }),
      ),
      ...Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
    ];

    it.effect("once, with the time and how to take the piece back, and not for a short one", () => {
      let opensAt = 40;
      return onTwoProviders("budget-told-once", (id) =>
        id === "codex" ? closedUntil(opensAt) : open,
      )(
        childOnCodex,
        Story.emit(Provider.turnFailed(child, refusedUntil(40))),
        Story.runs(parent, ["completed"]),
        Story.advance("5 seconds"),
        Story.turnStarts(
          parent,
          /is paused.*around 1970-01-01 00:40 UTC.*task_cancel \{"taskId":"[^"]+","onlyIfPaused":true\}/s,
        ),
        Story.emit(Provider.turnCompleted(parent)),
        isOpenFor(parent),
        Story.advance("20 minutes"),
        Story.reconcile("startup"),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "completed"]),
        Story.advance("20 minutes"),
        Story.turnStarts(child, "Continue where you left off."),
        Story.projection(child, () => {
          opensAt = 70;
        }),
        Story.emit(Provider.turnFailed(child, refusedUntil(28))),
        Story.advance("1 minute"),
        Story.runs(parent, ["completed", "completed"]),
        isOpenFor(parent),
      );
    });

    it.effect("not when the budget opens within a quarter of an hour", () =>
      onTwoProviders("budget-short", (id) => (id === "codex" ? closedUntil(14) : open))(
        childOnCodex,
        Story.emit(Provider.turnFailed(child, refusedUntil(14))),
        Story.advance("5 minutes"),
        Story.runs(parent, ["completed"]),
        isOpenFor(parent),
      ),
    );

    it.effect("only once the parent itself can run", () => {
      let isParentClosed = true;
      return onTwoProviders("budget-parent-closed-too", (id) =>
        id === "codex" ? closedUntil(120) : isParentClosed ? closedUntil(60) : open,
      )(
        childOnCodex,
        Story.when(Thread.send(parent, "Look at it yourself too")),
        Story.turnStarts(parent),
        Story.emit(Provider.turnFailed(parent, refusedUntil(60))),
        Story.emit(Provider.turnFailed(child, refusedUntil(120))),
        Story.advance("5 minutes"),
        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, () => {
          isParentClosed = false;
        }),
        Story.advance("56 minutes"),
        Story.turnStarts(parent, "Continue where you left off."),
        Story.advance("1 minute"),
        Story.call(Provider.steerTurn, { threadId: parent, text: /is paused/ }),
        Story.succeed(Provider.steerTurn),
      );
    });

    it.effect("a second and last time an hour after the first time given", () => {
      let opensAt = 40;
      return onTwoProviders("budget-told-twice", (id) =>
        id === "codex" ? closedUntil(opensAt) : open,
      )(
        childOnCodex,
        Story.emit(Provider.turnFailed(child, refusedUntil(40))),
        Story.advance("5 seconds"),
        Story.turnStarts(parent, /is paused/),
        Story.projection(child, () => {
          opensAt = 300;
        }),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("41 minutes"),
        Story.projection(child, (p) => {
          assert.deepEqual(
            p.runs.map((run) => run.status),
            ["failed", "starting"],
          );
          assert.isTrue(p.runs[1]?.limitedByBudget);
        }),
        Story.advance("57 minutes"),
        Story.runs(parent, ["completed", "completed"]),
        Story.advance("3 minutes"),
        Story.turnStarts(parent, /is still paused.*around 1970-01-01 05:00 UTC/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("2 hours"),
        Story.runs(parent, ["completed", "completed", "completed"]),
        isOpenFor(parent),
        Story.advance("90 minutes"),
        goesOnAndReports(parent, child, "WORK_DONE"),
        Story.runs(child, ["failed", "completed"]),
      );
    });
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
      showsStop(child, "checking"),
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

  describe("closed for over two hours in the middle of a wave, with restarts in it", () => {
    const root = Thread.ref("swarm-root");
    const lead = Thread.ref("swarm-lead");
    const builders = Array.from({ length: 8 }, (_, index) => Thread.ref(`swarm-builder-${index}`));
    const [first, second, third, ...waiting] = builders as [
      ThreadId,
      ThreadId,
      ThreadId,
      ...Array<ThreadId>,
    ];
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };
    const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-test" };

    it.effect.each([
      ["on the closed budget too", codex, false],
      ["on a budget that stays open", claude, true],
    ] as const)("ends every piece once, with its lead %s", ([, leadModel, told]) => {
      let minute = 0;
      let opensAt = 0;
      let refusedStarts = 0;
      const heard = new Map<ThreadId, string>();
      const isClosed = (threadId: ThreadId) =>
        minute < opensAt && (leadModel === codex || builders.includes(threadId));
      const work = (threadId: ThreadId) => [
        Provider.assistantMessage(threadId, `DONE ${threadId}.`),
        Provider.turnCompleted(threadId),
      ];
      const run = Story.runTurns((threadId, text) => {
        if (isClosed(threadId)) {
          refusedStarts += 1;
          return [Provider.turnFailed(threadId, refusedByCodex)];
        }
        heard.set(threadId, `${heard.get(threadId) ?? ""}\n${text}`);
        return work(threadId);
      });
      const note = (change: () => void) => Story.projection(root, change);
      const minutes = (count: number) =>
        Array.from({ length: count }, () => [
          note(() => {
            minute += 1;
          }),
          Story.advance("1 minute"),
          run,
        ]).flat();
      const timesHeard = (threadId: ThreadId, text: RegExp) =>
        heard.get(threadId)?.match(new RegExp(text, "g"))?.length ?? 0;
      const delegate = (builder: ThreadId) =>
        Story.when(
          Thread.delegate(lead, `Build ${builder}`, { as: builder, modelSelection: codex }),
        );
      return Story.make({
        name: "budget-swarm",
        defaultModel: leadModel,
        continueThreadsAfterServerUpdate: false,
        gatewayCause: (id) =>
          id === "codex" && opensAt > 0 ? { by: "keyBudget", opensAt: opensAt * MINUTE_MS } : open,
        providers: { claude: { driver: "claudeAgent" }, codex: { driver: "codex" } },
      })(
        Story.runningTurn(root, "Lead the work"),
        Story.when(Thread.delegate(root, "Split the work", { as: lead })),
        Story.turnStarts(lead),
        Story.emit(Provider.turnCompleted(root)),
        [first, second, third].flatMap((builder) => [
          delegate(builder),
          ...Story.turnStarts(builder),
        ]),
        note(() => {
          opensAt = 60;
        }),
        Story.emit(Provider.turnFailed(first, refusedByCodex)),
        waiting.map(delegate),
        Story.emit(Provider.turnCompleted(lead)),
        minutes(2),
        Story.emit(Provider.turnFailed(second, refusedByCodex)),
        work(third).map(Story.emit),
        run,
        minutes(38),
        Story.reconcile("startup"),
        minutes(15),
        note(() => {
          opensAt = 160;
        }),
        minutes(20),
        Story.reconcile("shutdown"),
        Story.reconcile("startup"),
        minutes(50),
        note(() => {
          for (const builder of builders) assert.isUndefined(heard.get(builder));
          assert.isAtMost(refusedStarts, 1);
          assert.equal(timesHeard(lead, /(is|are) paused, because/), told ? 3 : 0);
          assert.equal(timesHeard(lead, /are still paused, because/), told ? 1 : 0);
          assert.equal(timesHeard(lead, /To take it back: task_cancel/), told ? 6 : 0);
        }),
        minutes(45),
        builders.map((builder) =>
          Story.projection(builder, ({ runs }) => {
            const ends = runs.map(({ status }) => status);
            assert.deepEqual(
              ends.filter((status) => status !== "failed" && status !== "cancelled"),
              ["completed"],
            );
            assert.equal(ends.at(-1), "completed");
          }),
        ),
        Story.projection(lead, ({ subagents }) => {
          assert.deepEqual(
            subagents.map(({ status }) => status),
            builders.map(() => "completed" as const),
          );
          for (const builder of builders)
            assert.equal(timesHeard(lead, new RegExp(`DONE ${builder}\\.`)), 1, builder);
          assert.equal(timesHeard(lead, /usage limit/), 0);
        }),
        Story.projection(root, ({ subagents }) => {
          assert.equal(subagents[0]?.status, "completed");
          assert.equal(timesHeard(root, /usage limit/), 0);
        }),
      );
    });
  });
});
