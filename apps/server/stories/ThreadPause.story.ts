import { assert, describe, it } from "@effect/vitest";
import {
  NodeId,
  type OrchestrationV2ThreadProjection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadId,
} from "@t3tools/contracts";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const story = Story.make({ name: "thread-pause" });
const goesOn = "Continue where you left off.";
const fromAgent = { createdBy: "agent", creationSource: "mcp" } as const;

const causesOf = (threadId: ThreadId, expected: ReadonlyArray<"load" | "budget">) =>
  Story.projection(threadId, (p) =>
    assert.deepEqual(p.thread.pause?.causes.map(({ type }) => type) ?? [], [...expected]),
  );

const turn = (threadId: ThreadId, text: string | RegExp, answer?: string) => [
  ...Story.turnStarts(threadId, text),
  ...(answer === undefined ? [] : [Story.emit(Provider.assistantMessage(threadId, answer))]),
  Story.emit(Provider.turnCompleted(threadId)),
];

const cutBy = (threadId: ThreadId, pause: ReturnType<typeof Thread.loadPause>) => [
  Story.when(pause),
  ...Story.turnInterrupts(threadId),
];

const delegated = (parent: ThreadId, child: ThreadId) => [
  ...Story.runningTurn(parent, "Delegate the work"),
  Story.when(Thread.delegate(parent, "Do the work", { as: child, completionWake: "always" })),
  ...Story.turnStarts(child),
  Story.emit(Provider.turnCompleted(parent)),
];

const taskStatuses = (parent: ThreadId, expected: ReadonlyArray<string>) =>
  Story.projection(parent, (p) =>
    assert.deepEqual(
      p.subagents.map(({ completedAt, status }) => (completedAt === null ? "open" : status)),
      [...expected],
    ),
  );

const texts = (p: OrchestrationV2ThreadProjection) =>
  p.messages.filter(({ role }) => role === "user").map(({ text }) => text);

describe("Spec: a thread paused by a budget", () => {
  it.effect("on an idle thread holds all but the user's messages, and ends in order", () => {
    const thread = Thread.ref("budget-idle");
    return story(
      Story.runningTurn(thread, "First"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.budgetPause(thread)),
      Story.when(Thread.send(thread, "From an agent", fromAgent)),
      Story.runs(thread, ["completed", "queued:held"]),
      Story.when(Thread.send(thread, "From the user")),
      turn(thread, "From the user"),
      causesOf(thread, ["budget"]),
      Story.when(Thread.send(thread, "Another agent", fromAgent)),
      Story.advance("2 days"),
      Story.runs(thread, ["completed", "queued:held", "completed", "queued:held"]),
      Story.when(Thread.budgetResume(thread)),
      causesOf(thread, []),
      turn(thread, /From an agent[\s\S]*Another agent/),
      Story.advance("1 hour"),
      Story.projection(thread, (p) =>
        assert.deepEqual(
          p.runs.filter(({ status }) => status !== "completed" && status !== "cancelled"),
          [],
        ),
      ),
    );
  });

  it.effect("cuts the live turn, answers the user in one turn, and goes on with the work", () => {
    const thread = Thread.ref("budget-live");
    return story(
      Story.runningTurn(thread, "Long work"),
      Story.when(Thread.queue(thread, "Then this")),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.send(thread, "How far are you?")),
      turn(thread, "How far are you?"),
      causesOf(thread, ["budget"]),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, goesOn),
      turn(thread, "Then this"),
      Story.advance("1 hour"),
      Story.runs(thread, ["interrupted", "completed", "completed", "completed"]),
    );
  });

  it.effect.each(["auto", "restart"] as const)(
    "a user's message (%s) while the turn is still being cut runs once",
    (deliveryIntent) => {
      const thread = Thread.ref(`budget-cutting-${deliveryIntent}`);
      return story(
        Story.runningTurn(thread, "Long work"),
        Story.when(Thread.budgetPause(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.when(Thread.send(thread, "Only this first", { deliveryIntent })),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(thread)),
        turn(thread, /Only this first/),
        causesOf(thread, ["budget"]),
        Story.when(Thread.budgetResume(thread)),
        turn(thread, goesOn),
        Story.projection(thread, (p) =>
          assert.deepEqual(texts(p), ["Long work", "Only this first", goesOn]),
        ),
      );
    },
  );

  it.effect("a user's steer the provider hadn't read waits for the work it steers", () => {
    const thread = Thread.ref("budget-unread-steer");
    return story(
      Story.runningTurn(thread, "Long work"),
      Story.when(Thread.steer(thread, "Look here")),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(thread, { status: "pending" })),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, goesOn),
      turn(thread, /Look here/),
      Story.runs(thread, ["interrupted", "completed", "completed"]),
    );
  });

  it.effect("Stop drops the work it owes, and the queue waits for the user afterwards", () => {
    const thread = Thread.ref("budget-stop");
    return story(
      Story.runningTurn(thread, "Long work"),
      Story.when(Thread.queue(thread, "Then this")),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.when(Thread.stop(thread)),
      causesOf(thread, ["budget"]),
      Story.when(Thread.budgetResume(thread)),
      causesOf(thread, []),
      Story.advance("1 hour"),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.resumeQueue(thread)),
      turn(thread, "Then this"),
    );
  });

  it.effect("a prompt cut before the provider read it reaches the next turn", () => {
    const thread = Thread.ref("budget-before-start");
    return story(
      Story.when(Thread.create(thread)),
      Story.when(Thread.send(thread, "Read me")),
      Story.call(Provider.startTurn, { threadId: thread }),
      Story.when(Thread.budgetPause(thread)),
      Story.runs(thread, ["interrupted"]),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, /Read me[\s\S]*Continue where you left off\./),
    );
  });

  it.effect("tells the agent once which of its own work the pause ended", () => {
    const thread = Thread.ref("budget-native-work");
    return story(
      Story.runningTurn(thread, "Long work"),
      Story.emit(
        Provider.commandItem(thread, { id: "item:done", command: "ls", status: "failed" }),
      ),
      Story.emit(
        Provider.turnItem(thread, {
          id: "item:helper",
          type: "subagent",
          status: "running",
          subagentId: NodeId.make("subagent:helper"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          origin: "provider_native",
          prompt: "Read the docs",
          childThreadId: null,
          result: null,
        }),
      ),
      Story.advance("1 minute"),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.when(Thread.budgetResume(thread)),
      turn(
        thread,
        /^Note: this thread was paused[^\n]*\n- subagent: Read the docs\n(?!-)[\s\S]*Continue where you left off\.$/,
      ),
      Story.when(Thread.send(thread, "Anything else?")),
      turn(thread, /^Anything else\?$/),
    );
  });

  it.effect("goes on with an unanswered question of its own still open", () => {
    const thread = Thread.ref("budget-open-question");
    return story(
      Story.runningTurn(thread, "Long work"),
      Story.emit(
        Provider.userInputRequest(thread, { id: "request:question", responseMode: "message" }),
      ),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, goesOn),
      Story.runs(thread, ["interrupted", "completed"]),
    );
  });

  it.effect(
    "ends while the user's turn waits for an approval, and the cut work goes on after it",
    () => {
      const thread = Thread.ref("budget-open-approval");
      return story(
        Story.runningTurn(thread, "Long work"),
        Story.when(Thread.queue(thread, "Then this")),
        cutBy(thread, Thread.budgetPause(thread)),
        Story.when(Thread.send(thread, "Only this first")),
        Story.turnStarts(thread, "Only this first"),
        Story.emit(Provider.approvalRequest(thread, { id: "request:approval" })),
        Story.when(Thread.budgetResume(thread)),
        Story.advance("1 minute"),
        Story.when(Thread.respond(thread, "request:approval", { decision: "accept" })),
        Story.call(Provider.respondToRuntimeRequest, { threadId: thread }),
        Story.succeed(Provider.respondToRuntimeRequest),
        Story.emit(Provider.turnCompleted(thread)),
        turn(thread, goesOn),
        turn(thread, "Then this"),
        Story.runs(thread, ["interrupted", "completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "paused again while the turn is still being cut goes on once, and so does its queue",
    () => {
      const thread = Thread.ref("budget-paused-again");
      return story(
        Story.runningTurn(thread, "Long work"),
        Story.when(Thread.queue(thread, "Then this")),
        Story.when(Thread.budgetPause(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.when(Thread.budgetResume(thread)),
        Story.when(Thread.budgetPause(thread)),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(thread)),
        Story.advance("10 minutes"),
        Story.runs(thread, ["interrupted", "queued:held"]),
        Story.when(Thread.budgetResume(thread)),
        turn(thread, goesOn),
        turn(thread, "Then this"),
        Story.advance("1 hour"),
        Story.runs(thread, ["interrupted", "completed", "completed"]),
      );
    },
  );

  it.effect("the cut work goes on after a turn of the user's that ran into a usage limit", () => {
    const thread = Thread.ref("budget-user-turn-limited");
    return story(
      Story.runningTurn(thread, "Long work"),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.when(Thread.send(thread, "Only this first")),
      Story.turnStarts(thread, "Only this first"),
      Story.emit(
        Provider.turnFailed(thread, { message: "Usage limit reached.", class: "usage_limit" }),
      ),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, goesOn),
      Story.runs(thread, ["interrupted", "failed", "completed"]),
    );
  });

  it.effect("a turn the user started during the pause goes on after a server restart", () => {
    const thread = Thread.ref("budget-user-turn-restart");
    return Story.make({ name: "pause-user-restart", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(thread, "Long work"),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.advance("1 minute"),
      Story.when(Thread.send(thread, "Only this first")),
      Story.turnStarts(thread, "Only this first"),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      turn(thread, /Your last turn was cut short/),
      causesOf(thread, ["budget"]),
      Story.advance("1 hour"),
      Story.runs(thread, ["interrupted", "cancelled", "completed"]),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, goesOn),
      Story.runs(thread, ["interrupted", "cancelled", "completed", "completed"]),
    );
  });

  describe.each([
    ["continues turns", true],
    ["continues no turns", false],
  ] as const)("a server that %s after a restart", (_name, continueThreadsAfterServerUpdate) => {
    const restarted = Story.make({
      name: `pause-restarted-${continueThreadsAfterServerUpdate}`,
      continueThreadsAfterServerUpdate,
    });
    const restart = [
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.resumeQueuedRuns(),
    ];

    it.effect("restarted while the turn is being cut, goes on once when the pause ends", () => {
      const thread = Thread.ref("restart-while-cutting");
      return restarted(
        Story.runningTurn(thread, "Long work"),
        Story.when(Thread.budgetPause(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        restart,
        Story.advance("1 hour"),
        Story.runs(thread, ["cancelled"]),
        Story.when(Thread.budgetResume(thread)),
        turn(thread, goesOn),
        Story.advance("1 hour"),
        Story.runs(thread, ["cancelled", "completed"]),
      );
    });

    it.effect("restarted before the continuation started, sends it again", () => {
      const thread = Thread.ref("restart-before-continuation");
      return restarted(
        Story.runningTurn(thread, "Long work"),
        cutBy(thread, Thread.budgetPause(thread)),
        Story.when(Thread.budgetResume(thread)),
        Story.call(Provider.startTurn, { threadId: thread, text: goesOn }),
        restart,
        turn(thread, goesOn),
        Story.runs(thread, ["interrupted", "completed"]),
      );
    });

    it.effect("restarted after the pause ended but the turn it cut has not, goes on once", () => {
      const thread = Thread.ref("restart-pause-over-turn-ending");
      return restarted(
        Story.runningTurn(thread, "Long work"),
        Story.when(Thread.budgetPause(thread)),
        Story.call(Provider.interruptTurn, { threadId: thread }),
        Story.when(Thread.budgetResume(thread)),
        restart,
        turn(thread, goesOn),
        Story.advance("1 hour"),
        Story.runs(thread, ["cancelled", "completed"]),
      );
    });

    it.effect(
      "restarted with the continuation queued behind the user's turn, sends it once",
      () => {
        const thread = Thread.ref("restart-queued-continuation");
        return restarted(
          Story.runningTurn(thread, "Long work"),
          cutBy(thread, Thread.budgetPause(thread)),
          Story.when(Thread.send(thread, "Only this first")),
          Story.turnStarts(thread, "Only this first"),
          Story.when(Thread.budgetResume(thread)),
          Story.runs(thread, ["interrupted", "running", "queued"]),
          restart,
          turn(thread, goesOn),
          Story.advance("1 hour"),
          Story.projection(thread, ({ runs }) =>
            assert.deepEqual(
              runs.flatMap((run) =>
                run.pauseContinuationOfRunId === undefined ? [] : [run.status],
              ),
              ["completed"],
            ),
          ),
        );
      },
    );

    it.effect(
      "restarted while an agent's prompt is cut unread, sends it when the pause ends",
      () => {
        const thread = Thread.ref("restart-unread-agent-prompt");
        return restarted(
          Story.runningTurn(thread, "First"),
          Story.emit(Provider.turnCompleted(thread)),
          Story.when(Thread.send(thread, "From an agent", fromAgent)),
          Story.call(Provider.startTurn, { threadId: thread, text: /From an agent/ }),
          Story.when(Thread.budgetPause(thread)),
          restart,
          Story.advance("1 hour"),
          Story.runs(thread, ["completed", "interrupted"]),
          Story.when(Thread.budgetResume(thread)),
          turn(thread, /From an agent/),
          Story.advance("1 hour"),
          Story.runs(thread, ["completed", "interrupted", "completed"]),
        );
      },
    );
  });

  it.effect("keeps the user's turn when an agent asks to restart it", () => {
    const thread = Thread.ref("budget-agent-restarts");
    const turns = { supportsActiveSteering: false, supportsSteeringByInterruptRestart: false };
    return Story.make({
      name: "pause-agent-restarts",
      providers: { codex: { driver: "codex", capabilities: { turns } } },
    })(
      Story.runningTurn(thread, "First"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.budgetPause(thread)),
      Story.when(Thread.send(thread, "From the user")),
      Story.turnStarts(thread, "From the user"),
      Story.when(Thread.send(thread, "From an agent", { ...fromAgent, deliveryIntent: "restart" })),
      Story.runs(thread, ["completed", "running", "queued:held"]),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, /From an agent/),
    );
  });

  it.effect("the result of its child waits until the pause ends", () => {
    const parent = Thread.ref("budget-paused-parent");
    const child = Thread.ref("budget-busy-child");
    return story(
      delegated(parent, child),
      Story.when(Thread.budgetPause(parent)),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      Story.advance("1 hour"),
      Story.runs(parent, ["completed", "queued:held"]),
      Story.when(Thread.budgetResume(parent)),
      turn(parent, /WORK_DONE/),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect("a server restart starts nothing, and the work goes on once", () => {
    const thread = Thread.ref("budget-restart");
    return Story.make({ name: "pause-restart", continueThreadsAfterServerUpdate: true })(
      Story.runningTurn(thread, "Long work"),
      Story.when(Thread.queue(thread, "Then this")),
      cutBy(thread, Thread.budgetPause(thread)),
      Story.reconcile("shutdown"),
      Story.reconcile("startup"),
      Story.resumeQueuedRuns(),
      Story.advance("1 hour"),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(Thread.budgetResume(thread)),
      turn(thread, goesOn),
      turn(thread, "Then this"),
      Story.runs(thread, ["interrupted", "completed", "completed"]),
    );
  });
});

describe("Spec: a thread paused by load and a budget", () => {
  it.effect.each([
    ["load", "budget", "load"],
    ["load", "budget", "budget"],
    ["budget", "load", "load"],
    ["budget", "load", "budget"],
  ] as const)("%s, then %s, with %s over first, goes on once", ([first, second, over]) => {
    const thread = Thread.ref(`both-${first}-${over}`);
    const isLoadLast = second === "load";
    const pause = { load: Thread.loadPause, budget: Thread.budgetPause };
    const resume = { load: Thread.loadResume, budget: Thread.budgetResume };
    const left = over === "load" ? "budget" : "load";
    return story(
      Story.runningTurn(thread, "Long work"),
      Story.when(Thread.queue(thread, "Then this")),
      Story.when(pause[first](thread)),
      ...(isLoadLast ? [] : Story.turnInterrupts(thread)),
      Story.when(pause[second](thread)),
      ...(isLoadLast ? Story.turnInterrupts(thread) : []),
      causesOf(thread, [first, second]),
      Story.when(resume[over](thread)),
      causesOf(thread, [left]),
      Story.advance("10 minutes"),
      Story.runs(thread, ["interrupted", "queued:held"]),
      Story.when(resume[left](thread)),
      turn(thread, goesOn),
      turn(thread, "Then this"),
      Story.runs(thread, ["interrupted", "completed", "completed"]),
    );
  });
});

describe("Spec: a delegated task whose thread is paused", () => {
  const causes = [
    ["load", Thread.loadPause, Thread.loadResume],
    ["a budget", Thread.budgetPause, Thread.budgetResume],
  ] as const;

  it.effect.each(causes)(
    "by %s stays open and reports once, when it is done",
    ([, pause, resume]) => {
      const parent = Thread.ref("pause-parent");
      const child = Thread.ref("pause-child");
      return story(
        delegated(parent, child),
        cutBy(child, pause(child)),
        Story.advance("30 minutes"),
        taskStatuses(parent, ["open"]),
        Story.runs(parent, ["completed"]),
        Story.when(resume(child)),
        turn(child, goesOn, "WORK_DONE"),
        turn(parent, /WORK_DONE/),
        taskStatuses(parent, ["completed"]),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect.each(causes)("by %s carries its follow-up on as the same task", ([, pause, resume]) => {
    const parent = Thread.ref("pause-follow-parent");
    const child = Thread.ref("pause-follow-child");
    return story(
      delegated(parent, child),
      Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
      Story.emit(Provider.turnCompleted(child)),
      turn(parent, /WORK_DONE/),
      Story.when(Thread.send(child, "One more piece", { ...fromAgent, senderThreadId: parent })),
      Story.turnStarts(child, /One more piece/),
      cutBy(child, pause(child)),
      taskStatuses(parent, ["completed", "open"]),
      Story.when(resume(child)),
      turn(child, goesOn, "PIECE_DONE"),
      turn(parent, /PIECE_DONE/),
      taskStatuses(parent, ["completed", "completed"]),
      Story.runs(parent, ["completed", "completed", "completed"]),
    );
  });

  it.effect(
    "carries its follow-up on when a second cause cut a turn of the user's in between",
    () => {
      const parent = Thread.ref("pause-twice-parent");
      const child = Thread.ref("pause-twice-child");
      return story(
        delegated(parent, child),
        Story.emit(Provider.assistantMessage(child, "WORK_DONE")),
        Story.emit(Provider.turnCompleted(child)),
        turn(parent, /WORK_DONE/),
        Story.when(Thread.send(child, "One more piece", { ...fromAgent, senderThreadId: parent })),
        Story.turnStarts(child, /One more piece/),
        cutBy(child, Thread.budgetPause(child)),
        Story.when(Thread.send(child, "How far are you?")),
        Story.turnStarts(child, "How far are you?"),
        Story.emit(Provider.commandItem(child, { id: "item:count", command: "count the files" })),
        cutBy(child, Thread.loadPause(child)),
        turn(parent, /Delegated task/),
        Story.advance("10 minutes"),
        taskStatuses(parent, ["completed", "open", "interrupted"]),
        Story.when(Thread.loadResume(child)),
        Story.when(Thread.budgetResume(child)),
        turn(child, /count the files[\s\S]*Continue where you left off\./, "PIECE_DONE"),
        turn(parent, /PIECE_DONE/),
        taskStatuses(parent, ["completed", "completed", "interrupted"]),
        Story.runs(child, ["completed", "interrupted", "interrupted", "completed"]),
      );
    },
  );

  it.effect("whose background work the pause cut reports what the continuation found", () => {
    const parent = Thread.ref("pause-background-parent");
    const child = Thread.ref("pause-background-child");
    return Story.make({
      name: "pause-background",
      providers: { claudeAgent: { driver: "claudeAgent" } },
    })(
      delegated(parent, child),
      Story.emit(
        Provider.backgroundTasks(child, [
          { taskId: "tests", kind: "command", description: "run the tests", awaited: true },
        ]),
      ),
      Story.emit(Provider.assistantMessage(child, "TESTS_RUNNING")),
      Story.emit(Provider.turnCompleted(child)),
      taskStatuses(parent, ["open"]),
      Story.when(Thread.budgetPause(child)),
      Story.call(Provider.interruptTurn, { threadId: child }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.backgroundTasks(child, [])),
      Story.advance("10 minutes"),
      taskStatuses(parent, ["open"]),
      Story.when(Thread.budgetResume(child)),
      turn(child, goesOn, "TESTS_PASSED"),
      turn(parent, /TESTS_PASSED/),
      taskStatuses(parent, ["completed"]),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect.each([
    ["stopped", Thread.stop],
    ["archived", Thread.archive],
  ] as const)("is reported to its parent once it is %s", ([, end]) => {
    const parent = Thread.ref("pause-ended-parent");
    const child = Thread.ref("pause-ended-child");
    return story(
      delegated(parent, child),
      cutBy(child, Thread.budgetPause(child)),
      taskStatuses(parent, ["open"]),
      Story.when(end(child)),
      turn(parent, /.*/),
      taskStatuses(parent, ["interrupted"]),
      Story.when(Thread.budgetResume(child)),
      Story.advance("1 hour"),
      Story.runs(child, ["interrupted"]),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect("stays open when the server restarts while its turn is being cut", () => {
    const parent = Thread.ref("pause-cutting-parent");
    const child = Thread.ref("pause-cutting-child");
    return story(
      delegated(parent, child),
      Story.when(Thread.budgetPause(child)),
      Story.call(Provider.interruptTurn, { threadId: child }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.advance("1 hour"),
      taskStatuses(parent, ["open"]),
      Story.runs(parent, ["completed"]),
      Story.when(Thread.budgetResume(child)),
      turn(child, goesOn, "WORK_DONE"),
      turn(parent, /WORK_DONE/),
      taskStatuses(parent, ["completed"]),
    );
  });

  it.effect("stays open over a server restart", () => {
    const parent = Thread.ref("pause-restart-parent");
    const child = Thread.ref("pause-restart-child");
    return story(
      delegated(parent, child),
      cutBy(child, Thread.budgetPause(child)),
      Story.reconcile("shutdown"),
      Story.reconcile("startup"),
      taskStatuses(parent, ["open"]),
      Story.runs(parent, ["completed"]),
      Story.when(Thread.budgetResume(child)),
      turn(child, goesOn, "WORK_DONE"),
      turn(parent, /WORK_DONE/),
      taskStatuses(parent, ["completed"]),
    );
  });
});

describe("Spec: a thread stopped by the gateway's budget and paused", () => {
  const MINUTE_MS = 60_000;
  const refused = {
    message: "You've hit your usage limit.",
    class: "usage_limit",
    resetInMs: 30 * MINUTE_MS,
  } as const;
  const stoppedByBoth = (name: string) =>
    Story.make({
      name,
      continueThreadsAfterServerUpdate: false,
      gatewayCause: () => ({ by: "keyBudget", opensAt: 30 * MINUTE_MS }),
    });

  it.effect.each([
    ["the gateway opens first", "31 minutes"],
    ["the gateway opened two days before", "2 days"],
  ] as const)("goes on when both are over: %s", ([, wait]) => {
    const parent = Thread.ref("both-gateway-parent");
    const child = Thread.ref("both-gateway-child");
    return stoppedByBoth("pause-gateway-first")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refused)),
      Story.when(Thread.budgetPause(child)),
      Story.advance(wait),
      Story.runs(child, ["failed"]),
      taskStatuses(parent, ["open"]),
      Story.when(Thread.budgetResume(child)),
      Story.advance("2 minutes"),
      turn(child, goesOn, "WORK_DONE"),
      turn(parent, /WORK_DONE/),
      Story.advance("1 hour"),
      Story.runs(child, ["failed", "completed"]),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect("goes on when both are over: the pause ends first", () => {
    const parent = Thread.ref("both-pause-parent");
    const child = Thread.ref("both-pause-child");
    return stoppedByBoth("pause-ends-first")(
      delegated(parent, child),
      Story.emit(Provider.turnFailed(child, refused)),
      Story.when(Thread.budgetPause(child)),
      Story.when(Thread.budgetResume(child)),
      Story.advance("10 minutes"),
      Story.runs(child, ["failed"]),
      taskStatuses(parent, ["open"]),
      Story.advance("21 minutes"),
      turn(child, goesOn, "WORK_DONE"),
      turn(parent, /WORK_DONE/),
      Story.runs(child, ["failed", "completed"]),
    );
  });

  describe.each([
    ["the pause ends first", ["resume", "opens"]],
    ["the gateway opens first", ["opens", "resume"]],
  ] as const)("a start the gateway holds, once paused: %s", (_name, order) => {
    const heldThenPaused = (name: string, thread: ThreadId) => {
      let isClosedLonger = false;
      const received: Array<string> = [];
      const setClosedLonger = (value: boolean) =>
        Story.projection(thread, () => {
          isClosedLonger = value;
        });
      const waitsForTheOther = Story.projection(thread, ({ runs }) => {
        assert.isEmpty(received);
        assert.isTrue(
          runs.every(
            ({ limitedByBudget, status }) =>
              status !== "running" && (status !== "starting" || limitedByBudget === true),
          ),
        );
      });
      const minuteByMinute = Array.from({ length: 20 }, () => [
        Story.advance("1 minute"),
        Story.runTurns((threadId, text) => {
          if (threadId === thread) received.push(text);
          return [
            Provider.assistantMessage(threadId, `DONE ${threadId}.`),
            Provider.turnCompleted(threadId),
          ];
        }),
      ]).flat();
      const end = {
        opens: setClosedLonger(false),
        resume: Story.when(Thread.budgetResume(thread)),
      };
      return {
        story: Story.make({
          name,
          continueThreadsAfterServerUpdate: false,
          gatewayCause: () => ({
            by: "keyBudget",
            opensAt: (isClosedLonger ? 100 * 60 : 30) * MINUTE_MS,
          }),
        }),
        closesLonger: setClosedLonger(true),
        pausedUntilBothAreOver: [
          Story.when(Thread.budgetPause(thread)),
          Story.advance("5 minutes"),
          end[order[0]],
          Story.advance("20 minutes"),
          waitsForTheOther,
          end[order[1]],
          ...minuteByMinute,
        ],
        received,
      };
    };

    it.effect("a sub-agent's work goes on once, and its parent hears the result alone", () => {
      const parent = Thread.ref("both-held-parent");
      const child = Thread.ref("both-held-child");
      const { closesLonger, pausedUntilBothAreOver, received, story } = heldThenPaused(
        "pause-held-start",
        child,
      );
      return story(
        delegated(parent, child),
        Story.emit(Provider.turnFailed(child, refused)),
        closesLonger,
        Story.advance("31 minutes"),
        Story.runs(child, ["failed", "starting"]),
        pausedUntilBothAreOver,
        Story.runs(child, ["failed", "interrupted", "completed"]),
        Story.runs(parent, ["completed", "completed"]),
        taskStatuses(parent, ["completed"]),
        Story.projection(child, () => {
          assert.equal(received.length, 1);
          assert.include(received[0], goesOn);
        }),
      );
    });

    it.effect("an agent's message nobody read yet reaches the agent once", () => {
      const thread = Thread.ref("both-held-message");
      const refusedBefore = Thread.ref("both-refused-before");
      const { closesLonger, pausedUntilBothAreOver, received, story } = heldThenPaused(
        "pause-held-message",
        thread,
      );
      return story(
        Story.runningTurn(thread, "First"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.runningTurn(refusedBefore, "Other work"),
        Story.emit(Provider.turnFailed(refusedBefore, refused)),
        closesLonger,
        Story.advance("1 minute"),
        Story.when(Thread.send(thread, "From an agent", fromAgent)),
        Story.runs(thread, ["completed", "starting"]),
        pausedUntilBothAreOver,
        Story.projection(thread, () => {
          assert.equal(received.length, 1);
          assert.include(received[0], "From an agent");
        }),
      );
    });
  });
});
