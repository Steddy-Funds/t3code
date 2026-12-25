import { assert, describe, it } from "@effect/vitest";
import { pauseOf, ScheduledTaskId, type ThreadId } from "@t3tools/contracts";

import { Budget, Provider, type Steps, Story, Thread } from "../testkit/story/Story.ts";

const story = Story.make({
  name: "thread-budget",
  budgets: true,
  continueThreadsAfterServerUpdate: true,
});
const goesOn = "Continue where you left off.";
const fromAgent = { createdBy: "agent", creationSource: "mcp" } as const;
const fromSchedule = {
  ...fromAgent,
  scheduledTaskId: ScheduledTaskId.make("task:nightly"),
} as const;
const fromWake = {
  createdBy: "agent",
  creationSource: "provider",
  notification: {
    source: { kind: "background_task" },
    outcome: "updated",
    summary: "Background activity updated",
  },
} as const;

const working = (thread: ThreadId, text = "Long work") => [
  Story.when(Thread.create(thread)),
  Budget.set(thread, 100),
  Story.when(Thread.send(thread, text)),
  ...Story.turnStarts(thread, text),
];

const wholeBudgetSpent = (thread: ThreadId) => [
  Budget.spend(thread, 130),
  Story.advance("30 seconds"),
];

const isStopped = (thread: ThreadId, expected: boolean) =>
  Story.projection(thread, (p) => assert.equal(pauseOf(p.thread) !== null, expected));

const workingAndStopped = (thread: ThreadId) => [
  ...working(thread),
  ...wholeBudgetSpent(thread),
  ...Story.turnInterrupts(thread),
];

const restart = [
  Story.reconcile("startup", { abortInFlightCalls: true }),
  Story.resumeQueuedRuns(),
];

const recorder = () => {
  const heard: Array<{ readonly threadId: ThreadId; readonly text: string }> = [];
  const everyTurn = Story.runTurns((threadId, text) => {
    heard.push({ threadId, text });
    return [Provider.assistantMessage(threadId, "Done."), Provider.turnCompleted(threadId)];
  });
  const textOf = (thread: ThreadId) =>
    heard
      .filter(({ threadId }) => threadId === thread)
      .map(({ text }) => text)
      .join("\n");
  return {
    anHourOfTurns: [everyTurn, Story.advance("30 minutes"), everyTurn, Story.advance("30 minutes")],
    hearsNothing: (thread: ThreadId) =>
      Story.projection(thread, () => assert.equal(textOf(thread), "")),
    hearsOnceInOrder: (thread: ThreadId, texts: ReadonlyArray<string>) =>
      Story.projection(thread, (p) => {
        const all = textOf(thread);
        assert.deepEqual(
          texts.map((text) => [text, all.split(text).length - 1]),
          texts.map((text) => [text, 1]),
        );
        assert.deepEqual(
          texts.toSorted((a, b) => all.indexOf(a) - all.indexOf(b)),
          [...texts],
        );
        assert.deepEqual(
          p.runs.filter(({ status }) => ["queued", "running", "starting"].includes(status)),
          [],
        );
      }),
  };
};

const waysOut: ReadonlyArray<
  readonly [string, (thread: ThreadId) => Steps, ownTurn: ReadonlyArray<string>]
> = [
  ["a click on the offer", (t) => Story.when(Budget.clickGoOn(t)), ["Let it go on, to $"]],
  ["Let it go on in the menu", (t) => Budget.goOnTo(t, 300), []],
  ["a higher amount", (t) => Budget.set(t, 400), []],
  ["no budget any more", (t) => Budget.takeOff(t), []],
];

describe("Spec: a thread stopped by its budget", () => {
  describe.each(waysOut)("goes on after %s", (_name, goOn, clicked) => {
    it.effect.each([
      ["", []],
      [", also over a restart", restart],
    ] as const)("with every message once and in order%s", ([, between]) => {
      const thread = Thread.ref("budget-queue");
      const { anHourOfTurns, hearsOnceInOrder } = recorder();
      return story(
        working(thread),
        Story.when(
          Thread.queue(thread, "USER_BEFORE"),
          Thread.queue(thread, "AGENT_BEFORE", fromAgent),
          Thread.queue(thread, "SCHEDULE_BEFORE", fromSchedule),
        ),
        wholeBudgetSpent(thread),
        Story.turnInterrupts(thread),
        between,
        Story.when(Thread.send(thread, "HOW_FAR")),
        Story.turnStarts(thread, /HOW_FAR/),
        Story.when(Thread.queue(thread, "AGENT_DURING", fromAgent)),
        Story.emit(Provider.turnCompleted(thread)),
        between,
        Story.advance("1 hour"),
        isStopped(thread, true),
        goOn(thread),
        Story.turnStarts(thread, clicked.length > 0 ? /Let it go on, to \$/ : new RegExp(goesOn)),
        between,
        between.length > 0
          ? Story.when(Thread.resumeQueue(thread))
          : Story.emit(Provider.turnCompleted(thread)),
        anHourOfTurns,
        isStopped(thread, false),
        hearsOnceInOrder(thread, [
          "USER_BEFORE",
          "AGENT_BEFORE",
          "SCHEDULE_BEFORE",
          "AGENT_DURING",
        ]),
      );
    });

    const states: ReadonlyArray<readonly [string, (thread: ThreadId) => ReadonlyArray<Steps>]> = [
      ["idle", (t) => [working(t), Story.emit(Provider.turnCompleted(t)), wholeBudgetSpent(t)]],
      ["cut in its work", (t) => [workingAndStopped(t)]],
      [
        "cut by a restart while it was being stopped",
        (t) => [
          working(t),
          wholeBudgetSpent(t),
          Story.call(Provider.interruptTurn, { threadId: t }),
          restart,
        ],
      ],
      ["restarted while it stood", (t) => [workingAndStopped(t), restart]],
      [
        "answered the user meanwhile",
        (t) => [
          workingAndStopped(t),
          Story.when(Thread.send(t, "How far?")),
          Story.turnStarts(t, /How far/),
          Story.emit(Provider.turnCompleted(t)),
        ],
      ],
    ];
    it.effect.each(states)("when it was %s", ([, stoppedWhile]) => {
      const thread = Thread.ref("budget-state");
      const { anHourOfTurns, hearsOnceInOrder } = recorder();
      return story(
        ...stoppedWhile(thread),
        isStopped(thread, true),
        goOn(thread),
        anHourOfTurns,
        isStopped(thread, false),
        Story.when(Thread.send(thread, "AGENT_AFTER", fromAgent)),
        anHourOfTurns,
        hearsOnceInOrder(thread, [...clicked, "AGENT_AFTER"]),
      );
    });

    it.effect("while the turn the user started in it still runs", () => {
      const thread = Thread.ref("budget-users-turn");
      const { anHourOfTurns, hearsOnceInOrder } = recorder();
      return story(
        workingAndStopped(thread),
        Story.when(Thread.send(thread, "How far?")),
        Story.turnStarts(thread, /How far/),
        Story.when(Thread.queue(thread, "AGENT_DURING", fromAgent)),
        Budget.goOnTo(thread, 300),
        Story.advance("1 minute"),
        Story.emit(Provider.turnCompleted(thread)),
        anHourOfTurns,
        isStopped(thread, false),
        hearsOnceInOrder(thread, [goesOn, "AGENT_DURING"]),
      );
    });

    it.effect("with the agent under it that stood too", () => {
      const parent = Thread.ref("budget-parent");
      const child = Thread.ref("budget-child");
      const { anHourOfTurns, hearsOnceInOrder } = recorder();
      return story(
        working(parent, "Delegate the work"),
        Story.when(Thread.delegate(parent, "Do the work", { as: child })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Budget.spend(child, 130),
        Story.advance("30 seconds"),
        Story.turnInterrupts(child),
        isStopped(parent, true),
        isStopped(child, true),
        Story.when(Thread.send(child, "AGENT_TO_CHILD", fromAgent)),
        Story.advance("1 hour"),
        goOn(parent),
        Story.advance("30 seconds"),
        anHourOfTurns,
        isStopped(parent, false),
        isStopped(child, false),
        hearsOnceInOrder(child, [goesOn, "AGENT_TO_CHILD"]),
      );
    });
  });

  it.effect.each([
    ["a message of an agent", (t) => Thread.send(t, "LATER", fromAgent)],
    ["a queued message of an agent", (t) => Thread.queue(t, "LATER", fromAgent)],
    ["a schedule", (t) => Thread.send(t, "LATER", fromSchedule)],
    ["a wake", (t) => Thread.queue(t, "LATER", fromWake)],
  ] as ReadonlyArray<readonly [string, (thread: ThreadId) => ReturnType<typeof Thread.send>]>)(
    "isn't started by %s, which waits for its end",
    ([, send]) => {
      const thread = Thread.ref("budget-way-in");
      const { anHourOfTurns, hearsNothing, hearsOnceInOrder } = recorder();
      return story(
        working(thread),
        Story.emit(Provider.turnCompleted(thread)),
        wholeBudgetSpent(thread),
        Story.when(send(thread)),
        anHourOfTurns,
        restart,
        anHourOfTurns,
        hearsNothing(thread),
        Budget.goOnTo(thread, 300),
        anHourOfTurns,
        hearsOnceInOrder(thread, ["LATER"]),
      );
    },
  );

  it.effect("starts no agent from the turn the user has in it", () => {
    const thread = Thread.ref("budget-no-child");
    return story(
      workingAndStopped(thread),
      Story.when(Thread.send(thread, "How far?")),
      Story.turnStarts(thread, /How far/),
      Story.when(Thread.delegate(thread, "Do the rest")),
      Story.rejected("OrchestratorDispatchError", /budget/),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["interrupted", "completed"]),
    );
  });

  it.effect("hears its finished agent's result once, after its end", () => {
    const parent = Thread.ref("budget-waiting-parent");
    const child = Thread.ref("budget-finished-child");
    const { anHourOfTurns, hearsNothing, hearsOnceInOrder } = recorder();
    return story(
      working(parent, "Delegate the work"),
      Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      wholeBudgetSpent(parent),
      Story.turnInterrupts(parent),
      anHourOfTurns,
      hearsNothing(parent),
      Budget.goOnTo(parent, 300),
      anHourOfTurns,
      hearsOnceInOrder(parent, ["WORK_DONE"]),
    );
  });

  it.effect.each(waysOut)(
    "has its new limits in force when it starts again after %s",
    ([way, goOn]) => {
      const thread = Thread.ref("budget-limits-in-force");
      const { anHourOfTurns } = recorder();
      return story(
        workingAndStopped(thread),
        Story.when(Thread.queue(thread, "Go on with this", fromAgent)),
        goOn(thread),
        Story.turnStarts(thread),
        Budget.limitsInForce(thread, (now) =>
          way === "no budget any more"
            ? assert.isUndefined(now)
            : assert.isAbove(now?.stopUsd ?? 0, 130),
        ),
        Story.emit(Provider.turnCompleted(thread)),
        anHourOfTurns,
      );
    },
  );

  it.effect("has its new date in force when the turn of the click starts", () => {
    const thread = Thread.ref("budget-date-in-force");
    return story(
      Story.when(Thread.create(thread)),
      Budget.dueIn(thread, "1 hour"),
      Story.when(Thread.send(thread, "Long work")),
      Story.turnStarts(thread, /Long work$/),
      Story.advance("61 minutes"),
      Story.turnInterrupts(thread),
      isStopped(thread, true),
      Story.when(Budget.clickGoOn(thread)),
      Story.turnStarts(thread, /Let it go on/),
      Budget.limitsInForce(thread, (now, atMs) =>
        assert.isAbove(now?.stopAt?.epochMilliseconds ?? 0, atMs),
      ),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("stands again when what it may use is spent again, and goes on again", () => {
    const thread = Thread.ref("budget-twice");
    const { anHourOfTurns } = recorder();
    return story(
      workingAndStopped(thread),
      Story.when(Budget.clickGoOn(thread)),
      Story.turnStarts(thread, /Let it go on/),
      Budget.spend(thread, 100),
      Story.advance("30 seconds"),
      Story.turnInterrupts(thread),
      isStopped(thread, true),
      Story.when(Budget.clickGoOn(thread)),
      anHourOfTurns,
      isStopped(thread, false),
    );
  });
});

describe("Spec: a thread stopped by its budget and by something else", () => {
  const load = [
    ["the load is over first", (t: ThreadId) => [Story.when(Thread.loadResume(t))]],
    ["the budget goes on first", (t: ThreadId) => [Budget.goOnTo(t, 300)]],
  ] as const;
  it.effect.each(load)("goes on once when both are over: %s", ([, first]) => {
    const thread = Thread.ref("budget-and-load");
    const [[, loadOver], [, budgetOver]] = load;
    const second = first === loadOver ? budgetOver : loadOver;
    const { anHourOfTurns, hearsNothing, hearsOnceInOrder } = recorder();
    return story(
      working(thread),
      Story.when(Thread.queue(thread, "THEN_THIS")),
      Story.when(Thread.loadPause(thread)),
      Story.turnInterrupts(thread),
      wholeBudgetSpent(thread),
      first(thread),
      anHourOfTurns,
      isStopped(thread, true),
      hearsNothing(thread),
      second(thread),
      anHourOfTurns,
      isStopped(thread, false),
      hearsOnceInOrder(thread, [goesOn, "THEN_THIS"]),
    );
  });

  const MINUTE_MS = 60_000;
  it.effect.each([
    ["the gateway opens first", ["31 minutes", "2 minutes"]],
    ["the budget goes on first", ["1 minute", "40 minutes"]],
  ] as const)("goes on once when the gateway and the budget both let it: %s", ([, waits]) => {
    const thread = Thread.ref("budget-and-gateway");
    const { anHourOfTurns, hearsOnceInOrder } = recorder();
    return Story.make({
      name: "budget-and-gateway",
      budgets: true,
      gatewayCause: () => ({ by: "keyBudget", opensAt: 30 * MINUTE_MS }),
    })(
      working(thread),
      Story.emit(
        Provider.turnFailed(thread, {
          message: "You've hit your usage limit.",
          class: "usage_limit",
          resetInMs: 30 * MINUTE_MS,
        }),
      ),
      wholeBudgetSpent(thread),
      isStopped(thread, true),
      Story.advance(waits[0]),
      Story.runs(thread, ["failed"]),
      Budget.goOnTo(thread, 300),
      Story.advance(waits[1]),
      anHourOfTurns,
      isStopped(thread, false),
      hearsOnceInOrder(thread, [goesOn]),
      Story.runs(thread, ["failed", "completed"]),
    );
  });
});

describe("Spec: a thread with a due date", () => {
  it.effect("tells its agent the date at the start of each turn", () => {
    const thread = Thread.ref("budget-turn-line");
    return story(
      Story.when(Thread.create(thread)),
      Budget.dueIn(thread, "2 hours"),
      Story.when(Thread.send(thread, "Start")),
      Story.turnStarts(thread, /^\[T3 Code\] This thread is due [\s\S]*Start$/),
      Story.emit(Provider.turnCompleted(thread)),
    );
  });

  it.effect("stands at the date with its work cut, and goes on to the date offered", () => {
    const thread = Thread.ref("budget-due");
    const { anHourOfTurns } = recorder();
    return story(
      Story.when(Thread.create(thread)),
      Budget.dueIn(thread, "10 minutes"),
      Story.when(Thread.send(thread, "Long work")),
      Story.turnStarts(thread, /Long work/),
      Story.advance("20 minutes"),
      Story.turnInterrupts(thread),
      isStopped(thread, true),
      Story.when(Budget.clickGoOn(thread)),
      isStopped(thread, false),
      Story.runTurns((threadId) => [Provider.turnCompleted(threadId)]),
      Story.runs(thread, ["interrupted", "completed"]),
      anHourOfTurns,
    );
  });
});
