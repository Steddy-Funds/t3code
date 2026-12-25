import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
  type GatewayLogins,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import {
  FAKE_GATEWAY_URL,
  FAKE_MANAGER_KEY,
  FAKE_READER_KEY,
  fakeBudgets,
  fakeClaudeBudget,
  loginStatus,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "./GatewayBudgetConnection.ts";
import * as GatewayBudgetFirstRead from "./GatewayBudgetFirstRead.ts";
import * as GatewayBudgetMessenger from "./GatewayBudgetMessenger.ts";
import * as GatewayBudgetOpenings from "./GatewayBudgetOpenings.ts";
import * as GatewayLoginsState from "./GatewayLoginsState.ts";

const START = "2030-01-01T15:00:00Z";
const OLD = "2030-01-01T14:00:00Z";
const managingThreadId = ThreadId.make("thread:budget");
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const saved: { url: string; key: string; managingThreadId: string } = {
  url: FAKE_GATEWAY_URL,
  key: FAKE_MANAGER_KEY,
  managingThreadId,
};

const after = (minutes: number) =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(START), { minutes }));

const refusedKey = (id: string, at: string) => ({
  id,
  at,
  kind: "guaranteed_refused",
  provider: "claude",
  key: "builders",
  reason: "pace",
});

const spareOpen = (since: string, fields: object = {}) => ({
  spare: {
    ...(fakeClaudeBudget.spare as object),
    open: true,
    since,
    usd_now: 60,
    ...fields,
  },
});

const spareClosed = (since: string, closedAt: string, reason = "used") =>
  spareOpen(since, { open: false, usd_now: 0, last_closed_at: closedAt, closed_reason: reason });

const signedOut = (index: string, since: string) => ({
  ...loginStatus("a…@example.com", index, 22),
  sign_in_needed_since: since,
});

const withServer = <A, E, R>(
  name: string,
  test: (server: Effect.Success<ReturnType<typeof startServer>>) => Effect.Effect<A, E, R>,
  gatewayBudget: Partial<typeof saved> = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(START));
    const cwd = yield* checkpointWorkspace(`gateway-budget-${name}`);
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const layer = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: `t3-gateway-budget-${name}-`,
      name: `gateway-budget-${name}`,
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
      settings: { gatewayBudget: { ...saved, ...gatewayBudget } },
    });
    return yield* startServer(cwd, turns).pipe(Effect.flatMap(test), Effect.provide(layer));
  });

const startServer = Effect.fnUntraced(function* (
  cwd: string,
  turns: ReadonlyArray<McpToolkitSupport.ScriptedStartedTurn>,
) {
  const gateway = makeFakeBudgetGateway();
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const opened: Array<GatewayBudgetOpenings.GatewayBudgetOpening> = [];
  const meanwhile: { run: Effect.Effect<void> } = { run: Effect.void };
  const layerHttpClient = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(
      HttpClient.HttpClient,
      HttpClient.tapRequest(() => Effect.suspend(() => meanwhile.run)),
    ),
  ).pipe(Layer.provide(gateway.layer));
  const createThread = (threadId: ThreadId, title: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:budget"),
      title,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
  yield* createThread(managingThreadId, "Budget");
  const refuse = Effect.fnUntraced(function* (
    title: string,
    resetAt: string | null,
    parentThreadId?: ThreadId,
  ) {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make(`thread:${title}`);
    yield* createThread(threadId, title);
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    if (parentThreadId !== undefined)
      yield* events.write({
        events: [
          {
            id: EventId.make(`event:child:${title}`),
            type: "thread.created",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...thread,
              lineage: { ...thread.lineage, parentThreadId, relationshipToParent: "subagent" },
            },
          },
        ],
      });
    const from = yield* events.latestSequence();
    const seen = (isIt: (event: OrchestrationV2DomainEvent) => boolean) =>
      orchestrator.streamDomainEventsFrom(from).pipe(
        Stream.filter((event) => event.threadId === threadId && isIt(event)),
        Stream.take(1),
        Stream.runDrain,
      );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`ask:${title}`),
      threadId,
      messageId: MessageId.make(`message:${title}`),
      text: "Go",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* seen(
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
    );
    const started = turns.findLast(({ turn }) => turn.threadId === threadId);
    if (started === undefined) return yield* Effect.die("the turn has not started");
    const { turn } = started;
    yield* Queue.offer(started.events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThread.id,
      providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
      runOrdinal: turn.runOrdinal,
      threadDisposition: "reusable",
      status: "failed",
      failureItemOrdinal: 1,
      failure: {
        class: "usage_limit",
        outage: "key_budget",
        message: "You've hit your usage limit.",
        code: null,
        retryable: false,
        resetAt,
      },
    });
    yield* seen((event) => event.type === "run.updated" && event.payload.status === "failed");
    yield* worker.drain();
    return threadId;
  });
  const parts = Layer.mergeAll(
    GatewayBudgetConnection.layer,
    GatewayBudgetFirstRead.layer,
    GatewayLoginsState.layer,
    Layer.succeed(
      GatewayBudgetOpenings.GatewayBudgetOpenings,
      GatewayBudgetOpenings.GatewayBudgetOpenings.of({
        opened: (opening) => Effect.sync(() => void opened.push(opening)),
      }),
    ),
  ).pipe(
    Layer.provideMerge(GatewayBudgetClient.layer),
    Layer.provide(layerHttpClient),
    Layer.provide(SecretResolver.layer),
  );
  const start = Effect.gen(function* () {
    const { poll } = yield* GatewayBudgetMessenger.make;
    const { changes } = yield* GatewayLoginsState.GatewayLoginsState;
    return { poll, loginChanges: changes };
  }).pipe(Effect.provide(parts, { local: true }));
  const startPolling = Effect.map(start, ({ poll }) => poll);
  const startWatchingLogins = Effect.gen(function* () {
    const { poll, loginChanges } = yield* start;
    const learned = yield* Queue.unbounded<GatewayLogins | null>();
    yield* loginChanges.pipe(
      Stream.runForEach((logins) => Queue.offer(learned, logins)),
      Effect.forkScoped({ startImmediately: true }),
    );
    return { poll, nextLogins: Queue.take(learned) };
  });
  const show = Effect.fnUntraced(function* (claude: object, fields: object = {}) {
    gateway.budgets = {
      ...fakeBudgets,
      now: DateTime.formatIso(yield* DateTime.now),
      providers: [{ ...fakeClaudeBudget, ...claude }],
      ...fields,
    };
  });
  const told = Effect.map(orchestrator.getThreadProjection(managingThreadId), ({ messages }) =>
    messages.filter(({ text }) => text.includes("t3_gateway_budget")).map(({ text }) => text),
  );
  const nextRead = (poll: Effect.Effect<void>, claude: object, fields: object = {}) =>
    TestClock.adjust("1 minute").pipe(
      Effect.andThen(show(claude, fields)),
      Effect.andThen(poll),
      Effect.andThen(told),
    );
  return {
    gateway,
    meanwhile,
    opened,
    orchestrator,
    startPolling,
    startWatchingLogins,
    show,
    told,
    nextRead,
    refuse,
  };
});

const setQuestion = Effect.fnUntraced(function* (status: "pending" | "resolved") {
  const events = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* events.write({
    events: [
      {
        id: EventId.make(`event:question:${status}`),
        type: "runtime-request.updated",
        threadId: managingThreadId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:question"),
          nodeId: NodeId.make("node:question"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
        },
      },
    ],
  });
});

const startsWith = (texts: ReadonlyArray<string>, openings: ReadonlyArray<string>) =>
  assert.deepEqual(
    texts.map((text, index) => text.slice(0, openings[index]?.length ?? 12)),
    [...openings],
  );

describe("GatewayBudgetMessenger", () => {
  it.effect("tells an opening and its close once, also after a restart or a lost file", () =>
    withServer("once", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        const open = spareOpen(after(1));
        yield* nextRead(poll, open);
        startsWith(yield* nextRead(poll, open), ["SPARE OPEN"]);

        const restarted = yield* startPolling;
        startsWith(yield* nextRead(restarted, open), ["SPARE OPEN"]);
        const closed = spareClosed(after(1), after(4), "swarm_back");
        startsWith(yield* nextRead(restarted, closed), ["SPARE OPEN", "SPARE CLOSED"]);

        const { stateDir } = yield* ServerConfig.ServerConfig;
        const file = (yield* Path.Path).join(stateDir, "gateway-budget.json");
        yield* (yield* FileSystem.FileSystem).remove(file);
        const withoutFile = yield* startPolling;
        startsWith(yield* nextRead(withoutFile, closed), ["SPARE OPEN", "SPARE CLOSED"]);
      }),
    ),
  );

  it.effect("sends one message when two servers' polls read the same event at once", () =>
    withServer("race", ({ startPolling, nextRead, show, told }) =>
      Effect.gen(function* () {
        const polls = [yield* startPolling, yield* startPolling];
        yield* show(spareOpen(after(0)));
        yield* Effect.all(polls, { concurrency: "unbounded" });
        startsWith(yield* told, ["SPARE OPEN"]);
        startsWith(yield* nextRead(polls[0]!, spareOpen(after(0))), ["SPARE OPEN"]);
      }),
    ),
  );

  it.effect("tells a new server nothing old, and each event after its first read", () =>
    withServer("first-read", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        const old = refusedKey("kb-1", OLD);
        const closed = spareClosed("2030-01-01T12:00:00Z", OLD);
        assert.deepEqual(yield* nextRead(poll, closed, { events: [old] }), []);

        const restarted = yield* startPolling;
        const events = [old, refusedKey("kb-2", after(2))];
        startsWith(yield* nextRead(restarted, closed, { events }), ["NEEDS YOU"]);
        startsWith(yield* nextRead(restarted, closed, { events }), ["NEEDS YOU"]);
      }),
    ),
  );

  it.effect("holds an opening within an hour of a close until that hour is over", () =>
    withServer("reopened", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        const flicker = { last_closed_at: after(0) };
        assert.deepEqual(yield* nextRead(poll, spareOpen(after(1), flicker)), []);
        assert.deepEqual(yield* nextRead(poll, spareClosed(after(1), after(2))), []);

        const reopened = spareOpen(after(3), { last_closed_at: after(2) });
        assert.deepEqual(yield* nextRead(poll, reopened), []);
        const restarted = yield* startPolling;
        assert.deepEqual(yield* nextRead(restarted, reopened), []);
        yield* TestClock.adjust("57 minutes");
        startsWith(yield* nextRead(restarted, reopened), ["SPARE OPEN"]);
        startsWith(yield* nextRead(restarted, reopened), ["SPARE OPEN"]);
      }),
    ),
  );

  it.effect("says nothing of an opening that ended before an amount came", () =>
    withServer("stale", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        assert.deepEqual(yield* nextRead(poll, spareOpen(after(1), { usd_now: null })), []);
        assert.deepEqual(yield* nextRead(poll, spareClosed(after(1), after(2), "stale")), []);
      }),
    ),
  );

  it.effect("queues its message behind a running turn", () =>
    withServer("running", ({ orchestrator, startPolling, nextRead }) =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const events = yield* EventSink.EventSinkV2;
        const isRunning = (event: OrchestrationV2DomainEvent) =>
          event.type === "provider-turn.updated" && event.payload.status === "running";
        const running = yield* orchestrator
          .streamDomainEventsFrom(yield* events.latestSequence())
          .pipe(Stream.filter(isRunning), Stream.take(1), Stream.runDrain, Effect.forkScoped);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("user-asks"),
          threadId: managingThreadId,
          messageId: MessageId.make("message:user-asks"),
          text: "What is left today?",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(running);

        const poll = yield* startPolling;
        startsWith(yield* nextRead(poll, spareOpen(after(1))), ["SPARE OPEN"]);
        yield* worker.drain();
        const { runs } = yield* orchestrator.getThreadProjection(managingThreadId);
        assert.deepEqual(
          runs.map(({ status }) => status),
          ["running", "queued"],
        );
      }),
    ),
  );

  it.effect(
    "tells once of threads the budget left stopped, and of a parent's or a user's not",
    () =>
      withServer("left-stopped", ({ orchestrator, startPolling, nextRead, refuse }) =>
        Effect.gen(function* () {
          const stops = Effect.map(
            orchestrator.getThreadProjection(managingThreadId),
            ({ messages }) =>
              messages.flatMap(({ text }) =>
                text.startsWith("LEFT STOPPED") ? [text.split("\n").slice(1, -1)] : [],
              ),
          );
          const poll = yield* startPolling;
          yield* refuse("first", after(30));
          const byUser = yield* refuse("by-user", after(30));
          const { runs } = yield* orchestrator.getThreadProjection(byUser);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("user-stops"),
            threadId: byUser,
            limitRecovery: { runId: runs[0]!.id, resetAt: after(30), autoResume: false },
          });
          yield* refuse("child", after(30), managingThreadId);
          yield* refuse("second", after(30));
          yield* nextRead(poll, {});
          assert.deepEqual(yield* stops, []);

          yield* TestClock.adjust("25 hours");
          yield* orchestrator.settleBudgetPauses;
          const both = [
            "- thread:first, stopped 2030-01-01T15:00Z: first",
            "- thread:second, stopped 2030-01-01T15:00Z: second",
          ];
          yield* nextRead(poll, {});
          assert.deepEqual(yield* stops, [both]);
          const restarted = yield* startPolling;
          yield* nextRead(restarted, {});
          yield* nextRead(restarted, {});
          assert.deepEqual(yield* stops, [both]);

          yield* refuse("third", null);
          yield* nextRead(restarted, {});
          assert.deepEqual(yield* stops, [both]);
          yield* TestClock.adjust("25 hours");
          yield* orchestrator.settleBudgetPauses;
          yield* nextRead(restarted, {});
          assert.deepEqual(yield* stops, [
            both,
            ["- thread:third, stopped 2030-01-02T16:04Z: third"],
          ]);
        }),
      ),
  );

  it.effect("reads at most once a minute, whatever the gateway answers", () =>
    withServer("faults", ({ gateway, startPolling, show, told }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        const answers = (status: number, body: string) =>
          ({ _tag: "Answers", status, body }) as const;
        yield* show({}, { surprise: true, events: [{ ...refusedKey("kb-1", OLD), kind: "new" }] });
        for (const fault of [
          null,
          { _tag: "Down" } as const,
          answers(401, "{}"),
          answers(404, "404 page not found"),
          answers(500, "<html>"),
          answers(200, '{"version":2}'),
          answers(200, '{"version":1,"enabled":false}'),
          answers(200, "{}"),
        ]) {
          gateway.fault = fault;
          gateway.requests.length = 0;
          for (let tick = 0; tick < 12; tick++) {
            yield* poll;
            yield* TestClock.adjust("5 seconds");
          }
          assert.lengthOf(gateway.requests, 1);
        }
        assert.deepEqual(yield* told, []);
      }),
    ),
  );

  it.effect("gives up on a gateway that never answers", () =>
    withServer("hangs", ({ gateway, startPolling, show, told, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        yield* show(spareOpen(after(0)));
        gateway.fault = { _tag: "Hangs" };
        const polling = yield* Effect.forkChild(poll);
        while (polling.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
        assert.lengthOf(gateway.requests, 1);
        assert.deepEqual(yield* told, []);
        gateway.fault = null;
        startsWith(yield* nextRead(poll, spareOpen(after(0))), ["SPARE OPEN"]);
      }),
    ),
  );

  it.effect("holds messages during a question to the user, and drops what ended meanwhile", () =>
    withServer("question", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        yield* nextRead(poll, {});
        yield* setQuestion("pending");
        const refused = { events: [refusedKey("kb-1", after(2))] };
        assert.deepEqual(yield* nextRead(poll, spareOpen(after(2)), refused), []);
        const closed = spareClosed(after(2), after(3));
        assert.deepEqual(yield* nextRead(poll, closed, refused), []);

        yield* setQuestion("resolved");
        startsWith(yield* nextRead(poll, closed, refused), ["NEEDS YOU"]);
        startsWith(yield* nextRead(poll, closed, refused), ["NEEDS YOU"]);
      }),
    ),
  );

  it.effect("holds messages when the question comes while the gateway answers", () =>
    withServer("late-question", ({ meanwhile, startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        const events = yield* Effect.context<EventSink.EventSinkV2>();
        meanwhile.run = setQuestion("pending").pipe(Effect.provideContext(events), Effect.orDie);
        assert.deepEqual(yield* nextRead(poll, spareOpen(after(1))), []);
        meanwhile.run = Effect.void;
        yield* setQuestion("resolved");
        startsWith(yield* nextRead(poll, spareOpen(after(1))), ["SPARE OPEN"]);
      }),
    ),
  );

  it.effect("leaves the server's own key out when the gateway repeats it", () =>
    withServer("own-key", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const poll = yield* startPolling;
        yield* nextRead(poll, {});
        const refused = {
          id: "kb-1",
          at: after(2),
          kind: "change_refused",
          key: "builders",
          detail: { message: `not with ${FAKE_MANAGER_KEY}, ask first` },
        };
        const [text] = yield* nextRead(poll, {}, { events: [refused] });
        assert.include(text, "not with [key], ask first");
        assert.notInclude(text, FAKE_MANAGER_KEY);
      }),
    ),
  );

  it.effect("sends a message again that the thread couldn't take, once it can", () =>
    withServer("refused", ({ startPolling, nextRead }) =>
      Effect.gen(function* () {
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const poll = yield* startPolling;
        const open = spareOpen(after(1));
        const release = yield* tracker.holdWorkspace(managingThreadId);
        for (let minute = 0; minute < 60; minute++) {
          assert.deepEqual(yield* nextRead(poll, open), []);
        }
        const tries = yield* Effect.forEach(
          ["", ...Array.from({ length: 12 }, (_, index) => `:retry-${index + 1}`)],
          (suffix) =>
            receipts.getByCommandId(
              CommandId.make(`server:gateway-budget:spare-open:claude:${after(1)}${suffix}`),
            ),
        );
        assert.lengthOf(tries.filter(Option.isSome), 6);

        yield* release;
        yield* TestClock.adjust("1 hour");
        const restarted = yield* startPolling;
        startsWith(yield* nextRead(restarted, open), ["SPARE OPEN"]);
        yield* TestClock.adjust("1 hour");
        startsWith(yield* nextRead(yield* startPolling, open), ["SPARE OPEN"]);
        const closed = spareClosed(after(1), after(200));
        startsWith(yield* nextRead(restarted, closed), ["SPARE OPEN", "SPARE CLOSED"]);
      }),
    ),
  );

  it.effect("logs one line when messages stop, and one when they come again", () =>
    withServer("spells", ({ gateway, startPolling, nextRead }) => {
      const lines: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        const [line] = Array.isArray(message) ? message : [message];
        if (String(line).startsWith("gateway-budget.")) lines.push(line);
      });
      return Effect.gen(function* () {
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const poll = yield* startPolling;
        yield* nextRead(poll, {});
        gateway.fault = { _tag: "Down" };
        for (let minute = 0; minute < 5; minute++) yield* nextRead(poll, {});
        assert.deepEqual(lines, ["gateway-budget.no-messages"]);
        gateway.fault = null;
        yield* nextRead(poll, {});
        yield* nextRead(poll, {});
        assert.deepEqual(lines, ["gateway-budget.no-messages", "gateway-budget.messages-again"]);

        lines.length = 0;
        const release = yield* tracker.holdWorkspace(managingThreadId);
        const open = spareOpen(after(1));
        for (let minute = 0; minute < 5; minute++) yield* nextRead(poll, open);
        assert.deepEqual(lines, ["gateway-budget.no-messages"]);
        yield* release;
        yield* TestClock.adjust("1 hour");
        startsWith(yield* nextRead(poll, open), ["SPARE OPEN"]);
        assert.deepEqual(lines, ["gateway-budget.no-messages", "gateway-budget.messages-again"]);
      }).pipe(Effect.provide(Logger.layer([logger])));
    }),
  );

  const readsInThreeMinutes = Effect.fnUntraced(function* (
    { requests }: ReturnType<typeof makeFakeBudgetGateway>,
    poll: Effect.Effect<void>,
  ) {
    requests.length = 0;
    for (let tick = 0; tick < 36; tick++) {
      yield* poll;
      yield* TestClock.adjust("5 seconds");
    }
    return requests.length;
  });

  it.effect("reads once a minute for its messages and the logins together", () =>
    withServer("one-read", ({ gateway, startWatchingLogins, show, told }) =>
      Effect.gen(function* () {
        const { poll, nextLogins } = yield* startWatchingLogins;
        yield* show({ ...spareOpen(after(0)), logins: [signedOut("1", after(0))] });
        assert.equal(yield* readsInThreeMinutes(gateway, poll), 3);
        startsWith(yield* told, ["SPARE OPEN"]);
        assert.lengthOf((yield* nextLogins)?.needingUser ?? [], 1);
      }),
    ),
  );

  it.effect.each([
    { gone: "archived", type: "thread.archive" as const },
    { gone: "deleted", type: "thread.delete" as const },
  ])("only reads the logins for a managing thread that is $gone", ({ type }) =>
    withServer("no-thread", ({ gateway, opened, orchestrator, startWatchingLogins, show, told }) =>
      Effect.gen(function* () {
        const { poll, nextLogins } = yield* startWatchingLogins;
        yield* orchestrator.dispatch({
          type,
          commandId: CommandId.make("put-managing-thread-away"),
          threadId: managingThreadId,
        });
        yield* show({ ...spareOpen(after(0)), logins: [signedOut("1", after(0))] });
        assert.equal(yield* readsInThreeMinutes(gateway, poll), 3);
        assert.lengthOf((yield* nextLogins)?.needingUser ?? [], 1);
        assert.lengthOf(opened, 0);
        if (type === "thread.archive") assert.deepEqual(yield* told, []);
      }),
    ),
  );

  it.effect.each([
    { setting: "no thread", gatewayBudget: { managingThreadId: "" }, reads: 3 },
    {
      setting: "another server's thread",
      gatewayBudget: { managingThreadId: "thread:elsewhere" },
      reads: 3,
    },
    { setting: "no address", gatewayBudget: { url: "" }, reads: 0 },
  ])("reads $reads times in three minutes with $setting set", ({ gatewayBudget, reads }) =>
    withServer(
      "not-set",
      ({ gateway, opened, startPolling, show, told }) =>
        Effect.gen(function* () {
          const poll = yield* startPolling;
          yield* show(spareOpen(after(0)));
          assert.equal(yield* readsInThreeMinutes(gateway, poll), reads);
          assert.lengthOf(opened, 0);
          assert.deepEqual(yield* told, []);
        }),
      gatewayBudget,
    ),
  );

  it.effect("keeps the logins over a read that fails, and tells none from not known", () =>
    withServer("logins", ({ gateway, startWatchingLogins, nextRead }) =>
      Effect.gen(function* () {
        const { poll, nextLogins } = yield* startWatchingLogins;
        const first = signedOut("1", after(1));
        const second = {
          ...loginStatus("b…@example.com", "2", 40),
          sign_in_needed_since: null,
          provider_hold: { reason: "terms", since: after(2) },
        };
        const firstTold = {
          vendor: "claude",
          maskedLogin: "a…@example.com",
          index: "1",
          signInNeededSince: after(1),
        };
        const host = "gateway.example.test";
        yield* nextRead(poll, { logins: [first] });
        assert.deepEqual(yield* nextLogins, { host, needingUser: [firstTold] });

        for (const fault of [
          { _tag: "Down" } as const,
          { _tag: "Answers", status: 500, body: "<html>" } as const,
          { _tag: "Answers", status: 200, body: "{}" } as const,
        ]) {
          gateway.fault = fault;
          yield* nextRead(poll, { logins: [] });
        }
        gateway.fault = null;
        yield* nextRead(poll, { logins: [first, second] });
        assert.deepEqual(yield* nextLogins, {
          host,
          needingUser: [
            firstTold,
            {
              vendor: "claude",
              maskedLogin: "b…@example.com",
              index: "2",
              hold: { reason: "terms", since: after(2) },
            },
          ],
        });

        yield* nextRead(poll, { logins: [{ ...first, sign_in_needed_since: null }] });
        assert.deepEqual(yield* nextLogins, { host, needingUser: [] });
        yield* nextRead(poll, {});
        assert.isNull(yield* nextLogins);

        const restarted = yield* startWatchingLogins;
        gateway.fault = { _tag: "Down" };
        yield* nextRead(restarted.poll, { logins: [first] });
        gateway.fault = null;
        yield* nextRead(restarted.poll, { logins: [first] });
        assert.deepEqual(yield* restarted.nextLogins, { host, needingUser: [firstTold] });
      }),
    ),
  );

  it.effect("marks a login that is switched off, and takes a new reason for on hold", () =>
    withServer("login-kinds", ({ startWatchingLogins, nextRead }) =>
      Effect.gen(function* () {
        const { poll, nextLogins } = yield* startWatchingLogins;
        const provider_hold = { reason: "a_later_reason", since: after(0) };
        yield* nextRead(poll, {
          logins: [
            { ...signedOut("1", after(0)), enabled: false },
            { ...loginStatus("b…@example.com", "2", 40), provider_hold },
            { ...loginStatus("c…@example.com", "3", 40), sign_in_needed_since: "soon" },
          ],
        });
        assert.deepEqual((yield* nextLogins)?.needingUser, [
          {
            vendor: "claude",
            maskedLogin: "a…@example.com",
            index: "1",
            signInNeededSince: after(0),
            switchedOff: true,
          },
          {
            vendor: "claude",
            maskedLogin: "b…@example.com",
            index: "2",
            hold: { reason: "account_on_hold", since: after(0) },
          },
        ]);
      }),
    ),
  );

  it.effect("passes on the dashboard's address with its # part, and no other kind of address", () =>
    withServer("dashboard", ({ startWatchingLogins, nextRead }) =>
      Effect.gen(function* () {
        const { poll, nextLogins } = yield* startWatchingLogins;
        const page = "https://dashboard.gateway.example/management.html#/oauth";
        const given = [
          page,
          "https://dashboard.gateway.example/",
          null,
          "http://dashboard.gateway.example/",
          "https://someone@dashboard.gateway.example/",
          "https://someone:word@dashboard.gateway.example/",
          "https://dashboard.gateway.example/?key=1#/oauth",
          "javascript:alert(1)",
          "https://",
          7,
        ];
        const passedOn: Array<string | undefined> = [];
        for (const [index, dashboard_url] of given.entries()) {
          const logins = [signedOut("1", after(index - given.length))];
          yield* nextRead(poll, { logins }, { dashboard_url });
          passedOn.push((yield* nextLogins)?.dashboardUrl);
        }
        assert.deepEqual(passedOn, [
          page,
          "https://dashboard.gateway.example/",
          ...given.slice(2).map(() => undefined),
        ]);
      }),
    ),
  );

  it.effect("asks a reader's key again only after an hour, and sends nothing", () =>
    withServer(
      "reader",
      ({ gateway, startPolling, nextRead }) =>
        Effect.gen(function* () {
          const poll = yield* startPolling;
          for (let minute = 0; minute < 60; minute++) {
            assert.deepEqual(yield* nextRead(poll, spareOpen(after(1))), []);
          }
          assert.lengthOf(gateway.requests, 1);
          yield* nextRead(poll, spareOpen(after(1)));
          assert.lengthOf(gateway.requests, 2);
        }),
      { key: FAKE_READER_KEY },
    ),
  );

  it.effect("passes on each opening of a pot once, and one that is open at the start", () =>
    withServer("openings", ({ opened, startPolling, nextRead }) =>
      Effect.gen(function* () {
        const pot = { usd: 9, cap_usd: 210, opens_at: null, low_since: null };
        const poll = yield* startPolling;
        yield* nextRead(poll, {});
        assert.lengthOf(opened, 0);
        yield* nextRead(poll, { pot });
        yield* nextRead(poll, { pot });
        yield* nextRead(poll, { pot: null });
        yield* nextRead(poll, { pot });
        assert.deepEqual(opened, [{ gatewayUrl: FAKE_GATEWAY_URL, provider: "claude" }]);
        yield* nextRead(poll, {});
        yield* nextRead(poll, {}, { limits: { on: false } });
        assert.lengthOf(opened, 2);
        yield* nextRead(yield* startPolling, { pot });
        assert.lengthOf(opened, 3);
      }),
    ),
  );
});
