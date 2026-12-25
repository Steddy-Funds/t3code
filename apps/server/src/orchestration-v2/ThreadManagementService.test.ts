import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type ThreadBudget,
  ThreadBudgetId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const startedAt = DateTime.makeUnsafe("2026-07-24T09:00:00.000Z");
const budget: ThreadBudget = {
  id: ThreadBudgetId.make("budget:forged"),
  startedAt: startedAt,
  changedAt: startedAt,
  offsetUsd: 0,
  usd: 50,
  dueAt: null,
  hard: false,
  wentOnTo: {},
  usedUsd: 0,
  warnedPercent: { usd: 0, due: 0 },
  linked: [],
};
const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerCore, layerReceipts, layerSettings)
        : Layer.mergeAll(
            layerCore,
            layerReceipts,
            layerSettings,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
    budget,
    gatewayKey: "spare",
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
  expect(stamped).not.toHaveProperty("budget");

  const delegated = ThreadManagementService.withCreationProvenance(
    {
      type: "delegated_task.request",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:thread-management:delegate"),
      parentThreadId: command.threadId,
      parentRunId: RunId.make("run:thread-management"),
      parentNodeId: NodeId.make("node:thread-management"),
      task: "Work",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      budget,
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(delegated).toMatchObject({ createdBy: "user", creationSource: "web", task: "Work" });
  expect(delegated).not.toHaveProperty("budget");
  expect(stamped).not.toHaveProperty("gatewayKey");
  const fork = ThreadManagementService.withCreationProvenance(
    {
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:thread-management:fork"),
      sourceThreadId: command.threadId,
      targetThreadId: ThreadId.make("thread:thread-management:fork"),
      sourcePoint: { type: "latest_stable" },
      gatewayKey: "spare",
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(fork).not.toHaveProperty("gatewayKey");

  const dispatchMode = {
    type: "defer_start",
    workspaceStrategy: { type: "root" },
    place: "sandbox",
  } as const;
  const message = ThreadManagementService.withCreationProvenance(
    {
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("command:thread-management:message"),
      threadId: command.threadId,
      messageId: MessageId.make("message:thread-management:message"),
      text: "Hello",
      attachments: [],
      dispatchMode: {
        ...dispatchMode,
        machineAccess: {
          environmentId: EnvironmentId.make("environment:elsewhere"),
          level: "run",
          folders: ["/work"],
          durationMs: 1,
          chosenBy: AuthSessionId.make("forged"),
        },
      },
    },
    { createdBy: "user", creationSource: "web" },
  );
  expect(message).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(message).toHaveProperty("dispatchMode", dispatchMode);
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  ["a usage limit", "usage_limit"],
  ["an ordinary error", "provider_error"],
] as const)(
  "waitForThread ends with the failed run when %s keeps the queue waiting",
  ([, failureClass]) => {
    const projectId = ProjectId.make("project:thread-management:wait-stopped");
    const threadId = ThreadId.make("thread:thread-management:wait-stopped");

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait-stopped:create"),
        threadId,
        projectId,
        title: "Stopped",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      for (const [text, type] of [
        ["first", "start_immediately"],
        ["queued", "queue_after_active"],
      ] as const)
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`wait-stopped:${text}`),
          threadId,
          messageId: MessageId.make(`wait-stopped:${text}`),
          text,
          attachments: [],
          dispatchMode: { type },
          createdBy: "agent",
          creationSource: "mcp",
        });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const [first, queued] = [runs[0]!, runs[1]!];
      const wait = { projectId, threadId, timeoutMs: 60_000 };
      const waiters = yield* Effect.forEach(
        [wait, { ...wait, runId: queued.id, untilDelegatedWorkSettled: true }],
        (input) => threads.waitForThread(input).pipe(Effect.forkChild),
      );
      yield* TestClock.adjust("50 millis");
      for (const waiter of waiters) expect(waiter.pollUnsafe()).toBeUndefined();

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait-stopped:event:error"),
            type: "turn-item.updated",
            threadId,
            runId: first.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:wait-stopped:error"),
              threadId,
              runId: first.id,
              nodeId: first.rootNodeId,
              providerThreadId: first.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 100,
              type: "error",
              status: "failed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: failureClass,
                message: "Stopped",
                code: null,
                retryable: null,
              },
            },
          },
          {
            id: EventId.make("wait-stopped:event:failed"),
            type: "run.updated",
            threadId,
            runId: first.id,
            occurredAt: now,
            payload: { ...first, status: "failed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* TestClock.adjust("1 minute");
      for (const waiter of waiters)
        expect(yield* Fiber.join(waiter)).toMatchObject({
          timedOut: false,
          run: { id: first.id, status: "failed" },
        });
    }).pipe(Effect.provide(makeLayer()));
  },
);

it.effect.each([
  ["the gateway's budget", "failed"],
  ["a pause", "interrupted"],
] as const)("waitForThread follows a turn %s stopped into the one that goes on", ([by, status]) => {
  const projectId = ProjectId.make("project:thread-management:wait-paused");
  const threadId = ThreadId.make("thread:thread-management:wait-paused");

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("wait-paused:create"),
      threadId,
      projectId,
      title: "Paused",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("wait-paused:first"),
      threadId,
      messageId: MessageId.make("wait-paused:first"),
      text: "Do the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const waiters = yield* Effect.forEach([undefined, true] as const, (untilDelegatedWorkSettled) =>
      threads
        .waitForThread({
          projectId,
          threadId,
          runId: first.id,
          timeoutMs: 60_000,
          ...(untilDelegatedWorkSettled && { untilDelegatedWorkSettled }),
        })
        .pipe(Effect.forkChild),
    );
    if (by === "a pause")
      yield* orchestrator.dispatch({
        type: "thread.pause.add",
        commandId: CommandId.make("wait-paused:pause"),
        threadId,
        cause: { type: "budget", id: "budget:1", at: DateTime.formatIso(now) },
      });
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("wait-paused:event:error"),
          type: "turn-item.updated",
          threadId,
          runId: first.id,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("turn-item:wait-paused:error"),
            threadId,
            runId: first.id,
            nodeId: first.rootNodeId,
            providerThreadId: first.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 100,
            type: "error",
            status: "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "usage_limit",
              message: "Stopped",
              code: null,
              retryable: null,
              outage: "key_budget",
              resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 30 })),
            },
          },
        },
        {
          id: EventId.make("wait-paused:event:failed"),
          type: "run.updated",
          threadId,
          runId: first.id,
          occurredAt: now,
          payload: { ...first, status, startedAt: now, completedAt: now },
        },
      ],
    });
    yield* TestClock.adjust("30 seconds");
    for (const waiter of waiters) expect(waiter.pollUnsafe()).toBeUndefined();

    const secondId = RunId.make("run:wait-paused:second");
    const later = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("wait-paused:event:ended"),
          type: "thread.metadata-updated",
          threadId,
          occurredAt: later,
          payload: { ...(yield* orchestrator.getThreadProjection(threadId)).thread, pause: null },
        },
        {
          id: EventId.make("wait-paused:event:second"),
          type: "run.created",
          threadId,
          runId: secondId,
          occurredAt: later,
          payload: {
            ...first,
            id: secondId,
            ordinal: 2,
            status: "completed",
            [by === "a pause" ? "pauseContinuationOfRunId" : "usageLimitContinuationOfRunId"]:
              first.id,
            startedAt: later,
            completedAt: later,
          },
        },
      ],
    });
    yield* TestClock.adjust("1 minute");
    for (const waiter of waiters)
      expect(yield* Fiber.join(waiter)).toMatchObject({
        timedOut: false,
        run: { id: secondId, status: "completed" },
      });
  }).pipe(Effect.provide(makeLayer()));
});

it.effect("waitForThread follows a queued message into the run that delivered it", () => {
  const projectId = ProjectId.make("project:thread-management:wait-merged");
  const threadId = ThreadId.make("thread:thread-management:wait-merged");

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("wait-merged:create"),
      threadId,
      projectId,
      title: "Merged",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (name: string, type: "start_immediately" | "queue_after_active") =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`wait-merged:${name}`),
        threadId,
        messageId: MessageId.make(`wait-merged:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("delivering", "start_immediately");
    yield* send("queued", "queue_after_active");
    const before = yield* orchestrator.getThreadProjection(threadId);
    const delivering = before.runs.find((run) => run.ordinal === 1)!;
    const queued = before.runs.find((run) => run.ordinal === 2)!;
    const message = before.messages.find((candidate) => candidate.id === queued.userMessageId)!;
    const updateRun = (name: string, payload: typeof delivering) =>
      ({
        id: EventId.make(`wait-merged:event:${name}`),
        type: "run.updated",
        threadId,
        runId: payload.id,
        occurredAt: now,
        payload,
      }) as const;

    const wait = { projectId, threadId, runId: queued.id, timeoutMs: 60_000 };
    const waiter = yield* threads.waitForThread(wait).pipe(Effect.forkChild);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("wait-merged:event:message"),
          type: "message.updated",
          threadId,
          runId: delivering.id,
          occurredAt: now,
          payload: { ...message, runId: delivering.id },
        },
        updateRun("merged", {
          ...queued,
          status: "cancelled",
          completedAt: now,
          mergedIntoRunId: delivering.id,
        }),
      ],
    });
    yield* TestClock.adjust("50 millis");
    expect(waiter.pollUnsafe()).toBeUndefined();
    yield* eventSink.write({
      events: [updateRun("delivered", { ...delivering, status: "completed", completedAt: now })],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: delivering.id, status: "completed" },
    });
    expect(yield* threads.waitForThread(wait)).toMatchObject({ run: { id: delivering.id } });

    // A server restart cut the delivering run off; the run that resumed it carries the answer.
    const restartedId = RunId.make("run:thread-management:wait-merged:restarted");
    yield* eventSink.write({
      events: [
        updateRun("interrupted", { ...delivering, status: "interrupted", completedAt: now }),
        {
          id: EventId.make("wait-merged:event:restarted"),
          type: "run.created",
          threadId,
          runId: restartedId,
          occurredAt: now,
          payload: {
            ...delivering,
            id: restartedId,
            ordinal: 3,
            status: "completed",
            completedAt: now,
            restartContinuationOfRunId: delivering.id,
          },
        },
      ],
    });
    expect(
      yield* threads.waitForThread({ ...wait, untilDelegatedWorkSettled: true }),
    ).toMatchObject({ timedOut: false, run: { id: restartedId } });
  }).pipe(Effect.provide(makeLayer()));
});

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});
