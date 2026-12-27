import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  type MailDetail,
  MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  pauseOf,
  RunId,
  type ThreadBudget,
  ThreadBudgetError,
  ThreadBudgetId,
  ThreadId,
  type ThreadQuickActions,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { budgetGoOnActions } from "@t3tools/shared/threadBudgetGoOn";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type { ChildKey } from "../appKeys/GatewayChildKeys.ts";
import * as ThreadAppUsage from "../appKeys/ThreadAppUsage.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { senderMachine } from "../mailbox/LinkedMachines.testkit.ts";
import { says, untilMailIs, words } from "../mailbox/Mailbox.testkit.ts";
import { MailDraftRefusedError, MailFromT3 } from "../mailbox/MailOutbox.ts";
import { findMailIn } from "../mailbox/mailSentFromHere.ts";
import { OutboxStore } from "../mailbox/OutboxStore.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import { FindMailSentFromHere } from "../orchestration-v2/QuickActions.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import { pausedByBudget } from "../orchestration-v2/ThreadPause.ts";
import * as ThreadPauseService from "../orchestration-v2/ThreadPauseService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkStops from "../auth/LinkStops.ts";
import * as BudgetAppKeys from "./BudgetAppKeys.ts";
import * as UserClock from "../userClock/UserClock.ts";
import { breakdownOf } from "./budgetBreakdown.ts";
import * as BudgetCounting from "./BudgetCounting.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import * as BudgetLinesHere from "./BudgetLinesHere.ts";
import * as BudgetLinks from "./BudgetLinks.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import * as BudgetPauses from "./BudgetPauses.ts";
import * as BudgetQuickAction from "./BudgetQuickAction.ts";
import * as BudgetStore from "./BudgetStore.ts";
import * as BudgetTurnLine from "./BudgetTurnLine.ts";
import { stopsByThread } from "./budgetSets.ts";
import type { ThreadBudgetBy } from "./ThreadBudgets.ts";
import * as ThreadBudgetsLive from "./ThreadBudgetsLive.ts";
import * as ThreadBudgetWorker from "./ThreadBudgetWorker.ts";

const HERE = EnvironmentId.make("environment-here");
const THERE = EnvironmentId.make("environment-there");
const BEHIND = EnvironmentId.make("environment-behind");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const sessionOf = (id: ProviderSessionId, now: DateTime.Utc) => ({
  id,
  driver,
  providerInstanceId: instanceId,
  status: "running" as const,
  cwd: process.cwd(),
  model: modelSelection.model,
  capabilities: CodexProviderCapabilities,
  extensionStatuses: [],
  createdAt: now,
  updatedAt: now,
  lastError: null,
});
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: ({ providerSessionId }) =>
    DateTime.now.pipe(
      Effect.map(
        (now) =>
          ({
            instanceId,
            driver,
            providerSessionId,
            providerSession: sessionOf(providerSessionId, now),
            events: Stream.never,
          }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
      ),
    ),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerServer = Layer.mergeAll(
  ThreadPauseService.layer,
  RuntimeLayer.layerEventSink,
  IdAllocator.layer,
).pipe(
  Layer.provideMerge(
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-budgets" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ),
  Layer.provideMerge(BudgetQuickAction.layer.pipe(Layer.provide(BudgetFigures.layer))),
  Layer.provideMerge(BudgetStore.layer),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(ThreadAppUsage.layer),
  Layer.provideMerge(ServerSettings.layerTest({})),
  Layer.provideMerge(UserClock.layerOf({ timeZone: "America/New_York", hour12: true })),
  Layer.provideMerge(layerDatabase),
  Layer.provideMerge(NodeCrypto.layer),
);

interface Cost {
  readonly threadId: ThreadId;
  readonly usd: number;
  readonly atMs: number;
  readonly app?: string;
}

const makeWorld = () => ({
  costs: [] as Array<Cost>,
  managerOf: new Map<ThreadId, ThreadId>(),
  machineOf: new Map<ThreadId, EnvironmentId>(),
  silent: new Set<EnvironmentId>(),
  withoutTask: new Set<ThreadId>(),
  answers: Effect.void as Effect.Effect<void>,
  reads: 0,
  asked: [] as ReadonlyArray<ThreadId>,
  writes: 0,
  failsToSend: false,
  failsToWrite: false,
  failsToCount: false,
  countsFromEarlierMs: 0,
  resumed: [] as ThreadId[],
  pausedAtUsd: new Map<ThreadId, number | undefined>(),
  failsToStop: new Set<ThreadId>(),
  turnsEndBeforeSteer: false,
  appKeyStops: new Map() as ReturnType<typeof stopsByThread>,
});
type World = ReturnType<typeof makeWorld>;

const countingOf = (world: World) =>
  BudgetCounting.rememberingLast((asks) =>
    Effect.suspend(() => {
      world.reads += 1;
      world.asked = asks.map(({ threadId }) => threadId);
      if (world.failsToCount)
        return Effect.fail(new ThreadBudgetError({ reason: "failed", detail: "no answer" }));
      const isUnder = (threadId: ThreadId, top: ThreadId): boolean => {
        const manager = world.managerOf.get(threadId);
        return threadId === top || (manager !== undefined && isUnder(manager, top));
      };
      const counts = new Map(
        asks.map(({ threadId, since }): [ThreadId, BudgetCounting.BudgetCount] => {
          const machineOf = (id: ThreadId) => world.machineOf.get(id) ?? HERE;
          const costs = world.costs.filter(
            (cost) =>
              isUnder(cost.threadId, threadId) &&
              !world.silent.has(machineOf(cost.threadId)) &&
              (since === null || cost.atMs >= since.epochMilliseconds - world.countsFromEarlierMs),
          );
          const sumOf = (some: ReadonlyArray<Cost>) => some.reduce((sum, { usd }) => sum + usd, 0);
          const turns = costs.filter(({ app }) => app === undefined);
          const calls = costs.filter(({ app }) => app !== undefined);
          const agents = [...new Set(turns.map((cost) => cost.threadId))].filter(
            (id) => id !== threadId,
          );
          const machines = [...new Set(costs.map((cost) => machineOf(cost.threadId)))].filter(
            (id) => id !== HERE,
          );
          return [
            threadId,
            {
              usedUsd: sumOf(costs),
              ownUsd: sumOf(turns.filter((cost) => cost.threadId === threadId)),
              isPartial: world.silent.size > 0,
              agents: agents.map((id) => ({
                environmentId: machineOf(id),
                threadId: id,
                title: id,
                usedUsd: sumOf(turns.filter((cost) => cost.threadId === id)),
                isSettled: world.withoutTask.has(id),
              })),
              unnamedAgents: 0,
              apps: [...new Set(calls.map(({ app }) => app!))].map((label) => {
                const own = calls.filter(({ app }) => app === label);
                return { label, usedUsd: sumOf(own), calls: own.length };
              }),
              machines: machines.map((id) => ({
                environmentId: id,
                costUsd: sumOf(costs.filter((cost) => machineOf(cost.threadId) === id)),
              })),
              roots: [],
              unpricedModels: [],
              uncounted: [...world.silent].map((id) => ({ environmentId: id, label: id })),
            },
          ];
        }),
      );
      return Effect.as(world.answers, counts);
    }),
  );

const startServer = (world: World) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const figures = yield* BudgetFigures.make;
    const pauses = yield* BudgetPauses.make.pipe(
      Effect.provideService(BudgetFigures.BudgetFigures, figures),
    );
    const counting = yield* countingOf(world);
    const watched: Orchestrator.OrchestratorV2["Service"] = {
      ...orchestrator,
      dispatch: (command) => {
        if (command.type === "thread.budget.write") world.writes += 1;
        if (command.type === "message.dispatch" && world.failsToSend)
          return Effect.die("the server went down");
        if (command.type === "thread.budget.write" && world.failsToWrite)
          return orchestrator.dispatch({ ...command, basedOn: null });
        if (
          command.type === "message.dispatch" &&
          command.dispatchMode.type === "steer_active" &&
          world.turnsEndBeforeSteer
        )
          return orchestrator.dispatch({
            ...command,
            dispatchMode: { ...command.dispatchMode, targetRunId: RunId.make("run:over") },
          });
        return orchestrator.dispatch(command);
      },
    };
    const layer = Layer.mergeAll(
      Layer.succeed(Orchestrator.OrchestratorV2, watched),
      Layer.succeed(BudgetFigures.BudgetFigures, figures),
      Layer.succeed(BudgetCounting.BudgetCounting, counting),
      Layer.succeed(BudgetPauses.BudgetPauses, {
        ...pauses,
        goOn: (at) =>
          pauses
            .goOn(at)
            .pipe(Effect.tap(() => Effect.sync(() => world.resumed.push(at.threadId)))),
        stop: (at, reason) =>
          world.failsToStop.has(at.threadId)
            ? Effect.die("still making its sandbox")
            : threadOf(at.threadId).pipe(
                Effect.orDie,
                Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
                Effect.tap(({ budget }) =>
                  Effect.sync(() => world.pausedAtUsd.set(at.threadId, budget?.usedUsd)),
                ),
                Effect.andThen(pauses.stop(at, reason)),
              ),
      }),
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(HERE),
        getDescriptor: Effect.die("not asked here"),
      }),
    );
    return yield* Effect.gen(function* () {
      const messages = yield* BudgetMessages.make;
      return yield* Effect.gen(function* () {
        const worker = yield* ThreadBudgetWorker.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              BudgetLinesHere.layer.pipe(Layer.provide(LinkStops.layer)),
              BudgetLinks.layerNone,
              Layer.succeed(BudgetAppKeys.BudgetAppKeys, {
                sync: (overs) =>
                  Effect.sync(() => {
                    world.appKeyStops = stopsByThread(overs);
                  }),
              }),
            ),
          ),
        );
        const budgets = yield* ThreadBudgetsLive.make.pipe(
          Effect.provideService(ThreadBudgetWorker.ThreadBudgetWorker, worker),
        );
        const turnLine = yield* BudgetTurnLine.make;
        return { ...worker, budgets, turnLine, figures };
      }).pipe(Effect.provideService(BudgetMessages.BudgetMessages, messages));
    }).pipe(Effect.provide(layer));
  });

const threadOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return (yield* projections.getThreadRecords(threadId, [])).thread;
  });

const patchThread = (threadId: ThreadId, patch: Partial<OrchestrationV2AppThread>) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const thread = yield* threadOf(threadId);
    const occurredAt = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(
        `event:${threadId}:${JSON.stringify(patch)}:${occurredAt.epochMilliseconds}`,
      ),
      type: "thread.metadata-updated",
      threadId,
      occurredAt,
      payload: { ...thread, ...patch },
    });
  });

const newThread = (
  world: World,
  name: string,
  options: {
    readonly under?: ThreadId;
    readonly launchedBy?: ThreadId;
    readonly budget?: ThreadBudget;
  } = {},
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(name);
    const { under, launchedBy, budget } = options;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${name}`),
      threadId,
      projectId: ProjectId.make("project"),
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: launchedBy === undefined ? "user" : "agent",
      creationSource: launchedBy === undefined ? "web" : "mcp",
      ...(budget && { budget }),
    });
    const manager = under ?? launchedBy;
    if (manager !== undefined) world.managerOf.set(threadId, manager);
    if (under !== undefined) {
      const parent = yield* threadOf(under);
      yield* patchThread(threadId, {
        lineage: {
          parentThreadId: under,
          relationshipToParent: "subagent",
          rootThreadId: parent.lineage.rootThreadId,
        },
      });
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}`),
      threadId,
      messageId: MessageId.make(`message:${name}`),
      text: "work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: launchedBy === undefined ? "user" : "agent",
      creationSource: launchedBy === undefined ? "web" : "mcp",
      ...(launchedBy && { senderThreadId: launchedBy }),
    });
    return threadId;
  });

const launchOf = (name: string) => ({
  type: "thread.create" as const,
  commandId: CommandId.make(`create:${name}`),
  threadId: ThreadId.make(name),
  projectId: ProjectId.make("project"),
  title: name,
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  branch: null,
  worktreePath: null,
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
});

const firstWords = (name: string) => ({
  messageId: MessageId.make(`message:${name}`),
  text: "work",
  attachments: [],
});

const emptyLaunch = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch(launchOf(name));
    return ThreadId.make(name);
  });

const setRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { runs, providerThreads } = yield* projections.getThreadRecords(threadId, [
      "runs",
      "providerThreads",
    ]);
    const run = runs.at(-1)!;
    const now = yield* DateTime.now;
    const isRunning = status === "running";
    const sessionId = ProviderSessionId.make(`session:${threadId}`);
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    if (!(yield* sessions.isLive(sessionId)))
      yield* sessions.open({
        threadId,
        providerSessionId: sessionId,
        modelSelection,
        runtimePolicy: {
          cwd: process.cwd(),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
    const base = { threadId, occurredAt: now, runId: run.id };
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${run.id}:session`),
      type: "provider-session.attached",
      payload: sessionOf(sessionId, now),
    });
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${run.id}:provider-thread`),
      type: "provider-thread.updated",
      payload: {
        ...providerThreads.find(({ id }) => id === run.providerThreadId)!,
        providerSessionId: sessionId,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${run.id}:turn:${status}`),
      type: "provider-turn.updated",
      payload: {
        id: ProviderTurnId.make(`turn:${run.id}`),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: run.ordinal,
        status: isRunning ? "running" : "completed",
        startedAt: now,
        completedAt: isRunning ? null : now,
      },
    });
    yield* projections.apply({
      ...base,
      id: EventId.make(`event:${run.id}:${status}`),
      type: "run.updated",
      payload: {
        ...run,
        status,
        startedAt: run.startedAt ?? now,
        completedAt: isRunning ? null : now,
      },
    });
  });

const setBackgroundTasks = (
  threadId: ThreadId,
  pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { providerThreads } = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:background-tasks`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: yield* DateTime.now,
      payload: { ...providerThreads.at(-1)!, pendingBackgroundTasks },
    });
  });

const patchLastRun = (threadId: ThreadId, patch: Partial<OrchestrationV2Run>, index = -1) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const run = (yield* runsOf(threadId)).at(index)!;
    yield* projections.apply({
      id: EventId.make(`event:${run.id}:${JSON.stringify(patch)}`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: yield* DateTime.now,
      payload: { ...run, ...patch },
    });
  });

const working = (world: World, name: string, options?: Parameters<typeof newThread>[2]) =>
  newThread(world, name, options).pipe(Effect.tap((threadId) => setRun(threadId, "running")));

const spend = (world: World, threadId: ThreadId, usd: number, app?: string) =>
  Effect.gen(function* () {
    const atMs = (yield* DateTime.now).epochMilliseconds;
    world.costs.push({ threadId, usd, atMs, ...(app !== undefined && { app }) });
  });

const threadOn = (world: World, machine: EnvironmentId, name: string, manager: ThreadId) => {
  const threadId = ThreadId.make(name);
  world.managerOf.set(threadId, manager);
  world.machineOf.set(threadId, machine);
  return threadId;
};

const callApp = (threadId: ThreadId, total: { readonly calls: number }) =>
  Effect.gen(function* () {
    const usage = yield* ThreadAppUsage.ThreadAppUsage;
    const now = yield* DateTime.now;
    yield* usage.record(
      [
        {
          threadId,
          label: "documents",
          total: {
            id: `key-${threadId}`,
            counting_since: DateTime.makeUnsafe(0),
            used_usd: total.calls,
            calls: total.calls,
            tokens: {
              input: 0,
              cached_input: 0,
              cache_write_5m: 0,
              cache_write_1h: 0,
              output: 0,
            },
          } as ChildKey,
        },
      ],
      now,
    );
  });

const noticesTo = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
    return messages.filter(({ notification }) => notification !== undefined);
  });

const heardBy = (threadId: ThreadId) =>
  noticesTo(threadId).pipe(Effect.map((notices) => notices.map(({ text }) => text)));

const warningsTo = (threadId: ThreadId) =>
  noticesTo(threadId).pipe(
    Effect.map((notices) =>
      notices.filter(({ notification }) => notification?.budget?.kind === "warned"),
    ),
  );

const runsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    return (yield* projections.getThreadRecords(threadId, ["runs"])).runs;
  });

const linesOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    return turnItems.flatMap((item) => (item.type === "system_notice" ? [item] : []));
  });

const isStopped = (threadId: ThreadId) =>
  threadOf(threadId).pipe(Effect.map((thread) => pauseOf(thread) !== null));

const whyStopped = (threadId: ThreadId) =>
  threadOf(threadId).pipe(
    Effect.map((thread) => /because (.*?)\. /.exec(pausedByBudget(thread, []) ?? "")?.[1]),
  );

const storedEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM orchestration_events`;
  return row!.n;
});

const budgetOf = (threadId: ThreadId) =>
  threadOf(threadId).pipe(Effect.map(({ budget }) => budget ?? null));

const inMinutes = (minutes: number) =>
  DateTime.now.pipe(Effect.map((now) => DateTime.add(now, { minutes })));

const user: ThreadBudgetBy = { type: "user" };
const agent = (threadId: ThreadId): ThreadBudgetBy => ({ type: "agent", threadId });

const reasonOf = <A, R>(effect: Effect.Effect<A, ThreadBudgetError, R>) =>
  effect.pipe(
    Effect.as("allowed" as const),
    Effect.catch(({ reason }) => Effect.succeed(reason)),
  );

const overTheWire = <A, I>(schema: Schema.Codec<A, I>, value: A) => {
  const wire = Schema.fromJsonString(Schema.toCodecJson(schema));
  return Schema.encodeEffect(wire)(value).pipe(Effect.flatMap(Schema.decodeEffect(wire)));
};

const offerSeenOn = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { thread, runs } = yield* overTheWire(
      OrchestrationV2ThreadProjection,
      yield* projections.getThreadProjection(threadId),
    );
    const inList = yield* overTheWire(
      OrchestrationV2ThreadShell,
      (yield* projections.getThreadShell(threadId))!,
    );
    assert.deepEqual(inList.budget ?? null, thread.budget ?? null);
    assert.deepEqual(inList.pause ?? null, thread.pause ?? null);
    return budgetGoOnActions(thread, runs);
  });

const click = (
  threadId: ThreadId,
  offer: ThreadQuickActions,
  text: string = offer.actions[0]!.label,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const action = offer.actions[0]!;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`click:${action.id}:${text.length}`),
      threadId,
      messageId: MessageId.make(`message:${action.id}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      quickActionClick: { actionId: action.id, text: "", from: { type: "socket", offer } },
    });
  });

const endCutTurn = (threadId: ThreadId) =>
  Effect.gen(function* () {
    assert.isTrue(yield* isStopped(threadId));
    const index = (yield* runsOf(threadId)).findLastIndex(({ status }) =>
      ["running", "starting"].includes(status),
    );
    yield* patchLastRun(
      threadId,
      { status: "interrupted", completedAt: yield* DateTime.now },
      index,
    );
  });

const settle = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make(`settle:${threadId}`),
      threadId,
    });
  });

const clickedMessage = (
  threadId: ThreadId,
  key: string,
  taken: Pick<OrchestrationMessageContext, "quickAction" | "typedLength">,
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
    const now = yield* DateTime.now;
    const id = MessageId.make(`clicked:${key}`);
    yield* projections.apply({
      id: EventId.make(`event:${id}`),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...messages.find(({ role }) => role === "user")!,
        id,
        context: { version: 1, records: [], ...taken },
        createdAt: now,
        updatedAt: now,
      },
    });
  });

const sayTo = (threadId: ThreadId, key: string, senderThreadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      ...firstWords(key),
      type: "message.dispatch",
      commandId: CommandId.make(`say:${key}`),
      threadId,
      senderThreadId,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

const saySomething = (threadId: ThreadId, key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`say:${key}`),
      threadId,
      messageId: MessageId.make(`say:${key}`),
      text: "go on then",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
  });

const scenario = <E>(
  body: (world: World) => Effect.Effect<void, E, Layer.Success<typeof layerServer> | Scope.Scope>,
) => Effect.suspend(() => body(makeWorld())).pipe(Effect.scoped, Effect.provide(layerServer));

const mailScenario = <E>(
  body: (
    world: World,
    mail: Effect.Success<typeof mailboxForTest>,
  ) => Effect.Effect<
    void,
    E,
    Layer.Success<typeof layerServer> | Scope.Scope | MailFromT3 | OutboxStore
  >,
) =>
  Effect.suspend(() => {
    let find: ReturnType<typeof findMailIn> = () => Effect.succeed(null);
    return Effect.gen(function* () {
      const mail = yield* mailboxForTest;
      find = findMailIn(mail.store);
      yield* body(makeWorld(), mail).pipe(
        Effect.provideService(MailFromT3, mail.fromT3),
        Effect.provideService(OutboxStore, mail.store),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        layerServer.pipe(Layer.provide(Layer.succeed(FindMailSentFromHere, (id) => find(id)))),
      ),
    );
  });

const mailboxForTest = Effect.gen(function* () {
  const services = yield* Layer.build(
    ThreadManagementService.layer.pipe(Layer.provideMerge(CommandReceiptStore.layer)),
  );
  const laptop = yield* senderMachine({
    threads: Context.get(services, ThreadManagementService.ThreadManagementService),
    receipts: Context.get(services, CommandReceiptStore.CommandReceiptStoreV2),
  });
  const { mailbox, store, until, fromT3 } = yield* laptop.start;
  const open = Effect.fnUntraced(function* (threadId: ThreadId) {
    const waiting = (yield* fromT3.open).filter((ref) => ref.threadId === threadId);
    assert.lengthOf(waiting, 1);
    const request = yield* store.requestOf({ origin: "t3", threadId }, waiting[0]!.key);
    const mailId = request!.mailId;
    yield* untilMailIs(mailbox, "open", mailId);
    return yield* mailbox.get({ mailId });
  });
  const answer = Effect.fnUntraced(function* (mail: MailDetail, click: boolean) {
    const reply = click ? words("", { action: mail.actions[0]! }) : words("What remains?");
    yield* mailbox.reply(says("reply", reply, 1, mail.id));
    yield* TestClock.adjust("10 seconds");
    yield* arrived(mail.id);
  });
  const arrived = (id: MailDetail["id"]) =>
    until(store.said(id).pipe(store.read("test")), (said) =>
      said.some((entry) => entry.by === "user" && entry.arrival?.reached === "thread"),
    );
  return { mailbox, store, fromT3, open, answer, arrived, until };
});

const mailLook = (worker: Effect.Success<typeof ThreadBudgetWorker.make>) =>
  Effect.andThen(worker.refresh, worker.drainMail);

describe("budget mail", () => {
  it.effect("brings back a withdrawn stop, but keeps Done final across restarts", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        let requests = 0;
        const worker = yield* startServer(world).pipe(
          Effect.provideService(OutboxStore, {
            ...mail.store,
            requestOf: (caller, key) => {
              requests++;
              return mail.store.requestOf(caller, key);
            },
          }),
        );
        const threadId = yield* working(world, "Inventory");
        yield* worker.budgets.set(user, { threadId, usd: 10 });
        yield* spend(world, threadId, 13);
        yield* mailLook(worker);
        yield* endCutTurn(threadId);
        const first = yield* mail.open(threadId);
        yield* settle(threadId);
        yield* mailLook(worker);
        assert.lengthOf(yield* mail.fromT3.open, 0);
        const { dispatch } = yield* Orchestrator.OrchestratorV2;
        yield* dispatch({
          type: "thread.unsettle",
          threadId,
          commandId: CommandId.make("restore"),
          reason: "user",
        });
        yield* mailLook(yield* startServer(world));
        const next = yield* mail.open(threadId);
        assert.notEqual(first.id, next.id);
        yield* mail.mailbox.done({ mails: [{ mailId: next.id, lastSeen: 1 }], surface: "web" });
        yield* TestClock.adjust("10 seconds");
        yield* mail.until(mail.fromT3.open, (refs) => refs.length === 0);
        yield* mailLook(worker);
        const afterDone = requests;
        yield* mailLook(worker);
        assert.equal(requests, afterDone);
        yield* mailLook(yield* startServer(world));
        assert.lengthOf(yield* mail.fromT3.open, 0);
      }),
    ),
  );

  it.effect(
    "catches up only visible stops after installation and removes archived or deleted mail",
    () =>
      mailScenario((world, mail) =>
        Effect.gen(function* () {
          const old = yield* startServer(world).pipe(
            Effect.updateContext(
              (context: Context.Context<Effect.Services<ReturnType<typeof startServer>>>) =>
                Context.omit(MailFromT3)(context),
            ),
          );
          const ids = [];
          for (const name of ["First", "Second", "Settled", "Archived"]) {
            const threadId = yield* working(world, name);
            ids.push(threadId);
            yield* old.budgets.set(user, { threadId, usd: 10 });
            yield* spend(world, threadId, 13);
            yield* mailLook(old);
            yield* endCutTurn(threadId);
          }
          assert.lengthOf(yield* mail.fromT3.open, 0);
          yield* settle(ids[2]!);
          yield* patchThread(ids[3]!, { archivedAt: yield* DateTime.now });
          const worker = yield* startServer(world);
          yield* mailLook(worker);
          const first = yield* mail.open(ids[0]!);
          yield* mail.open(ids[1]!);
          assert.lengthOf(yield* mail.fromT3.open, 2);
          yield* mailLook(yield* startServer(world));
          assert.equal((yield* mail.open(ids[0]!)).id, first.id);
          yield* patchThread(ids[0]!, { archivedAt: yield* DateTime.now });
          yield* patchThread(ids[1]!, { deletedAt: yield* DateTime.now });
          yield* mailLook(worker);
          assert.lengthOf(yield* mail.fromT3.open, 0);
        }),
      ),
  );

  it.effect(
    "keeps only the latest look when Mail hangs, retries a refusal and leaves idle mail alone",
    () =>
      mailScenario((world, mail) =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const attempts: Array<ThreadId | null> = [];
          const slow = yield* working(world, "Packing");
          const other = yield* working(world, "Orders");
          const waiting = yield* Deferred.make<void>();
          const sending = yield* Deferred.make<void>();
          let unavailable = true;
          let refused = true;
          let reads = 0;
          let withdrawals = 0;
          const worker = yield* startServer(world).pipe(
            Effect.provideService(MailFromT3, {
              ...mail.fromT3,
              open: Effect.suspend(() => {
                reads++;
                return unavailable
                  ? Effect.andThen(
                      Deferred.succeed(entered, undefined),
                      Effect.andThen(Deferred.await(release), mail.fromT3.open),
                    )
                  : mail.fromT3.open;
              }),
              send: (input) =>
                Effect.gen(function* () {
                  attempts.push(input.threadId);
                  if (input.threadId === slow && refused) {
                    refused = false;
                    yield* Deferred.succeed(sending, undefined);
                    yield* Deferred.await(waiting);
                    return yield* new MailDraftRefusedError({ problem: "try later" });
                  }
                  if (input.threadId === other) yield* Deferred.await(sending);
                  const sent = yield* mail.fromT3.send(input);
                  if (input.threadId === other) yield* Deferred.succeed(waiting, undefined);
                  return sent;
                }),
              withdraw: (ref) =>
                Effect.suspend(() => {
                  withdrawals++;
                  return mail.fromT3.withdraw(ref);
                }),
            }),
          );
          yield* worker.budgets.set(user, { threadId: slow, usd: 10 });
          yield* Deferred.await(entered);
          yield* worker.budgets.set(user, { threadId: other, usd: 10 });
          yield* spend(world, slow, 11);
          yield* worker.refresh;
          yield* spend(world, slow, 2);
          yield* spend(world, other, 11);
          yield* worker.refresh;
          assert.isTrue(yield* isStopped(slow));
          assert.isDefined((yield* budgetOf(other))?.alerts?.over);
          assert.equal(reads, 1);
          unavailable = false;
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(waiting);
          yield* worker.drainMail;
          assert.equal(reads, 2);
          assert.lengthOf(attempts, 2);
          assert.lengthOf(yield* mail.fromT3.open, 1);
          yield* mailLook(worker);
          assert.lengthOf((yield* mail.open(slow)).actions, 1);
          const writes = world.writes;
          yield* mailLook(worker);
          assert.lengthOf(attempts, 3);
          assert.equal(withdrawals, 0);
          assert.equal(world.writes, writes);
        }),
      ),
  );

  it.effect("combines late and over, keeps the user's clock and clears each resolved alert", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const late = yield* working(world, "Receipts");
        const both = yield* working(world, "Orders");
        const child = yield* working(world, "Managed", { under: both });
        const remote = yield* working(world, "Linked");
        yield* patchThread(remote, { managedFrom: { threadId: both, environmentId: THERE } });
        for (const threadId of [late, both, child, remote])
          yield* server.budgets.set(user, { threadId, usd: 10, dueAt: yield* inMinutes(120) });
        yield* spend(world, both, 11);
        yield* TestClock.adjust("126 minutes");
        yield* mailLook(server);
        const reminder = yield* mail.open(late);
        assert.equal(reminder.kind, "reminder");
        assert.deepEqual(reminder.actions, []);
        if (reminder.messages[0].by !== "agent") return assert.fail("missing budget mail");
        assert.include(reminder.messages[0].body, "6 minutes late. It was due at 9:00 PM.");
        const combined = yield* mail.open(both);
        assert.include(combined.title, "over budget and late");
        assert.deepEqual(combined.actions, []);
        assert.lengthOf(yield* mail.fromT3.open, 2);
        yield* mailLook(yield* startServer(world));
        assert.equal((yield* mail.open(late)).id, reminder.id);
        assert.equal((yield* mail.open(both)).id, combined.id);
        yield* server.budgets.set(user, { threadId: late, dueAt: yield* inMinutes(30) });
        yield* server.budgets.set(user, { threadId: both, usd: null, dueAt: null });
        yield* server.drainMail;
        assert.lengthOf(yield* mail.fromT3.open, 0);
      }),
    ),
  );

  it.effect("withdraws after Undo, without opening two mails while the answer is held", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const threadId = yield* working(world, "Packing");
        yield* server.budgets.set(user, { threadId, usd: 10 });
        yield* spend(world, threadId, 11);
        yield* mailLook(server);
        const first = yield* mail.open(threadId);
        const reply = says("held", words("Please finish"), 1, first.id);
        yield* mail.mailbox.reply(reply);
        yield* spend(world, threadId, 2);
        yield* mailLook(server);
        assert.lengthOf(yield* mail.fromT3.open, 1);
        yield* mail.mailbox.undo({
          mails: [{ mailId: first.id, messageId: reply.mails[0].messageId }],
        });
        yield* mailLook(server);
        const replacement = yield* mail.open(threadId);
        assert.notEqual(replacement.id, first.id);
        assert.lengthOf(replacement.actions, 1);
        yield* server.budgets.set(user, { threadId, usd: 30 });
        yield* server.drainMail;
        assert.lengthOf(yield* mail.fromT3.open, 0);
      }),
    ),
  );

  it.effect("does not take an old click if the budget changed during Undo", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const threadId = yield* working(world, "Review");
        yield* server.budgets.set(user, {
          threadId,
          usd: 10,
          hard: true,
          dueAt: yield* inMinutes(48),
        });
        yield* spend(world, threadId, 10);
        yield* TestClock.adjust("48 minutes");
        yield* mailLook(server);
        yield* endCutTurn(threadId);
        const stop = yield* mail.open(threadId);
        assert.equal(stop.actions[0]?.label, "Let it go on, to $12.50 and for 12 more minutes");
        yield* mail.mailbox.reply(says("old", words("", { action: stop.actions[0]! }), 1, stop.id));
        yield* server.budgets.set(user, { threadId, usd: 9 });
        yield* server.drainMail;
        yield* TestClock.adjust("10 seconds");
        yield* mail.arrived(stop.id);
        assert.isTrue(yield* isStopped(threadId));
        assert.deepEqual((yield* budgetOf(threadId))?.wentOnTo, {});
        yield* mailLook(server);
        assert.notEqual((yield* mail.open(threadId)).id, stop.id);
      }),
    ),
  );

  it.effect("replaces the warning with the stop and accepts the click from that mail", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "Check receipts");
        yield* server.budgets.set(user, { threadId: top, usd: 10 });
        yield* spend(world, top, 11);
        yield* mailLook(server);
        const over = yield* mail.open(top);
        assert.equal(over.amount, "$11 of $10");
        assert.deepEqual(over.actions, []);
        assert.deepEqual((yield* budgetOf(top))?.alerts?.over?.mailbox, HERE);
        yield* mailLook(server);
        assert.equal((yield* mail.open(top)).id, over.id);

        yield* spend(world, top, 1.5);
        world.failsToStop.add(top);
        yield* mailLook(server);
        assert.isFalse(yield* isStopped(top));
        assert.lengthOf(yield* mail.fromT3.open, 0);
        world.failsToStop.clear();
        yield* mailLook(yield* startServer(world));
        yield* endCutTurn(top);
        const stopped = yield* mail.open(top);
        assert.equal((yield* mail.mailbox.get({ mailId: over.id })).closing?.outcome, "withdrawn");
        assert.equal(stopped.about[0]?.threadId, top);
        assert.equal(stopped.actions[0]?.label, (yield* offerSeenOn(top))?.actions[0]?.label);
        const restart = yield* startServer(world);
        yield* mailLook(restart);
        assert.equal((yield* mail.open(top)).id, stopped.id);
        const beforeClick = yield* DateTime.now;
        yield* mail.answer(stopped, true);
        assert.isFalse(yield* isStopped(top));
        assert.equal((yield* budgetOf(top))?.wentOnTo.usd, 15);
        const store = yield* BudgetStore.BudgetStore;
        assert.isFalse(yield* store.userWroteSince(top, beforeClick));
        yield* mailLook(restart);
        assert.lengthOf(yield* mail.fromT3.open, 0);
      }),
    ),
  );

  it.effect("keeps a warning that still holds when the other limit changes", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "Totals");
        yield* server.budgets.set(user, { threadId: top, usd: 10 });
        yield* spend(world, top, 11);
        yield* mailLook(server);
        const first = yield* mail.open(top);
        yield* TestClock.adjust("1 minute");
        yield* server.budgets.set(user, { threadId: top, dueAt: yield* inMinutes(60) });
        yield* mailLook(server);
        const over = yield* mail.open(top);
        assert.notEqual(over.id, first.id);
        assert.equal(over.amount, "$11 of $10");
        yield* TestClock.adjust("63 minutes");
        yield* mailLook(server);
        const both = yield* mail.open(top);
        assert.include(both.title, "over budget and late");
        assert.equal(both.amount, "$11 of $10");
      }),
    ),
  );

  it.effect("keeps one time offer overnight and gives the full interval from the click", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "Plan");
        yield* server.budgets.set(user, { threadId: top, dueAt: yield* inMinutes(48) });
        yield* TestClock.adjust("48 minutes");
        yield* mailLook(server);
        yield* endCutTurn(top);
        const stopped = yield* mail.open(top);
        assert.equal(stopped.actions[0]?.label, "Let it go on for 12 more minutes");
        for (let hour = 0; hour < 12; hour++) {
          yield* TestClock.adjust("1 hour");
          yield* mailLook(server);
          assert.equal((yield* mail.open(top)).id, stopped.id);
        }
        yield* mail.answer(stopped, true);
        assert.isFalse(yield* isStopped(top));
        assert.deepEqual((yield* budgetOf(top))?.wentOnTo.at, yield* inMinutes(12));
      }),
    ),
  );

  it.effect("waits out a plain answer's turn before offering again, once", () =>
    mailScenario((world, mail) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "Invoices");
        yield* server.budgets.set(user, { threadId: top, usd: 10 });
        yield* spend(world, top, 13);
        yield* mailLook(server);
        yield* endCutTurn(top);
        const stopped = yield* mail.open(top);
        yield* mail.answer(stopped, false);
        assert.isTrue(yield* isStopped(top));
        yield* mailLook(server);
        assert.lengthOf(yield* mail.fromT3.open, 0);
        yield* setRun(top, "completed");
        yield* mailLook(server);
        const again = yield* mail.open(top);
        assert.notEqual(again.id, stopped.id);
        yield* mailLook(yield* startServer(world));
        assert.equal((yield* mail.open(top)).id, again.id);
        yield* spend(world, top, 3);
        yield* mailLook(server);
        const changed = yield* mail.open(top);
        assert.equal(changed.actions[0]?.label, "Let it go on, to $17.50");
        assert.notEqual(changed.id, again.id);
        yield* click(top, (yield* offerSeenOn(top))!);
        yield* mailLook(server);
        assert.lengthOf(yield* mail.fromT3.open, 0);
      }),
    ),
  );
});

describe("the worker", () => {
  it.effect(
    "does nothing without a budget, reads every 30 s with one, and writes only changes",
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          yield* server.poll();
          assert.equal(world.reads, 0);

          yield* server.budgets.set(user, { threadId: top, usd: 100 });
          const [reads, writes] = [world.reads, world.writes];
          for (const _ of Array.from({ length: 5 })) {
            yield* TestClock.adjust("5 seconds");
            yield* server.poll();
          }
          assert.equal(world.reads, reads);
          yield* TestClock.adjust("5 seconds");
          yield* server.poll();
          assert.equal(world.reads, reads + 1);
          assert.equal(world.writes, writes);
        }),
      ),
  );

  it.effect("warns once for several steps, into the running turn, and again after 5% more", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 89);
        yield* server.refresh;
        assert.deepEqual(yield* warningsTo(top), []);

        yield* spend(world, top, 8);
        yield* server.refresh;
        yield* server.refresh;
        const first = yield* warningsTo(top);
        assert.lengthOf(first, 1);
        assert.include(first[0]?.text, "$97 of this thread's $100 budget is used");

        yield* spend(world, top, 4);
        yield* server.refresh;
        assert.lengthOf(yield* warningsTo(top), 2);
        assert.lengthOf(yield* runsOf(top), 1);
      }),
    ),
  );

  it.effect("wakes an idle thread only at 100%, and only while an agent of it works", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* setRun(top, "completed");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });

        yield* spend(world, child, 92);
        yield* server.refresh;
        assert.deepEqual(yield* warningsTo(top), []);
        assert.lengthOf(yield* linesOf(top), 1);

        yield* spend(world, child, 9);
        yield* server.refresh;
        assert.lengthOf(yield* warningsTo(top), 1);

        yield* setRun(child, "completed");
        yield* setRun(top, "completed");
        yield* spend(world, child, 5);
        yield* server.refresh;
        assert.lengthOf(yield* warningsTo(top), 1);
      }),
    ),
  );

  it.effect("takes a thread whose app still makes calls for one at work", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* setRun(top, "completed");
        yield* setRun(child, "completed");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* callApp(child, { calls: 1 });
        yield* TestClock.adjust("3 minutes");
        yield* spend(world, child, 101, "documents");
        yield* server.refresh;
        assert.deepEqual(yield* warningsTo(top), []);

        yield* callApp(child, { calls: 2 });
        yield* server.refresh;
        assert.lengthOf(yield* warningsTo(top), 1);
      }),
    ),
  );

  it.effect.each([
    { name: "before it sent", fails: "failsToSend" },
    { name: "after it sent, before it wrote that down", fails: "failsToWrite" },
  ] as const)("tells each thing once when the server goes down $name", ({ fails }) =>
    scenario((world) =>
      Effect.gen(function* () {
        const before = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* before.budgets.set(user, { threadId: top, usd: 100 });
        yield* before.budgets.set(agent(top), { threadId: child, dueAt: yield* inMinutes(60) });
        yield* spend(world, top, 91);
        yield* TestClock.adjust("60 minutes");
        world[fails] = true;
        yield* before.refresh;
        world[fails] = false;
        yield* TestClock.adjust("6 minutes");

        const between = yield* startServer(world);
        yield* between.refresh;
        const after = yield* startServer(world);
        yield* after.refresh;
        const toTop = yield* heardBy(top);
        assert.lengthOf(
          toTop.filter((text) => text.includes('Your agent "child"')),
          1,
        );
        assert.lengthOf(
          [...toTop, ...(yield* linesOf(top)).map(({ message }) => message)].filter((text) =>
            text?.includes("$91 of"),
          ),
          1,
        );
      }),
    ),
  );

  it.effect("wakes the manager of a late agent at the date and at 25% late, never the user", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const launched = yield* working(world, "launched", { launchedBy: top });
        const dueAt = yield* inMinutes(100);
        yield* server.budgets.set(agent(top), { threadId: child, dueAt });
        yield* server.budgets.set(agent(top), { threadId: launched, dueAt });
        const about = (name: string) =>
          heardBy(top).pipe(
            Effect.map((texts) => texts.filter((text) => text.includes(`Your agent "${name}"`))),
          );

        for (const [minutes, times] of [
          [99, 0],
          [1, 1],
          [20, 1],
          [5, 2],
          [600, 2],
        ] as const) {
          yield* TestClock.adjust(`${minutes} minutes`);
          yield* server.refresh;
          assert.lengthOf(yield* about("child"), times);
          assert.lengthOf(yield* about("launched"), times);
        }
        assert.include((yield* about("child"))[0], "It was due 8:40 PM America/New_York and");
        for (const threadId of [child, launched]) {
          assert.isFalse(yield* isStopped(threadId));
          assert.isUndefined((yield* budgetOf(threadId))?.alerts);
        }
      }),
    ),
  );

  it.effect("wakes the manager once when its turn ends just before the message goes in", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* server.budgets.set(agent(top), { threadId: child, dueAt: yield* inMinutes(100) });
        world.turnsEndBeforeSteer = true;
        yield* TestClock.adjust("100 minutes");
        yield* server.refresh;
        assert.lengthOf(yield* heardBy(top), 1);

        world.turnsEndBeforeSteer = false;
        yield* TestClock.adjust("6 minutes");
        yield* server.refresh;
        yield* (yield* startServer(world)).refresh;
        assert.lengthOf(yield* heardBy(top), 1);
      }),
    ),
  );

  it.effect(
    "tells the user of a top thread once per event, and again only after it was undone",
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          yield* server.budgets.set(user, { threadId: top, usd: 100 });
          const alerts = budgetOf(top).pipe(Effect.map((budget) => budget?.alerts));

          yield* spend(world, top, 111);
          yield* server.refresh;
          const over = (yield* alerts)?.over;
          assert.isDefined(over);
          yield* TestClock.adjust("1 minute");
          yield* server.refresh;
          assert.deepEqual((yield* alerts)?.over, over);

          yield* spend(world, top, 15);
          yield* server.refresh;
          const stopped = (yield* alerts)?.stopped;
          assert.isDefined(stopped);
          assert.isTrue(yield* isStopped(top));

          yield* TestClock.adjust("1 minute");
          yield* server.budgets.set(user, { threadId: top, usd: 200 });
          assert.isUndefined(yield* alerts);
          assert.isFalse(yield* isStopped(top));
          const { changedAt } = (yield* budgetOf(top))!;
          yield* server.budgets.set(user, { threadId: top, usd: 201 });
          assert.isTrue(DateTime.isGreaterThan((yield* budgetOf(top))!.changedAt, changedAt));

          yield* spend(world, top, 130);
          yield* setRun(top, "running");
          yield* server.refresh;
          assert.notEqual((yield* alerts)?.stopped?.key, stopped?.key);
          assert.isTrue(yield* isStopped(top));
        }),
      ),
  );

  it.effect(
    "stops a thread and all under it, a child born meanwhile too, and lets them go on",
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          const child = yield* working(world, "child", { under: top });
          const grandchild = yield* working(world, "grandchild", { under: child });
          const launched = yield* working(world, "launched", { launchedBy: child });
          const other = yield* working(world, "other");
          const idle = yield* working(world, "idle", { under: top });
          yield* setRun(idle, "completed");
          yield* server.budgets.set(user, { threadId: top, usd: 100 });
          yield* spend(world, launched, 125);
          world.failsToStop.add(grandchild);
          yield* server.refresh;
          for (const threadId of [top, child, launched, idle])
            assert.isTrue(yield* isStopped(threadId));
          assert.isFalse(yield* isStopped(grandchild));
          assert.isFalse(yield* isStopped(other));

          world.failsToStop.clear();
          const late = yield* working(world, "late", { under: top });
          const after = yield* startServer(world);
          yield* after.refresh;
          assert.isTrue(yield* isStopped(grandchild));
          assert.isTrue(yield* isStopped(late));

          const own = yield* linesOf(top);
          assert.lengthOf(own, 1);
          assert.deepInclude(own[0]?.budget, { kind: "stopped", above: null });
          for (const threadId of [child, idle]) {
            const [below, ...more] = yield* linesOf(threadId);
            assert.deepEqual(more, []);
            assert.equal(
              below?.budget?.kind === "stopped" ? below.budget.above?.threadId : undefined,
              top,
            );
          }

          yield* after.budgets.goOn(user, { threadId: top });
          for (const threadId of [top, child, grandchild, launched, late])
            assert.isFalse(yield* isStopped(threadId));
          assert.equal((yield* budgetOf(top))?.wentOnTo.usd, 150);
        }),
      ),
  );

  it.effect("stops a thread that was making its sandbox at the next look", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* newThread(world, "child", { under: top });
        yield* patchLastRun(child, { status: "preparing", place: "sandbox" });
        yield* server.budgets.set(user, { threadId: top, usd: 10, hard: true });
        yield* spend(world, top, 10);
        yield* server.refresh;
        assert.isTrue(yield* isStopped(top));
        assert.isFalse(yield* isStopped(child));

        yield* saySomething(child, "meanwhile");
        const statusesOf = (threadId: ThreadId) =>
          runsOf(threadId).pipe(Effect.map((runs) => runs.map(({ status }) => status)));
        assert.deepEqual(yield* statusesOf(child), ["preparing", "queued"]);

        yield* patchLastRun(child, { status: "running" }, 0);
        yield* server.refresh;
        assert.isTrue(yield* isStopped(child));
        assert.equal((yield* statusesOf(child))[1], "queued");
      }),
    ),
  );

  it.effect("starts nothing under a stopped thread, from the user's one turn either", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* setRun(top, "completed");
        yield* saySomething(top, "more");
        yield* setRun(top, "running");
        const prepared = yield* emptyLaunch("prepared");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 125);
        yield* server.refresh;
        yield* setRun(top, "interrupted");
        yield* saySomething(top, "why");
        yield* setRun(top, "running");

        const [first, ...later] = yield* runsOf(top);
        const turn = later.at(-1);
        const delegate = (key: string) =>
          orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make(`delegate:${key}`),
            parentThreadId: top,
            parentRunId: turn!.id,
            parentNodeId: turn!.rootNodeId!,
            task: "look into it",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "agent",
            creationSource: "mcp",
          });
        const launch = (key: string) =>
          orchestrator.dispatch({
            ...launchOf(`launch:${key}`),
            initialMessage: { ...firstWords(`launch:${key}`), senderThreadId: top },
          });
        const fork = (key: string, createdBy: "agent" | "user") =>
          orchestrator.dispatch({
            type: "thread.fork",
            commandId: CommandId.make(`fork:${key}`),
            sourceThreadId: top,
            targetThreadId: ThreadId.make(`fork:${key}`),
            sourcePoint: { type: "run", runId: first!.id },
            createdBy,
            creationSource: createdBy === "user" ? "web" : "mcp",
          });
        const start = orchestrator.dispatch({
          ...firstWords("prepared"),
          type: "message.dispatch",
          commandId: CommandId.make("start:prepared"),
          threadId: prepared,
          senderThreadId: top,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const delegateElsewhere = orchestrator.dispatch({
          type: "delegated_task.remote.request",
          commandId: CommandId.make("delegate:elsewhere"),
          parentThreadId: top,
          parentRunId: turn!.id,
          parentNodeId: turn!.rootNodeId!,
          task: "look into it there",
          driver,
          modelSelection,
          remoteChild: {
            environmentId: THERE,
            threadId: ThreadId.make("child-there"),
            label: "There",
          },
        });
        for (const refused of [
          delegate("held"),
          delegateElsewhere,
          launch("held"),
          fork("held", "agent"),
          start,
        ])
          assert.include(String((yield* Effect.flip(refused)).cause), 'A budget stopped "top"');
        assert.deepEqual(yield* runsOf(prepared), []);

        yield* fork("mine", "user");
        const mine = ThreadId.make("fork:mine");
        world.managerOf.set(mine, top);
        assert.isTrue(yield* isStopped(mine));
        assert.isNull((yield* threadOf(mine)).pause?.cutRunId ?? null);
        yield* saySomething(mine, "in the fork");
        const [asked] = yield* runsOf(mine);
        assert.notEqual(asked?.status, "queued");
        yield* server.refresh;
        assert.equal((yield* runsOf(mine))[0]?.status, asked?.status);

        yield* server.budgets.goOn(user, { threadId: top });
        assert.isFalse(yield* isStopped(mine));
        yield* delegate("allowed");
        yield* launch("allowed");
        yield* fork("allowed", "agent");
      }),
    ),
  );

  it.effect("has written the amount that stops a thread before it stops it", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const dueAt = yield* inMinutes(600);
        yield* server.budgets.set(user, { threadId: top, usd: 100, dueAt, hard: true });
        yield* spend(world, top, 99.5);
        yield* server.refresh;
        assert.isFalse(yield* isStopped(top));

        yield* spend(world, top, 0.6);
        world.failsToWrite = true;
        yield* server.refresh;
        assert.isFalse(yield* isStopped(top));
        world.failsToWrite = false;
        yield* server.refresh;
        assert.isTrue(yield* isStopped(top));
        assert.equal(world.pausedAtUsd.get(top), 100.1);
      }),
    ),
  );

  it.effect("holds a settled thread too, but for the turn of the user in it", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const other = yield* working(world, "other", { under: top });
        for (const threadId of [child, other]) {
          yield* setRun(threadId, "completed");
          yield* settle(threadId);
        }
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 125);
        yield* server.refresh;
        assert.deepEqual(yield* linesOf(child), []);

        yield* sayTo(child, "from-an-agent", top);
        yield* saySomething(other, "from-the-user");
        yield* server.refresh;
        assert.equal((yield* runsOf(child)).at(-1)?.status, "queued");
        assert.notInclude(["queued", "interrupted"], (yield* runsOf(other)).at(-1)?.status);

        yield* setRun(top, "interrupted");
        yield* settle(top);
        assert.isTrue(yield* isStopped(top));
        yield* server.budgets.goOn(user, { threadId: top });
        for (const threadId of [top, child, other]) assert.isFalse(yield* isStopped(threadId));
        assert.lengthOf(yield* runsOf(top), 1);
      }),
    ),
  );

  it.effect("counts a settled thread's budget every ten minutes, and keeps its figure", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const done = yield* working(world, "done");
        for (const threadId of [top, done]) yield* server.budgets.set(user, { threadId, usd: 100 });
        yield* spend(world, done, 7);
        yield* setRun(done, "completed");
        yield* server.refresh;
        yield* settle(done);
        const written = world.writes;
        yield* server.refresh;
        assert.deepEqual(world.asked, [top]);
        assert.equal((yield* server.budgets.read(done)).budget?.usedUsd, 7);
        assert.isAtMost(world.writes, written + 1);
        yield* TestClock.adjust("10 minutes");
        yield* server.refresh;
        assert.sameMembers([...world.asked], [top, done]);
      }),
    ),
  );

  it.effect("keeps a stopped tree stopped when its top thread is archived", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* server.budgets.set(user, { threadId: top, usd: 10, hard: true });
        yield* spend(world, top, 10);
        yield* server.refresh;
        yield* patchThread(top, { archivedAt: yield* DateTime.now });
        yield* server.refresh;
        assert.isTrue(yield* isStopped(top));
        assert.isTrue(yield* isStopped(child));
      }),
    ),
  );

  it.effect("goes on with what a budget from the start command says", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const budget = yield* server.budgets.first(agent(top), { parentThreadId: top, usd: 5 });
        const child = yield* working(world, "child", { launchedBy: top, budget });
        yield* spend(world, child, 5);
        yield* TestClock.adjust("30 seconds");
        yield* server.poll();
        assert.lengthOf(yield* warningsTo(child), 1);
      }),
    ),
  );
});

describe("what a due date does", () => {
  it.effect.each([
    { name: "a top thread's stops it", usd: undefined, hard: false, isChild: false, stops: true },
    { name: "one beside an amount only shows", usd: 50, hard: false, isChild: false, stops: false },
    { name: "a hard one stops", usd: 50, hard: true, isChild: false, stops: true },
    { name: "an agent's never stops it", usd: undefined, hard: false, isChild: true, stops: false },
    { name: "an agent's hard one does", usd: undefined, hard: true, isChild: true, stops: true },
  ])("$name", ({ usd, hard, isChild, stops }) =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const under = yield* working(world, "under", { under: top });
        const threadId = isChild ? under : top;
        yield* server.budgets.set(user, {
          threadId,
          dueAt: yield* inMinutes(60),
          hard,
          ...(usd !== undefined && { usd }),
        });
        yield* TestClock.adjust("59 minutes");
        yield* server.refresh;
        assert.isFalse(yield* isStopped(threadId));
        assert.include(
          (yield* linesOf(threadId)).at(-1)?.message,
          "due 8:00 PM America/New_York, 1m left",
        );
        yield* TestClock.adjust("1 minute");
        yield* server.refresh;
        for (const id of [threadId, under]) {
          const [cause] = pauseOf(yield* threadOf(id))?.causes ?? [];
          assert.equal(cause?.type === "budget" && cause.stoppedAtDueDate, stops);
        }
        const stopLines = (yield* linesOf(under)).filter(({ message }) =>
          message?.includes("it was due 8:00 PM America/New_York"),
        );
        assert.lengthOf(stopLines, stops ? 1 : 0);
      }),
    ),
  );

  const runOut = {
    budget: (world: World, top: ThreadId) => spend(world, top, 10),
    "due date": () => TestClock.adjust("61 minutes"),
  };
  const says = {
    budget: { own: "its budget is used up", above: "a budget above it is used up" },
    "due date": { own: "its due date has passed", above: "a due date above it has passed" },
  };
  it.effect.each([
    { first: "budget", second: "due date" },
    { first: "due date", second: "budget" },
  ] as const)(
    "names what still holds a thread once its $first no longer does",
    ({ first, second }) =>
      scenario((world) =>
        Effect.gen(function* () {
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          const under = yield* working(world, "under", { under: top });
          const dueAt = yield* inMinutes(60);
          yield* server.budgets.set(user, { threadId: top, usd: 10, dueAt, hard: true });
          const writesNothingMore = Effect.gen(function* () {
            const events = yield* storedEvents;
            yield* server.refresh;
            yield* server.refresh;
            assert.equal(yield* storedEvents, events);
          });

          yield* runOut[first](world, top);
          yield* server.refresh;
          const stoppedAt = pauseOf(yield* threadOf(top))?.causes[0]?.at;
          const lines = (yield* linesOf(under)).length;
          assert.equal(yield* whyStopped(top), says[first].own);
          assert.equal(yield* whyStopped(under), says[first].above);

          yield* runOut[second](world, top);
          yield* server.refresh;
          assert.equal(yield* whyStopped(top), `${says.budget.own} and ${says["due date"].own}`);
          assert.equal(
            yield* whyStopped(under),
            `${says.budget.above} and ${says["due date"].above}`,
          );
          yield* writesNothingMore;

          yield* server.budgets.set(user, {
            threadId: top,
            ...(first === "budget" ? { usd: 50 } : { dueAt: yield* inMinutes(600) }),
          });
          yield* server.refresh;
          assert.equal(yield* whyStopped(top), says[second].own);
          assert.equal(yield* whyStopped(under), says[second].above);
          assert.equal(pauseOf(yield* threadOf(top))?.causes[0]?.at, stoppedAt);
          assert.lengthOf(yield* linesOf(under), lines);

          yield* writesNothingMore;
        }),
      ),
  );

  it.effect("pulls later dates below it forward, and tells the agents", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const managersDate = yield* inMinutes(600);
        yield* server.budgets.set(user, { threadId: top, dueAt: managersDate });
        const refusal = yield* server.budgets
          .set(agent(top), { threadId: child, dueAt: yield* inMinutes(601) })
          .pipe(
            Effect.flip,
            Effect.flatMap((error) => overTheWire(ThreadBudgetError, error)),
          );
        assert.equal(refusal.reason, "dueAfterManager");
        assert.deepEqual(refusal.dueAbove, { title: "top", dueAt: managersDate });
        assert.equal(
          refusal.detail,
          '"top" above it is due Thu, Jan 1, 1970, 5:00 AM America/New_York, so this can\'t be due later.',
        );
        yield* server.budgets.set(agent(top), { threadId: child, dueAt: yield* inMinutes(500) });
        const earlier = yield* inMinutes(300);
        yield* server.budgets.set(user, { threadId: top, dueAt: earlier });
        yield* server.refresh;
        assert.deepEqual((yield* budgetOf(child))?.dueAt, earlier);
        assert.lengthOf(
          (yield* heardBy(child)).filter((text) =>
            text.includes(
              "now due Thu, Jan 1, 1970, 12:00 AM America/New_York. The thread above it is due then",
            ),
          ),
          1,
        );
      }),
    ),
  );

  it.effect("counts its span from the change, and moves no money when it does", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* server.budgets.set(user, { threadId: top, usd: 100, dueAt: yield* inMinutes(100) });
        yield* spend(world, top, 20);
        yield* spend(world, child, 30);
        yield* TestClock.adjust("80 minutes");
        const before = yield* server.budgets.read(top);
        const dueAt = yield* inMinutes(100);
        const after = yield* server.budgets.set(user, { threadId: top, dueAt });
        for (const { ownUsd, agents, rest, budget } of [before, after]) {
          assert.equal(ownUsd, 20);
          assert.deepEqual(
            agents.map((one) => [one.threadId, one.usedUsd]),
            [[child, 30]],
          );
          assert.equal(rest.usedUsd, 0);
          assert.equal(budget?.usedUsd, 50);
        }
        yield* TestClock.adjust("89 minutes");
        yield* server.refresh;
        assert.equal((yield* budgetOf(top))?.warnedPercent.due, 0);
        yield* TestClock.adjust("1 minute");
        yield* server.refresh;
        assert.equal((yield* budgetOf(top))?.warnedPercent.due, 90);
      }),
    ),
  );
});

describe("who may change it", () => {
  it.effect("follows the thread's place, on this machine and over a link", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const sibling = yield* working(world, "sibling", { under: top });
        const launched = yield* working(world, "launched", { launchedBy: child });
        const linked = yield* working(world, "linked");
        const manager = ThreadId.make("manager-there");
        yield* patchThread(linked, {
          delegatedFrom: { environmentId: THERE, threadId: manager, title: "manager" },
          linkOrigin: { sessionId: "session-there", label: "There" },
        });
        yield* TestClock.adjust("1 second");
        for (const threadId of [top, child, launched, linked])
          yield* server.budgets.set(user, { threadId, usd: 10 });
        const over = (
          environmentId: EnvironmentId,
          threadId: ThreadId,
          linkSessionId?: string,
        ): ThreadBudgetBy => ({
          type: "agent",
          threadId,
          environmentId,
          ...(linkSessionId && { linkSessionId }),
        });

        let usd = 10;
        const raise = (by: ThreadBudgetBy, threadId: ThreadId) =>
          reasonOf(server.budgets.set(by, { threadId, usd: (usd += 0.01) }));
        const cases: ReadonlyArray<[string, ThreadBudgetBy, ThreadId, boolean]> = [
          ["the user, a top thread", user, top, true],
          ["the user, an agent", user, child, true],
          ["a top thread's own agent", agent(top), top, false],
          ["an agent, its own", agent(child), child, false],
          ["its parent", agent(top), child, true],
          ["the parent of its launcher", agent(top), launched, true],
          ["its launcher", agent(child), launched, true],
          ["a sibling", agent(sibling), child, false],
          ["its own agent's child", agent(child), top, false],
          ["the thread there that started it", over(THERE, manager, "session-there"), linked, true],
          ["the same over another link", over(THERE, manager, "session-other"), linked, false],
          ["the same over no link", over(THERE, manager), linked, false],
          ["a bare id of a thread there", agent(manager), linked, false],
          [
            "a thread there named like the parent here",
            over(THERE, top, "session-there"),
            child,
            false,
          ],
          ["a link that names a thread here", over(HERE, top, "session-there"), child, false],
        ];
        for (const [name, by, threadId, isAllowed] of cases)
          assert.equal(yield* raise(by, threadId), isAllowed ? "allowed" : "notAllowed", name);

        yield* TestClock.adjust("1 second");
        yield* saySomething(top, "raise-it");
        yield* saySomething(child, "raise-it-too");
        assert.equal(yield* raise(agent(top), top), "allowed");
        assert.equal(yield* raise(agent(top), top), "notAllowed");
        assert.equal(yield* raise(agent(child), child), "notAllowed");
        assert.equal(
          yield* reasonOf(server.budgets.set(agent(top), { threadId: top, usd: 5 })),
          "allowed",
        );
      }),
    ),
  );

  it.effect("stays with the threads above a deleted one that launched it", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const between = yield* working(world, "between", { launchedBy: top });
        const leaf = yield* working(world, "leaf", { launchedBy: between });
        yield* server.budgets.set(user, { threadId: top, dueAt: yield* inMinutes(60) });
        yield* patchThread(between, { deletedAt: yield* DateTime.now });
        assert.equal(
          yield* reasonOf(server.budgets.set(agent(top), { threadId: leaf, usd: 5 })),
          "allowed",
        );
        assert.equal(
          yield* reasonOf(
            server.budgets.set(user, { threadId: leaf, dueAt: yield* inMinutes(61) }),
          ),
          "dueAfterManager",
        );
      }),
    ),
  );

  it.effect("an agent above goes up to the room above it", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* server.budgets.set(agent(top), { threadId: child, usd: 10 });
        yield* spend(world, top, 40);
        yield* spend(world, child, 10);
        assert.equal(
          yield* reasonOf(server.budgets.set(agent(top), { threadId: child, usd: 500 })),
          "noRoomAbove",
        );
        assert.equal(
          yield* reasonOf(server.budgets.set(agent(top), { threadId: child, usd: 50 })),
          "allowed",
        );
      }),
    ),
  );
});

describe("Let it go on", () => {
  it.effect.each([
    { what: "an amount", figures: { usd: 100 }, spent: 130, label: "$150" },
    { what: "a date", figures: { dueIn: 100 }, spent: 1, label: "1970-01-01 02:05 UTC" },
    { what: "a hard amount", figures: { usd: 1000, hard: true }, spent: 1000, label: "$1,250" },
    {
      what: "a hard amount and date",
      figures: { usd: 100, dueIn: 100, hard: true },
      spent: 100,
      label: "$125 and 1970-01-01 02:05 UTC",
    },
  ])("reaches every client with $what, also after a restart, and one click takes it", (one) =>
    scenario((world) =>
      Effect.gen(function* () {
        const { dueIn, ...figures } = { dueIn: undefined, ...one.figures };
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* server.budgets.set(user, {
          threadId: top,
          ...figures,
          ...(dueIn !== undefined && { dueAt: yield* inMinutes(dueIn) }),
        });
        assert.isNull(yield* offerSeenOn(top));
        yield* spend(world, child, one.spent);
        yield* TestClock.adjust("100 minutes");
        yield* server.refresh;
        yield* endCutTurn(top);
        assert.isNull(yield* offerSeenOn(child));
        const offer = yield* offerSeenOn(top);
        assert.deepEqual(
          offer?.actions.map(({ label }) => label),
          [`Let it go on, to ${one.label}`],
        );

        const restarted = yield* startServer(world);
        yield* TestClock.adjust("1 minute");
        yield* restarted.refresh;
        assert.deepEqual(yield* offerSeenOn(top), offer);
        yield* click(top, offer!);
        assert.isNull(yield* offerSeenOn(top));
        yield* restarted.refresh;
        assert.isFalse(yield* isStopped(top));
        assert.isFalse(yield* isStopped(child));
      }),
    ),
  );

  it.effect("leaves the budget, the pause and the app keys as they were when it is refused", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 130);
        yield* server.refresh;
        yield* endCutTurn(top);
        yield* server.refresh;
        const offer = (yield* offerSeenOn(top))!;
        const now = Effect.gen(function* () {
          const { budget, pause } = yield* threadOf(top);
          return { budget, pause, appKeys: world.appKeyStops };
        });
        const before = yield* now;
        assert.equal(before.appKeys.get(top)?.stopUsd, 0);

        const tooLong = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
        const refused = yield* Effect.flip(click(top, offer, tooLong));
        assert.equal(refused._tag, "OrchestratorCommandRejectedError");
        yield* server.lookBeforeTurns([]);
        yield* server.poll();
        assert.deepEqual(yield* now, before);

        yield* click(top, offer);
        yield* server.lookBeforeTurns([]);
        assert.isFalse(yield* isStopped(top));
        assert.isAbove(world.appKeyStops.get(top)?.stopUsd ?? 0, 0);
      }),
    ),
  );

  it.effect("is gone once the budget changes or is taken off", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 130);
        yield* server.refresh;
        assert.isNotNull(yield* offerSeenOn(top));
        yield* server.budgets.set(user, { threadId: top, usd: 1000 });
        assert.isNull(yield* offerSeenOn(top));
        assert.isUndefined((yield* budgetOf(top))?.goOnTo);
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        assert.isNotNull(yield* offerSeenOn(top));
        yield* server.budgets.set(user, { threadId: top, usd: null });
        assert.isNull(yield* offerSeenOn(top));
      }),
    ),
  );

  it.effect("sends nothing once its date has passed, and has a new one after the next look", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, dueAt: yield* inMinutes(100) });
        yield* TestClock.adjust("100 minutes");
        yield* server.refresh;
        yield* endCutTurn(top);
        const offer = (yield* offerSeenOn(top))!;
        yield* TestClock.adjust("3 hours");
        const refused = yield* Effect.flip(click(top, offer));
        assert.equal(refused._tag, "OrchestratorQuickActionNotOfferedError");
        assert.lengthOf(yield* runsOf(top), 1);
        yield* server.poll();
        yield* click(top, (yield* offerSeenOn(top))!);
        yield* server.refresh;
        assert.isFalse(yield* isStopped(top));
      }),
    ),
  );

  it.effect("goes on with the turn of the click itself, then the queue, and no turn besides", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* saySomething(top, "waiting");
        yield* spend(world, top, 130);
        yield* server.refresh;
        yield* endCutTurn(top);

        const offer = (yield* offerSeenOn(top))!;
        yield* TestClock.adjust("1 second");
        yield* click(top, offer);
        yield* click(top, offer);
        yield* server.refresh;
        assert.equal((yield* budgetOf(top))?.wentOnTo.usd, 150);
        const after = yield* projections.getThreadRecords(top, ["runs", "messages"]);
        const saidIn = (run: OrchestrationV2Run) =>
          after.messages.find(({ id }) => id === run.userMessageId)?.text;
        assert.deepEqual(
          after.runs.map((run) => [saidIn(run), run.status, run.queueHeld === true]),
          [
            ["work", "interrupted", false],
            ["go on then", "queued", false],
            [offer.actions[0]!.label, "starting", false],
          ],
        );
        const continuations = yield* sql`
          SELECT 1 FROM orchestration_v2_effect_outbox WHERE payload_json LIKE '%cutRunId%'
        `;
        assert.lengthOf(continuations, 0);
      }),
    ),
  );

  it.effect("lasts below a manager's date, and past one that is over", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const above = yield* inMinutes(110);
        yield* server.budgets.set(user, { threadId: top, usd: 100, dueAt: above });
        const dueAt = yield* inMinutes(100);
        yield* server.budgets.set(user, { threadId: child, dueAt, hard: true });
        yield* TestClock.adjust("100 minutes");
        yield* server.refresh;
        assert.isTrue(yield* isStopped(child));
        const clicked = Effect.gen(function* () {
          yield* endCutTurn(child);
          yield* click(child, (yield* offerSeenOn(child))!);
          yield* server.refresh;
          yield* server.refresh;
          assert.isFalse(yield* isStopped(child));
          return (yield* budgetOf(child))?.wentOnTo.at;
        });
        assert.deepEqual(yield* clicked, above);

        yield* TestClock.adjust("20 minutes");
        yield* server.refresh;
        assert.isTrue(yield* isStopped(child));
        assert.equal(
          yield* reasonOf(server.budgets.goOn(agent(top), { threadId: child })),
          "dueAfterManager",
        );
        const past = yield* clicked;
        assert.isTrue(DateTime.isGreaterThan(past!, yield* DateTime.now));
      }),
    ),
  );

  it.effect("gives the agent no say in its own budget by itself", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        const raise = (usd: number) =>
          reasonOf(server.budgets.set(agent(top), { threadId: top, usd }));
        const quickAction = { id: "budget-go-on:budget:1:125:", label: "Let it go on, to $125" };
        yield* TestClock.adjust("1 second");
        yield* clickedMessage(top, "clicked", { quickAction, typedLength: 0 });
        assert.equal(yield* raise(200), "notAllowed");
        yield* clickedMessage(top, "another", {
          quickAction: { id: "raise-it", label: "Raise it to $200" },
          typedLength: 0,
        });
        assert.equal(yield* raise(200), "allowed");
        yield* TestClock.adjust("1 second");
        yield* clickedMessage(top, "typed", { quickAction, typedLength: 12 });
        assert.equal(yield* raise(300), "allowed");
        yield* TestClock.adjust("1 second");
        const inMail = { ...quickAction, mailId: "mail" };
        yield* clickedMessage(top, "bare-mail", {
          quickAction: inMail,
          typedLength: inMail.label.length,
        });
        assert.equal(yield* raise(400), "notAllowed");
        yield* clickedMessage(top, "typed-mail", {
          quickAction: inMail,
          typedLength: inMail.label.length + "\n\nRaise it".length,
        });
        assert.equal(yield* raise(400), "allowed");
      }),
    ),
  );

  it.effect("is not offered while a budget above holds the thread too", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        for (const threadId of [top, child])
          yield* server.budgets.set(user, { threadId, usd: 10, hard: true });
        yield* spend(world, child, 10);
        yield* server.refresh;
        assert.isNull(yield* offerSeenOn(child));
        assert.isNotNull(yield* offerSeenOn(top));
        yield* server.budgets.goOn(user, { threadId: top });
        assert.isNotNull(yield* offerSeenOn(child));
      }),
    ),
  );

  it.effect.each([{ who: "the user" }, { who: "its own agent" }])(
    "ends for the figure $who names again, and stops what is spent or late",
    ({ who }) =>
      scenario((world) =>
        Effect.gen(function* () {
          const by = (threadId: ThreadId) => (who === "the user" ? user : agent(threadId));
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          yield* server.budgets.set(user, { threadId: top, usd: 600 });
          yield* spend(world, top, 760);
          yield* server.refresh;
          yield* server.budgets.goOn(user, { threadId: top });
          assert.isFalse(yield* isStopped(top));
          yield* server.budgets.set(by(top), { threadId: top, usd: 600 });
          assert.deepEqual((yield* budgetOf(top))?.wentOnTo, {});
          assert.isTrue(yield* isStopped(top));
          const { changedAt } = (yield* budgetOf(top))!;
          yield* TestClock.adjust("1 second");
          yield* server.budgets.set(by(top), { threadId: top, usd: 600 });
          assert.deepEqual((yield* budgetOf(top))?.changedAt, changedAt);

          const late = yield* working(world, "late");
          const dueAt = yield* inMinutes(60);
          yield* server.budgets.set(user, { threadId: late, dueAt });
          yield* TestClock.adjust("61 minutes");
          yield* server.refresh;
          assert.isTrue(yield* isStopped(late));
          yield* server.budgets.goOn(user, { threadId: late });
          assert.isFalse(yield* isStopped(late));
          yield* server.budgets.set(by(late), {
            threadId: late,
            dueAt,
          });
          assert.deepEqual((yield* budgetOf(late))?.wentOnTo, {});
          assert.isTrue(yield* isStopped(late));
        }),
      ),
  );

  it.effect("ends below a manager whose date is named again, in one write", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const dueAt = yield* inMinutes(60);
        yield* server.budgets.set(user, { threadId: top, usd: 100, dueAt });
        yield* server.budgets.set(user, { threadId: child, usd: 10, dueAt });
        const on = yield* inMinutes(90);
        yield* server.budgets.goOn(user, { threadId: top, at: on });
        yield* server.budgets.goOn(user, { threadId: child, at: on });
        yield* TestClock.adjust("1 second");
        yield* server.budgets.set(user, { threadId: top, dueAt });
        const pulled = yield* budgetOf(child);
        assert.deepEqual(pulled?.wentOnTo, {});
        yield* TestClock.adjust("1 second");
        yield* server.refresh;
        assert.deepEqual(yield* budgetOf(child), pulled);
      }),
    ),
  );
});

describe("what is used", () => {
  it.effect("never falls, whatever vanishes, fails or restarts in whatever order", () =>
    scenario((world) =>
      Effect.gen(function* () {
        let server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const far = threadOn(world, THERE, "far", top);
        yield* server.budgets.set(user, { threadId: top, usd: 20, hard: true });
        const steps = [
          spend(world, far, 1.3),
          Effect.sync(() => {
            if (!world.silent.delete(THERE)) world.silent.add(THERE);
          }),
          spend(world, top, 1.7),
          spend(world, child, 2.3),
          Effect.sync(() => {
            world.costs = world.costs.filter(({ threadId }) => threadId !== child);
          }),
          Effect.sync(() => {
            world.costs.shift();
          }),
          Effect.sync(() => {
            world.failsToCount = !world.failsToCount;
          }),
          startServer(world).pipe(
            Effect.map((next) => {
              server = next;
            }),
          ),
        ];
        let highestUsd = 0;
        let wasOut = false;
        for (const _ of Array.from({ length: 300 })) {
          yield* steps[yield* Random.nextIntBetween(0, steps.length - 1)]!;
          yield* server.refresh;
          const { budget } = yield* threadOf(top);
          const usedUsd = yield* server.figures.usedUsd(budget!);
          assert.isAtLeast(usedUsd, highestUsd);
          highestUsd = usedUsd;
          const isOut = yield* isStopped(top);
          assert.isTrue(isOut || !wasOut);
          wasOut = isOut;
        }
        assert.isTrue(wasOut);
      }).pipe(Random.withSeed("used never falls")),
    ),
  );

  it.effect("keeps the last cost of a machine that is silent, and adds what is new here", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const before = yield* startServer(world);
        const top = yield* working(world, "top");
        const near = threadOn(world, THERE, "near", top);
        const behind = threadOn(world, BEHIND, "behind", near);
        yield* before.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 10);
        yield* spend(world, near, 20);
        yield* spend(world, behind, 5);
        yield* before.refresh;
        world.silent.add(THERE);
        yield* spend(world, top, 1);
        yield* before.refresh;
        assert.equal((yield* before.budgets.read(top)).budget?.usedUsd, 36);

        const server = yield* startServer(world);
        yield* spend(world, top, 2);
        yield* server.refresh;
        assert.equal((yield* server.budgets.read(top)).budget?.usedUsd, 38);

        world.silent.clear();
        yield* spend(world, near, 4);
        yield* server.refresh;
        assert.equal((yield* server.budgets.read(top)).budget?.usedUsd, 42);

        world.costs = world.costs.filter(({ threadId }) => threadId !== behind);
        yield* spend(world, top, 3);
        yield* server.refresh;
        assert.equal((yield* server.budgets.read(top)).budget?.usedUsd, 45);
      }),
    ),
  );

  it.effect(
    "reopens the shared budget by explicit priority and due date, ignoring the background shelf",
    () =>
      scenario((world) =>
        Effect.gen(function* () {
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          yield* server.budgets.set(user, { threadId: top, usd: 10, hard: true });
          for (const [name, tags, minutes] of [
            ["a-low", ["priority:low"], 1],
            ["b-later", ["priority:normal"], 20],
            ["c-background", ["backgrounded"], 10],
            ["d-high", ["priority:high"], null],
          ] as const) {
            const threadId = yield* working(world, name, { under: top });
            yield* patchThread(threadId, { tags });
            if (minutes !== null)
              yield* server.budgets.set(agent(top), { threadId, dueAt: yield* inMinutes(minutes) });
          }
          yield* TestClock.adjust("1 second");
          yield* spend(world, top, 11);
          yield* server.refresh;
          yield* server.budgets.goOn(user, { threadId: top, usd: 20 });
          assert.deepEqual(world.resumed, ["d-high", "c-background", "b-later", "top", "a-low"]);
        }),
      ),
  );

  it.effect("holds up no change of a budget while a machine keeps its answer back", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        yield* server.budgets.set(user, { threadId: top, usd: 10, hard: true });
        yield* TestClock.adjust("1 second");
        yield* spend(world, child, 11);
        yield* server.refresh;
        assert.isTrue(yield* isStopped(child));

        const answer = yield* Deferred.make<void>();
        world.answers = Deferred.await(answer);
        const seconds = Effect.forEach([1, 2, 3], () => TestClock.adjust("1 second"));
        const after = <A, E>(change: Effect.Effect<A, E>) =>
          change.pipe(Effect.forkScoped, Effect.tap(seconds), Effect.flatMap(Fiber.join));
        const wentOn = yield* after(server.budgets.goOn(user, { threadId: top, usd: 20 }));
        assert.isFalse(yield* isStopped(top));
        assert.isFalse(yield* isStopped(child));
        assert.equal(wentOn.budget?.usedUsd, 11);
        assert.deepEqual(
          wentOn.agents.map(({ threadId, usedUsd }) => [threadId, usedUsd]),
          [[child, 11]],
        );
        const lowered = yield* after(server.budgets.set(user, { threadId: top, usd: 12 }));
        assert.equal(lowered.budget?.usd, 12);

        yield* spend(world, child, 2);
        yield* Deferred.succeed(answer, undefined);
        yield* server.refresh;
        assert.isTrue(yield* isStopped(child));
      }),
    ),
  );

  it.effect("has the limits of a click in force before its turn while a count is slow", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 10, hard: true });
        yield* TestClock.adjust("1 second");
        yield* spend(world, top, 11);
        yield* server.refresh;
        const budgetId = (yield* budgetOf(top))!.id;
        assert.equal((yield* server.figures.amounts(budgetId))?.stopUsd, 10);

        world.answers = Effect.never;
        yield* server.refresh.pipe(Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        yield* click(top, (yield* offerSeenOn(top))!);
        yield* server.lookBeforeTurns([]);
        assert.isAbove((yield* server.figures.amounts(budgetId))?.stopUsd ?? 0, 11);
      }),
    ),
  );

  it.effect("is known to the first turn after a restart, and no later turn waits", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 10, hard: true });
        yield* spend(world, top, 4);
        yield* server.refresh;

        const { figures, lookBeforeTurns } = yield* startServer(world);
        const firstTurn = yield* figures.beforeTurn(top).pipe(Effect.forkScoped);
        yield* lookBeforeTurns(Option.toArray(yield* Stream.runHead(figures.turnsWaiting)));
        yield* Fiber.join(firstTurn);
        assert.equal((yield* figures.amounts((yield* budgetOf(top))!.id))?.stopUsd, 10);
        yield* figures.beforeTurn(top);
      }),
    ),
  );

  it.effect("is not written for other threads before a turn", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 1);
        yield* server.refresh;
        const { writes } = world;
        yield* server.lookBeforeTurns([]);
        assert.equal(world.writes, writes);
        assert.equal((yield* server.budgets.read(top)).budget?.usedUsd, 1);
      }),
    ),
  );

  it.effect("is the sum of the thread, its agents, its apps and the rest", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        const far = threadOn(world, THERE, "far", top);
        yield* server.budgets.set(user, { threadId: top, usd: 100 });
        yield* spend(world, top, 10);
        yield* spend(world, child, 7);
        yield* spend(world, far, 20);
        yield* spend(world, child, 5, "documents");
        yield* server.refresh;
        const rowsOf = (threadId: ThreadId) =>
          server.budgets.read(threadId).pipe(
            Effect.map(({ ownUsd, agents, apps, rest }) => ({
              ownUsd,
              agents: agents.map(({ title, usedUsd }) => [title, usedUsd]),
              apps: apps.map(({ label, usedUsd }) => [label, usedUsd]),
              restUsd: rest.usedUsd,
            })),
          );
        assert.deepEqual(yield* rowsOf(top), {
          ownUsd: 10,
          agents: [
            ["far", 20],
            ["child", 7],
          ],
          apps: [["documents", 5]],
          restUsd: 0,
        });

        world.silent.add(THERE);
        yield* server.refresh;
        assert.deepEqual(yield* rowsOf(top), {
          ownUsd: 10,
          agents: [["child", 7]],
          apps: [["documents", 5]],
          restUsd: 20,
        });
      }),
    ),
  );

  const awaitedCommand = {
    taskId: "suite",
    kind: "command" as const,
    awaited: true as const,
  };

  it.effect.each([
    { name: "waits on its command", tasks: [awaitedCommand], isSettled: false },
    {
      name: "left a server running",
      tasks: [{ taskId: "server", kind: "command" as const }],
      isSettled: true,
    },
    { name: "has nothing left to do", tasks: [], isSettled: true },
    { name: "works in a turn", tasks: [], isWorking: true, isSettled: false },
    { name: "was deleted", tasks: [awaitedCommand], isDeleted: true, isSettled: true },
  ])(
    "an agent whose task is over and that $name has isSettled $isSettled",
    ({ tasks, isWorking = false, isDeleted = false, isSettled }) =>
      scenario((world) =>
        Effect.gen(function* () {
          const server = yield* startServer(world);
          const top = yield* working(world, "top");
          const child = yield* working(world, "child", { under: top });
          yield* server.budgets.set(user, { threadId: top, usd: 100 });
          yield* spend(world, child, 7);
          yield* setBackgroundTasks(child, tasks);
          if (!isWorking) yield* setRun(child, "completed");
          if (isDeleted) yield* patchThread(child, { deletedAt: yield* DateTime.now });
          world.withoutTask.add(child);
          yield* server.refresh;

          const { agents } = yield* server.budgets.read(top);
          assert.deepEqual(
            agents.map((one) => [one.threadId, one.isSettled]),
            [[child, isSettled]],
          );
        }),
      ),
  );

  const rowOf = (environmentId: EnvironmentId, name: string, usedUsd: number) => ({
    environmentId,
    threadId: ThreadId.make(name),
    title: name,
    usedUsd,
    isSettled: false,
  });
  const countOf = (
    costUsd: number,
    under: ReadonlyArray<ReturnType<typeof rowOf>>,
    there?: number,
    behind?: number,
  ) =>
    BudgetCounting.budgetCountOf({
      all: {
        threads: under.length + 1,
        totals: {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        costUsd,
        models: [],
        apps: [{ label: "documents", usd: 2, calls: 1, unpricedModels: [] }],
        providerTurns: 1,
        unmeasuredTurns: 0,
        unpricedTurns: 0,
        toolCalls: 0,
        activeMs: 0,
        firstActivityAt: null,
        lastActivityAt: null,
      },
      counted: [rowOf(HERE, "top", 10), ...under],
      machines: [
        ...(there === undefined ? [] : [{ environmentId: THERE, label: "There", costUsd: there }]),
        ...(behind === undefined
          ? []
          : [{ environmentId: BEHIND, label: "Behind", costUsd: behind }]),
      ],
      roots: [],
      missing: [
        ...(there === undefined ? [{ environmentId: THERE, label: "There" }] : []),
        ...(behind === undefined ? [{ environmentId: BEHIND, label: "Behind" }] : []),
      ],
    });
  const moved = countOf(21, [rowOf(THERE, "moved", 9)], 3);

  it.effect.each([
    {
      name: "work launched on a linked machine",
      reads: [countOf(17, [rowOf(THERE, "launched", 5)], 5)],
      agents: [["launched", 5]],
      restUsd: 0,
      usedUsd: 17,
    },
    {
      name: "turns a message opened in someone else's thread",
      reads: [countOf(21, [rowOf(THERE, "launched", 5)], 5)],
      agents: [["launched", 5]],
      restUsd: 4,
      usedUsd: 21,
    },
    {
      name: "a thread that moved",
      reads: [countOf(18, [rowOf(HERE, "moved", 6)], 0), moved],
      agents: [["moved", 9]],
      restUsd: 0,
      usedUsd: 21,
    },
    {
      name: "a thread that moved to a machine that is silent now",
      reads: [moved, countOf(18, [rowOf(HERE, "moved", 6)])],
      agents: [["moved", 6]],
      restUsd: 3,
      usedUsd: 21,
    },
    {
      name: "a machine behind a linked one that falls silent",
      reads: [
        countOf(24, [rowOf(THERE, "launched", 5), rowOf(BEHIND, "further", 7)], 5, 7),
        countOf(18, [rowOf(THERE, "launched", 6)], 6),
      ],
      agents: [["launched", 6]],
      restUsd: 7,
      usedUsd: 25,
    },
  ])("adds up over its rows with $name", ({ reads, agents, restUsd, usedUsd }) =>
    Effect.gen(function* () {
      const figures = yield* BudgetFigures.make;
      const budget = { id: ThreadBudgetId.make("budget:1"), usedUsd: 0, offsetUsd: 0, linked: [] };
      for (const count of reads) yield* figures.useOf(budget, count);
      const count = reads.at(-1)!;
      const use = yield* figures.useOf(budget, count);
      assert.equal(use.usedUsd, usedUsd);
      const rows = breakdownOf(
        use.usedUsd,
        count,
        count.agents.map((one) => ({ ...one, usd: null, dueAt: null, isStopped: false })),
      );
      assert.equal(rows.ownUsd, 10);
      assert.deepEqual(
        rows.agents.map(({ title, usedUsd: usd }) => [title, usd]),
        agents,
      );
      assert.deepEqual(
        rows.apps.map(({ usedUsd: usd }) => usd),
        [2],
      );
      assert.equal(rows.rest.usedUsd, restUsd);
    }),
  );

  it.effect("starts at nothing, and counts each cost around the change once", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        world.countsFromEarlierMs = 30_000;
        yield* spend(world, top, 400);
        yield* TestClock.adjust("40 seconds");
        yield* spend(world, top, 100);
        yield* TestClock.adjust("10 seconds");
        const { budget } = yield* server.budgets.set(user, { threadId: top, usd: 100 });
        assert.equal(budget?.usedUsd, 0);
        yield* spend(world, top, 7);
        yield* server.refresh;
        assert.equal((yield* server.budgets.read(top)).budget?.usedUsd, 7);
        yield* TestClock.adjust("1 minute");
        yield* spend(world, top, 5);
        yield* server.refresh;
        assert.equal((yield* server.budgets.read(top)).budget?.usedUsd, 12);
      }),
    ),
  );
});

describe("the line at a turn's start", () => {
  it.effect("says the date always and the money past 90%, from the nearest budget", () =>
    scenario((world) =>
      Effect.gen(function* () {
        const server = yield* startServer(world);
        const top = yield* working(world, "top");
        const child = yield* working(world, "child", { under: top });
        assert.equal(yield* server.turnLine(child), "");
        yield* server.budgets.set(user, { threadId: top, usd: 100, dueAt: yield* inMinutes(120) });
        const early = yield* server.turnLine(child);
        assert.include(early, "due 9:00 PM America/New_York, 2h left");
        assert.notInclude(early, "$");
        yield* spend(world, child, 93);
        yield* server.refresh;
        assert.include(yield* server.turnLine(top), "$93 of this thread's $100 budget is used");
        assert.include(
          yield* server.turnLine(child),
          '$93 of the $100 budget of "top", which this thread works under, is used',
        );
      }),
    ),
  );
});
