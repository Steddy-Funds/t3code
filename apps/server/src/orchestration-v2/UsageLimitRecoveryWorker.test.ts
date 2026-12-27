import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderThreadId,
  ProviderTurnId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TextGenerationError,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  OrchestratorMcpTaskCancelInput,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type ProviderOutage,
} from "@t3tools/contracts";
import type { GatewayAccess, ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  FAKE_GATEWAY_URL,
  FAKE_READER_KEY,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as GatewayBudgetClient from "../gatewayBudget/GatewayBudgetClient.ts";
import { budgetPauseText } from "../gatewayBudget/budgetPauseText.ts";
import * as GatewayKeyBudget from "../gatewayBudget/GatewayKeyBudget.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { resolveProviderStatusCachePath } from "../provider/providerStatusCache.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { readChildAtFailure } from "./QueueBehindFailure.ts";
import { WAKE_CUT_SHORT_NOTE } from "./RestartBackgroundNote.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };

const makeDelegationLayer = Effect.fnUntraced(function* (
  options: {
    readonly name: string;
    readonly settings: { readonly autoResumeLimitedThreads: boolean };
    readonly runEffectWorker?: boolean;
    readonly endpointRefusesWith?: () => string;
    readonly gateway?: {
      readonly access: GatewayAccess;
      readonly layerKeyBudget: Layer.Layer<never>;
      readonly makeRegistry: (
        endpoint: ProviderInstance,
      ) => Effect.Effect<ProviderRegistry.ProviderRegistry["Service"], never, Scope.Scope>;
    };
  } & Pick<
    Parameters<typeof McpToolkitSupport.makeScriptedProviderAdapter>[0],
    "onInterrupt" | "onOpen" | "onStart"
  >,
) {
  const cwd = yield* checkpointWorkspace(options.name);
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const looks: Array<string> = [];
  const { endpointRefusesWith, gateway } = options;
  const endpoint = {
    instanceId,
    driverKind: driver,
    auth: { credentialBinding: { owner: "provider", key: "endpoint" } },
    snapshot: {
      getSnapshot: Effect.succeed({
        instanceId,
        driver,
        auth: {
          status: "authenticated",
          type: "customEndpoint",
          endpoint: "https://gateway.example",
        },
        checkedAt: "1970-01-01T00:00:00.000Z",
        models: [{ slug: modelSelection.model }],
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        slashCommands: [],
        skills: [],
      }),
      streamChanges: Stream.empty,
    },
    ...(gateway && { gatewayAccess: Effect.succeed(gateway.access) }),
    textGeneration: {
      generateThreadTitle: ({ modelSelection: { model } }: { modelSelection: { model: string } }) =>
        Effect.suspend(() => {
          looks.push(model);
          return Effect.fail(
            new TextGenerationError({
              operation: "generateThreadTitle",
              detail: `Claude CLI command failed: ${endpointRefusesWith?.()}`,
            }),
          );
        }),
    },
  } as unknown as ProviderInstance;
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver,
    model: modelSelection.model,
    cwd,
    capabilities: ClaudeProviderCapabilities,
    turns,
    ...(options.onInterrupt && { onInterrupt: options.onInterrupt }),
    ...(options.onOpen && { onOpen: options.onOpen }),
    ...(options.onStart && { onStart: options.onStart }),
  });
  const layerRealRegistry =
    gateway &&
    Layer.succeed(ProviderRegistry.ProviderRegistry, yield* gateway.makeRegistry(endpoint));
  const layer = OrchestratorMcpService.layer.pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: `t3-${options.name}-`,
        name: options.name,
        adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
        providerRegistry:
          layerRealRegistry ??
          ProviderRegistryMock.layer([
            {
              instanceId,
              driver,
              enabled: true,
              installed: true,
              version: "test",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "1970-01-01T00:00:00.000Z",
              models: [
                {
                  slug: modelSelection.model,
                  name: modelSelection.model,
                  isCustom: false,
                  capabilities: null,
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ]),
        settings: options.settings,
        runEffectWorker: options.runEffectWorker ?? false,
        ...(endpointRefusesWith !== undefined && {
          providerInstances: {
            getInstance: () => Effect.succeed(endpoint),
            listInstances: Effect.succeed([endpoint]),
          },
        }),
        environmentDescriptor: descriptorOf(
          EnvironmentId.make(`environment:${options.name}`),
          options.name,
        ),
      }),
    ),
    Layer.provide(layerRealRegistry ?? Layer.empty),
    Layer.provide(gateway?.layerKeyBudget ?? Layer.empty),
  );
  return { cwd, turns, looks, layer };
});

const delegationSteps = Effect.fnUntraced(function* (cwd: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
  // runs, so an event committed in between would be missed and the join would hang.
  const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    eventSink
      .latestSequence()
      .pipe(
        Effect.flatMap((afterSequence) =>
          orchestrator
            .streamDomainEventsFrom(afterSequence)
            .pipe(Stream.filter(predicate), Stream.take(1), Stream.runDrain, Effect.forkScoped),
        ),
      );
  const turnRunning = () =>
    watch((event) => event.type === "provider-turn.updated" && event.payload.status === "running");
  const startParent = Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:delegation-parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:delegation"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:start-parent"),
      text: "Delegate a review",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    return {
      type: "delegated_task.request",
      commandId: CommandId.make("delegate"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Review the change",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    } as const;
  });
  return { orchestrator, watch, turnRunning, startParent };
});

/** The turn's end as the adapter reports it. */
const endTurn = (
  { turn, events }: McpToolkitSupport.ScriptedStartedTurn,
  end:
    | { readonly status: "completed" | "interrupted" }
    | {
        readonly status: "failed";
        readonly failureItemOrdinal: number;
        readonly failure: Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { type: "turn.terminal"; status: "failed" }
        >["failure"];
      },
  row?: Partial<OrchestrationV2ProviderTurn>,
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
    yield* Queue.offerAll(events, [
      {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: turn.providerThread.id,
          nodeId: turn.rootNodeId,
          runAttemptId: turn.attemptId,
          nativeTurnRef: null,
          ordinal: turn.providerTurnOrdinal,
          status: end.status,
          startedAt: now,
          completedAt: now,
          ...row,
        },
      },
      {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThread.id,
        providerTurnId,
        runOrdinal: turn.runOrdinal,
        threadDisposition: "reusable",
        ...(end.status === "failed" ? end : { ...end, failure: null }),
      },
    ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>);
  });

const usageLimit = (resetAt: DateTime.Utc) =>
  ({
    status: "failed",
    failureItemOrdinal: 1,
    failure: {
      class: "usage_limit",
      message: "Claude usage limit reached.",
      code: null,
      retryable: null,
      resetAt: DateTime.formatIso(resetAt),
    },
  }) as const;

const wakeCommand = (threadId: ThreadId, id: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(`message:${id}`),
    text: id,
    notification: {
      source: { kind: "background_task" },
      outcome: "completed",
      summary: id,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "provider",
  }) as const;

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const sweeps = new Map<string, Effect.Effect<void>>();
        const { turns, cwd, layer } = yield* makeDelegationLayer({
          name: "task-cancel-usage-limit",
          settings: { autoResumeLimitedThreads: true },
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const { orchestrator, watch, turnRunning, startParent } = yield* delegationSteps(cwd);
          const parentRunning = yield* turnRunning();
          const delegation = yield* startParent;
          const { parentThreadId } = delegation;
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const childRunning = yield* turnRunning();
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-usage-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = endTurn(child, usageLimit(DateTime.add(now, { minutes: 60 })));
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("50 minutes");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* worker.drain();
            // The limit still holds starts, but the provider already does a wake's turn by itself.
            const wokenThreadId = siblings.find((item) => item.id !== task.id)!.childThreadId!;
            yield* orchestrator.dispatch(wakeCommand(wokenThreadId, "wake"));
            const held = yield* Deferred.make<void>();
            assert.isFalse(
              yield* worker.runOnce({ lane: "turns", delegateFilter: "foreground" }),
              "The last place is the user's.",
            );
            const wakeRunning = yield* turnRunning();
            assert.equal(
              yield* worker
                .runOnce({
                  lane: "turns",
                  // The claim of a lane whose last places are kept for other starts.
                  delegateFilter: [[instanceId, null, null]],
                  launchSlot: { capacity: 1, release: Deferred.succeed(held, undefined) },
                })
                .pipe(
                  Effect.map((claimed) => (claimed ? "started" : "not claimed")),
                  Effect.raceFirst(Deferred.await(held).pipe(Effect.as("held"))),
                ),
              "started",
            );
            yield* Fiber.join(wakeRunning);
            yield* TestClock.adjust("1 second");
            assert.deepEqual(
              turns.slice(2).map((entry) => entry.turn.threadId),
              [wokenThreadId],
            );
            // Its answer comes now, but the provider took the work before it refused the other.
            const wakeEnded = yield* watch(
              (event) => event.type === "run.updated" && event.payload.status === "completed",
            );
            const answeredAt = yield* DateTime.now;
            yield* endTurn(
              turns[2]!,
              { status: "completed" },
              {
                startedAt: DateTime.subtract(now, { minutes: 10 }),
                tokenUsage: {
                  usedTokens: 10,
                  outputTokens: 5,
                  updatedAt: DateTime.formatIso(answeredAt),
                },
              },
            );
            yield* Fiber.join(wakeEnded);
            yield* worker.drain();
            yield* orchestrator.dispatch({
              ...delegation,
              commandId: CommandId.make("still-limited"),
            });
            const stillHeld = yield* Deferred.make<void>();
            yield* worker
              .runOnce({
                lane: "turns",
                launchSlot: { capacity: 1, release: Deferred.succeed(stillHeld, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(stillHeld);
            yield* TestClock.adjust("5 minutes");
            assert.lengthOf(turns, 3);
          }
          assert.equal(cancelled, cancelStatus);
          yield* TestClock.adjust("1 hour");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("a child that stopped on a failure with a start in its queue", () => {
  it.effect.each([
    { failed: "provider_error", start: "made way for a wake", unread: undefined },
    { failed: "usage_limit", start: "made way for a wake", unread: undefined },
    { failed: "provider_error", start: "is held", unread: 1 },
    { failed: "usage_limit", start: "waits for the limit", unread: 1 },
  ] as const)("counts a start that $start as unread after $failed: $unread", (expected) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:child");
      const thread = makeThread(threadId, now);
      const person = makeRun(threadId, RunId.make("run:person"), now, { status: "failed" });
      const start = makeRun(threadId, RunId.make("run:start"), now, {
        ordinal: 2,
        status: "queued",
        ...(expected.start === "made way for a wake" && { yieldedToWake: true }),
        ...(expected.start === "is held" && { queueHeld: true }),
      });
      const message = makeMessage(threadId, start.userMessageId, now, {
        role: "user",
        createdBy: "agent",
        runId: start.id,
      });
      const failure = makeProviderFailureTurnItem({
        id: TurnItemId.make("failure"),
        driver,
        threadId,
        runId: person.id,
        nodeId: person.rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:child"),
        providerTurnId: ProviderTurnId.make("provider-turn:person"),
        itemOrdinal: 1,
        failure: makeProviderFailure({ message: "It broke.", class: expected.failed }),
        occurredAt: now,
      });
      const { child, stopped } = yield* readChildAtFailure(
        { thread, runs: [person, start], messages: [], subagents: [], providerThreads: [] },
        () => Effect.succeed({ thread, messages: [message], turnItems: [failure] }),
      );
      assert.equal(stopped?.messageCount, expected.unread);
      assert.lengthOf(child.runs, expected.unread === undefined ? 2 : 1);
    }),
  );
});

describe("a wake behind a prompt that a limit holds", () => {
  const setup = Effect.fnUntraced(function* (
    { cwd, turns }: Effect.Success<ReturnType<typeof makeDelegationLayer>>,
    prompt: { readonly freshContext?: true } = {},
  ) {
    const { orchestrator, startParent } = yield* delegationSteps(cwd);
    const seen = (predicate: (event: OrchestrationV2DomainEvent) => boolean, times = 1) =>
      orchestrator
        .streamDomainEventsFrom(0)
        .pipe(Stream.filter(predicate), Stream.take(times), Stream.runDrain);
    const runSeen = (id: string, matches: (run: OrchestrationV2Run) => boolean, times?: number) =>
      seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === `message:${id}` &&
          matches(event.payload),
        times,
      );
    const started = Effect.fnUntraced(function* (
      matches: (turn: ProviderAdapter.ProviderAdapterTurnInput) => boolean,
    ) {
      const find = () => turns.find((entry) => matches(entry.turn));
      yield* seen(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId === find()?.turn.attemptId,
      );
      return find()!;
    });
    const messageStarted = (id: string) =>
      started((turn) => turn.message.messageId === `message:${id}`);
    const delegation = yield* startParent;
    const { parentThreadId } = delegation;
    yield* started((turn) => turn.threadId === parentThreadId);
    const delegate = Effect.fnUntraced(function* (id: string) {
      yield* orchestrator.dispatch({
        ...delegation,
        commandId: CommandId.make(id),
        task: id,
        completionWake: "settled_only",
      });
      const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
      const threadId = subagents.find((task) => task.prompt === id)!.childThreadId!;
      return yield* started((turn) => turn.threadId === threadId);
    });
    const ended = ({ turn }: McpToolkitSupport.ScriptedStartedTurn, status: string) =>
      seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === status,
      );
    const child = yield* delegate("Review the change");
    const { threadId } = child.turn;
    // The parent's task stays open for the background work whose wakes follow.
    const awaited = (
      pendingBackgroundTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
    ) =>
      Queue.offer(child.events, {
        type: "provider_thread.updated",
        driver,
        providerThread: { ...child.turn.providerThread, pendingBackgroundTasks },
      });
    yield* awaited([{ taskId: "build", kind: "background_task", awaited: true }]);
    yield* endTurn(child, { status: "completed" });
    yield* ended(child, "completed");
    const sibling = yield* delegate("Hit the limit");
    const resetAt = DateTime.add(yield* DateTime.now, { hours: 1 });
    yield* endTurn(sibling, usageLimit(resetAt));
    yield* ended(sibling, "failed");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("prompt"),
      threadId,
      messageId: MessageId.make("message:prompt"),
      text: "prompt",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...prompt,
      createdBy: "agent",
      creationSource: "mcp",
    });
    const promptHeld = (times: number) =>
      runSeen(
        "prompt",
        (run) => run.status === "starting" && run.limitedUntil !== undefined,
        times,
      );
    yield* promptHeld(1);
    yield* TestClock.adjust("1 minute");
    const delegateHeld = Effect.fnUntraced(function* (id: string) {
      yield* orchestrator.dispatch({ ...delegation, commandId: CommandId.make(id), task: id });
      const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = subagents.find(({ prompt }) => prompt === id)!;
      const childThreadId = task.childThreadId!;
      const [held] = (yield* orchestrator.getThreadProjection(childThreadId)).runs;
      const run = Effect.map(orchestrator.getThreadProjection(childThreadId), ({ runs }) =>
        runs.find(({ id }) => id === held!.id)!,
      );
      const isHeld = (event: OrchestrationV2DomainEvent) =>
        event.type === "run.updated" &&
        event.payload.id === held!.id &&
        event.payload.limitedUntil !== undefined;
      return {
        threadId: childThreadId,
        run,
        held: (times: number) => seen(isHeld, times),
        task: Effect.map(orchestrator.getThreadProjection(parentThreadId), ({ subagents }) =>
          subagents.find(({ id }) => id === task.id)!,
        ),
        sent: () =>
          turns.flatMap(({ turn }) =>
            turn.threadId === childThreadId ? [turn.message.text.split("\n").at(-1)] : [],
          ),
      };
    });
    return {
      orchestrator,
      delegateHeld,
      started,
      resetAt,
      threadId,
      runSeen,
      seen,
      messageStarted,
      promptHeld,
      backgroundWorkEnded: awaited([]),
      wake: Effect.fnUntraced(function* (id: string) {
        yield* orchestrator.dispatch(wakeCommand(threadId, id));
      }),
      prompt: orchestrator
        .getThreadProjection(threadId)
        .pipe(
          Effect.map(({ runs }) => runs.find((run) => run.userMessageId === "message:prompt")!),
        ),
      taskStatus: orchestrator
        .getThreadProjection(parentThreadId)
        .pipe(
          Effect.map(
            ({ subagents }) => subagents.find((task) => task.childThreadId === threadId)!.status,
          ),
        ),
      sent: () =>
        turns.flatMap(({ turn }) =>
          turn.threadId === threadId ? [turn.message.text.split("\n").at(-1)] : [],
        ),
    };
  });

  it.effect.each(["completed", "failed", "limited"] as const)(
    "runs at once, and the prompt is sent once after it %s",
    (end) =>
      Effect.gen(function* () {
        const harness = yield* makeDelegationLayer({
          name: "wake-before-held-prompt",
          settings: { autoResumeLimitedThreads: false },
          runEffectWorker: true,
        });
        yield* Effect.gen(function* () {
          const steps = yield* setup(harness);
          yield* steps.wake("first");
          const first = yield* steps.messageStarted("first");
          assert.deepInclude(yield* steps.prompt, { status: "queued", yieldedToWake: true });
          assert.isUndefined((yield* steps.prompt).limitedUntil);
          // Queued behind the running one, it meets the prompt back in its hold.
          yield* steps.wake("second");
          yield* steps.backgroundWorkEnded;
          yield* endTurn(first, { status: "completed" });
          const second = yield* steps.messageStarted("second");
          yield* endTurn(
            second,
            end === "completed"
              ? { status: "completed" }
              : end === "limited"
                ? usageLimit(steps.resetAt)
                : {
                    status: "failed",
                    failureItemOrdinal: 1,
                    failure: {
                      class: "provider_error",
                      message: "The provider broke.",
                      code: null,
                      retryable: null,
                    },
                  },
          );
          yield* steps.runSeen("second", (run) => run.completedAt !== null);
          yield* steps.promptHeld(3);
          assert.equal(yield* steps.taskStatus, "running");
          assert.deepEqual(steps.sent(), ["Review the change", "first", "second"]);

          yield* TestClock.adjust("61 minutes");
          const prompt = yield* steps.messageStarted("prompt");
          assert.equal(prompt.turn.message.text.includes(WAKE_CUT_SHORT_NOTE), end === "limited");
          yield* endTurn(prompt, { status: "completed" });
          yield* steps.seen(
            (event) =>
              event.type === "subagent.updated" &&
              event.payload.childThreadId === steps.threadId &&
              event.payload.status === "completed",
          );
          yield* TestClock.adjust("1 minute");
          assert.deepEqual(steps.sent(), ["Review the change", "first", "second", "prompt"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("a message the user moves above the prompt goes first after it", () =>
    Effect.gen(function* () {
      const harness = yield* makeDelegationLayer({
        name: "wake-before-held-prompt-moved",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
      });
      yield* Effect.gen(function* () {
        const steps = yield* setup(harness);
        yield* steps.wake("wake");
        const wake = yield* steps.messageStarted("wake");
        yield* steps.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("user"),
          threadId: steps.threadId,
          messageId: MessageId.make("message:user"),
          text: "user",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const { runs } = yield* steps.orchestrator.getThreadProjection(steps.threadId);
        yield* steps.orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("reorder"),
          threadId: steps.threadId,
          runId: runs.find((run) => run.userMessageId === "message:user")!.id,
          beforeRunId: (yield* steps.prompt).id,
        });
        yield* endTurn(wake, { status: "completed" });
        const user = yield* steps.messageStarted("user");
        yield* endTurn(user, { status: "completed" });
        yield* steps.promptHeld(2);
        yield* TestClock.adjust("61 minutes");
        yield* steps.messageStarted("prompt");
        assert.deepEqual(steps.sent(), ["Review the change", "wake", "user", "prompt"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a restart during it sends the prompt next", () =>
    Effect.gen(function* () {
      const harness = yield* makeDelegationLayer({
        name: "wake-before-held-prompt-restart",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
      });
      yield* Effect.gen(function* () {
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const steps = yield* setup(harness);
        yield* steps.wake("wake");
        yield* steps.messageStarted("wake");
        yield* recovery.reconcile("startup");
        yield* steps.orchestrator.recoverDelegatedTasks;
        yield* steps.promptHeld(2);
        assert.equal(yield* steps.taskStatus, "running");
        yield* TestClock.adjust("61 minutes");
        const prompt = yield* steps.messageStarted("prompt");
        assert.include(prompt.turn.message.text, WAKE_CUT_SHORT_NOTE);
        assert.deepEqual(steps.sent(), ["Review the change", "wake", "prompt"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a stop during it holds the prompt", () =>
    Effect.gen(function* () {
      const harness: Effect.Success<ReturnType<typeof makeDelegationLayer>> =
        yield* makeDelegationLayer({
          name: "wake-before-held-prompt-stop",
          settings: { autoResumeLimitedThreads: false },
          runEffectWorker: true,
          onInterrupt: () =>
            Effect.suspend(() => endTurn(harness.turns.at(-1)!, { status: "interrupted" })),
        });
      yield* Effect.gen(function* () {
        const steps = yield* setup(harness);
        yield* steps.wake("wake");
        const wake = yield* steps.messageStarted("wake");
        yield* steps.orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId: steps.threadId,
          runId: wake.turn.runId,
          holdQueue: true,
        });
        yield* steps.runSeen("wake", (run) => run.status === "interrupted");
        yield* TestClock.adjust("2 hours");
        assert.deepInclude(yield* steps.prompt, { status: "queued", queueHeld: true });
        assert.deepEqual(steps.sent(), ["Review the change", "wake"]);
        yield* steps.orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("resume"),
          threadId: steps.threadId,
        });
        const prompt = yield* steps.messageStarted("prompt");
        assert.notInclude(prompt.turn.message.text, WAKE_CUT_SHORT_NOTE);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect.each(["queued", "steered", "queued for another model"] as const)(
    "a person's message to a child whose first start is held runs at once, %s",
    (sent) =>
      Effect.gen(function* () {
        const harness = yield* makeDelegationLayer({
          name: "person-before-held-start",
          settings: { autoResumeLimitedThreads: false },
          runEffectWorker: true,
        });
        yield* Effect.gen(function* () {
          const steps = yield* setup(harness);
          const child = yield* steps.delegateHeld("First work");
          yield* child.held(1);
          const { id: targetRunId } = yield* child.run;
          yield* steps.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("person"),
            threadId: child.threadId,
            messageId: MessageId.make("message:person"),
            text: "person",
            attachments: [],
            dispatchMode:
              sent === "steered"
                ? { type: "steer_active", targetRunId }
                : { type: "queue_after_active" },
            ...(sent === "queued for another model" && {
              modelSelection: { ...modelSelection, model: "another-model" },
            }),
            createdBy: "user",
            creationSource: "web",
          });
          const person = yield* steps.messageStarted("person");
          assert.deepInclude(yield* child.run, { status: "queued", yieldedToWake: true });
          assert.equal((yield* child.task).status, "running");
          yield* endTurn(person, { status: "completed" });
          yield* child.held(2);
          assert.equal((yield* child.task).status, "running");
          assert.deepEqual(child.sent(), ["person"]);

          yield* TestClock.adjust("61 minutes");
          const first = yield* steps.started(
            (turn) => turn.threadId === child.threadId && turn.runId === targetRunId,
          );
          assert.equal(first.turn.modelSelection.model, modelSelection.model);
          yield* endTurn(first, { status: "completed" });
          yield* steps.seen(
            (event) =>
              event.type === "subagent.updated" &&
              event.payload.childThreadId === child.threadId &&
              event.payload.status === "completed",
          );
          assert.deepEqual(child.sent(), ["person", "First work"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("a held start stopped after a person's message is what its parent hears of", () =>
    Effect.gen(function* () {
      const harness = yield* makeDelegationLayer({
        name: "held-start-stopped",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
      });
      yield* Effect.gen(function* () {
        const steps = yield* setup(harness);
        const child = yield* steps.delegateHeld("First work");
        yield* child.held(1);
        yield* TestClock.adjust("1 minute");
        yield* steps.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("person"),
          threadId: child.threadId,
          messageId: MessageId.make("message:person"),
          text: "person",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* endTurn(yield* steps.messageStarted("person"), { status: "completed" });
        yield* child.held(2);
        const { id: runId } = yield* child.run;
        yield* TestClock.adjust("1 minute");
        yield* steps.orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId: child.threadId,
          runId,
        });
        yield* steps.seen(
          (event) =>
            event.type === "subagent.updated" &&
            event.payload.childThreadId === child.threadId &&
            event.payload.completedAt !== null,
        );
        assert.equal((yield* child.task).status, "interrupted");
        assert.deepEqual(child.sent(), ["person"]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "a person's message goes before a held fresh start, which still gets a conversation of its own",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeDelegationLayer({
          name: "person-before-held-fresh-start",
          settings: { autoResumeLimitedThreads: false },
          runEffectWorker: true,
        });
        yield* Effect.gen(function* () {
          const steps = yield* setup(harness, { freshContext: true });
          yield* steps.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("person"),
            threadId: steps.threadId,
            messageId: MessageId.make("message:person"),
            text: "person",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const person = yield* steps.messageStarted("person");
          yield* endTurn(person, { status: "completed" });
          yield* steps.promptHeld(2);
          yield* TestClock.adjust("61 minutes");
          const prompt = yield* steps.messageStarted("prompt");
          assert.notEqual(prompt.turn.providerThread.id, person.turn.providerThread.id);
          assert.deepEqual(steps.sent(), ["Review the change", "person", "prompt"]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("an agent's message to a child whose start is held waits behind it", () =>
    Effect.gen(function* () {
      const harness = yield* makeDelegationLayer({
        name: "agent-behind-held-start",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
      });
      yield* Effect.gen(function* () {
        const steps = yield* setup(harness);
        const child = yield* steps.delegateHeld("First work");
        yield* child.held(1);
        yield* steps.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("agent"),
          threadId: child.threadId,
          messageId: MessageId.make("message:agent"),
          text: "agent",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* TestClock.adjust("30 minutes");
        assert.propertyVal(yield* child.run, "status", "starting");
        assert.isEmpty(child.sent());
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});

const toolSteps = Effect.fnUntraced(function* ({
  cwd,
  turns,
}: Effect.Success<ReturnType<typeof makeDelegationLayer>>) {
  const { orchestrator, turnRunning, startParent } = yield* delegationSteps(cwd);
  const parentRunning = yield* turnRunning();
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  const { parentThreadId } = yield* startParent;
  yield* Fiber.join(parentRunning);
  const scope: McpInvocationScope = {
    environmentId: EnvironmentId.make("environment:never-taken"),
    requestNamespace: "provider-session:never-taken",
    thread: {
      threadId: parentThreadId,
      providerSessionId: "provider-session:never-taken",
      providerInstanceId: instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  };
  const children = Effect.map(
    orchestrator.getThreadProjection(parentThreadId),
    ({ subagents }) => subagents,
  );
  const delegate = (task: string) => service.delegateTask(scope, { task });
  const failed = (task: string) =>
    Effect.gen(function* () {
      const { childThreadId } = (yield* children).find(({ prompt }) => prompt === task)!;
      yield* orchestrator.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "failed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      return yield* orchestrator.getThreadProjection(childThreadId!);
    });
  const seen = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    orchestrator
      .streamDomainEventsFrom(0)
      .pipe(Stream.filter(predicate), Stream.take(1), Stream.runDrain);
  const started = Effect.fnUntraced(function* (text: string) {
    const find = () => turns.find(({ turn }) => turn.message.text.includes(text));
    yield* seen(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.payload.status === "running" &&
        event.payload.runAttemptId === find()?.turn.attemptId,
    );
    return find()!;
  });
  return { orchestrator, parentThreadId, children, delegate, failed, seen, started };
});

describe("what a run tells the launch gate", () => {
  it.effect("only a person's turn that the model answered with tokens ends its outage", () =>
    Effect.gen(function* () {
      const loginOut = "auth_unavailable: no auth available (providers=claude, model=claude-test)";
      const harness = yield* makeDelegationLayer({
        name: "answered-turn",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
        endpointRefusesWith: () => loginOut,
      });
      yield* Effect.gen(function* () {
        const steps = yield* toolSteps(harness);
        yield* steps.delegate("First");
        const first = yield* steps.started("First");
        yield* endTurn(first, {
          status: "failed",
          failureItemOrdinal: 1,
          failure: makeProviderFailure({ message: loginOut, class: "provider_error" }),
        });
        yield* steps.failed("First");
        assert.include((yield* Effect.flip(steps.delegate("Second"))).message, "can't run");

        const personsTurn = Effect.fnUntraced(function* (id: string, outputTokens: number) {
          yield* TestClock.adjust("1 second");
          yield* steps.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId: first.turn.threadId,
            messageId: MessageId.make(`message:${id}`),
            text: id,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const { turn, events } = yield* steps.started(id);
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          yield* endTurn(
            { turn, events },
            { status: "completed" },
            { tokenUsage: { usedTokens: 10, outputTokens, updatedAt } },
          );
          yield* steps.seen(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === turn.runId &&
              event.payload.status === "completed",
          );
        });
        yield* personsTurn("without an answer", 0);
        assert.include((yield* Effect.flip(steps.delegate("Third"))).message, "can't run");
        yield* personsTurn("with an answer", 3);
        yield* steps.delegate("Fourth");
        yield* steps.started("Fourth");
        const prompts = (yield* steps.children).map(({ prompt }) => prompt);
        assert.includeMembers(prompts, ["First", "Fourth"]);
        assert.notIncludeMembers(prompts, ["Second", "Third"]);
        assert.deepEqual(harness.looks, [modelSelection.model]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("an endpoint that refuses a provider's own sub-agent keeps its model in use", () =>
    Effect.gen(function* () {
      const refusal = "unexpected status 429 Too Many Requests: You've hit your usage limit.";
      const harness = yield* makeDelegationLayer({
        name: "refused-subagent",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
        endpointRefusesWith: () => refusal,
      });
      yield* Effect.gen(function* () {
        const steps = yield* toolSteps(harness);
        const { turn, events } = yield* steps.started("Delegate a review");
        const refused = Effect.fnUntraced(function* (
          id: string,
          providerThreadId: ProviderThreadId,
        ) {
          const item = (suffix: string, occurredAt: DateTime.Utc) =>
            ({
              type: "turn_item.updated",
              driver,
              turnItem: makeProviderFailureTurnItem({
                id: TurnItemId.make(`${id}:${suffix}`),
                driver,
                threadId: steps.parentThreadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId,
                providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                itemOrdinal: 1,
                failure: makeProviderFailure({ message: refusal, class: "usage_limit" }),
                occurredAt,
              }),
            }) satisfies ProviderAdapter.ProviderAdapterEvent;
          const now = yield* DateTime.now;
          yield* Queue.offerAll(events, [item("first", now), item("second", now)]);
          yield* steps.seen(
            (event) => event.type === "turn-item.updated" && event.payload.id === `${id}:second`,
          );
        });
        yield* refused("subagent", ProviderThreadId.make("provider-thread:native-subagent"));
        yield* steps.delegate("Beside the sub-agent");
        yield* steps.started("Beside the sub-agent");
        assert.isEmpty(harness.looks);

        yield* refused("root", turn.providerThread.id);
        const { message } = yield* Effect.flip(steps.delegate("After the turn's own refusal"));
        assert.include(message, "You've hit your usage limit");
        assert.deepEqual(harness.looks, [modelSelection.model]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "no stored failure and no saved outage holds the key that a gateway's 401 repeats",
    () =>
      Effect.gen(function* () {
        const loginOut =
          "auth_unavailable: no auth available (providers=claude, model=claude-test)";
        let refusal = "unexpected status 429 Too Many Requests: You've hit your usage limit.";
        const gateway = makeFakeBudgetGateway();
        gateway.fault = { _tag: "Answers", status: 401, body: `{"error":"${FAKE_READER_KEY}"}` };
        const services = yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-key-in-files-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );
        let registry: ProviderRegistry.ProviderRegistry["Service"] | undefined;
        const harness = yield* makeDelegationLayer({
          name: "key-in-files",
          settings: { autoResumeLimitedThreads: false },
          runEffectWorker: true,
          endpointRefusesWith: () => refusal,
          gateway: {
            access: { url: `${FAKE_GATEWAY_URL}/v1`, key: Redacted.make(FAKE_READER_KEY) },
            layerKeyBudget: GatewayKeyBudget.layer.pipe(
              Layer.provide(GatewayBudgetClient.layer),
              Layer.provide(gateway.layer),
            ),
            makeRegistry: Effect.fnUntraced(function* (endpoint) {
              const layerInstances = Layer.effect(
                ProviderInstanceRegistry.ProviderInstanceRegistry,
                Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
                  ...empty,
                  getInstance: () => Effect.succeed(endpoint),
                  listInstances: Effect.succeed([endpoint]),
                })),
              ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
              const layerMutator = Layer.effect(
                ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                Effect.map(
                  ProviderInstanceRegistry.makeProviderInstanceRegistry<never>({
                    drivers: [],
                    configMap: {},
                  }),
                  ({ mutator }) => mutator,
                ),
              ).pipe(
                Layer.provide(
                  SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
                ),
              );
              const built = yield* Layer.build(
                ProviderRegistry.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      layerInstances,
                      layerMutator,
                      ServerSettings.layerTest(),
                      ProviderLatestVersions.layer,
                      ModelManifest.layerTest,
                    ),
                  ),
                  Layer.provide(makeFakeBudgetGateway().layer),
                  Layer.provide(Layer.succeedContext(services)),
                  Layer.orDie,
                ),
              );
              registry = Context.get(built, ProviderRegistry.ProviderRegistry);
              return registry;
            }),
          },
        });
        const joinSoon = <A, E>(fiber: Fiber.Fiber<A, E>, step: Duration.Input) =>
          Effect.gen(function* () {
            while (!fiber.pollUnsafe()) yield* TestClock.adjust(step);
            return yield* Fiber.join(fiber);
          });
        const savedOnce = (kind: ProviderOutage["kind"]) =>
          Effect.gen(function* () {
            yield* registry!.streamChanges.pipe(
              Stream.filter((providers) =>
                providers.some(({ outages }) => outages?.some((outage) => outage.kind === kind)),
              ),
              Stream.runHead,
            );
            const { providerStatusCacheDir: cacheDir } = yield* ServerConfig.ServerConfig;
            const fs = yield* FileSystem.FileSystem;
            return yield* fs.readFileString(
              yield* resolveProviderStatusCachePath({ cacheDir, instanceId }),
            );
          }).pipe(Effect.provide(services), Effect.forkScoped({ startImmediately: true }));
        yield* Effect.gen(function* () {
          const steps = yield* toolSteps(harness);
          yield* steps.delegate("First");
          const first = yield* steps.started("First");
          const limitSaved = yield* savedOnce("usage_limit");
          const resetAt = DateTime.add(yield* DateTime.now, { minutes: 10 });
          yield* endTurn(first, usageLimit(resetAt));
          const refused = yield* steps.failed("First");
          const limitFile = yield* joinSoon(limitSaved, 1);
          assert.include(limitFile, '"usage_limit"');
          assert.deepEqual(
            gateway.requests.map(({ path, key }) => [path, key]),
            [
              ["/v1/budgets", FAKE_READER_KEY],
              ["/v1/budgets", FAKE_READER_KEY],
            ],
          );

          const { childThreadId } = yield* steps.delegate("Second");
          yield* steps.seen(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === childThreadId &&
              event.payload.limitedUntil !== undefined,
          );
          refusal = loginOut;
          const loginSaved = yield* savedOnce("no_usable_login");
          const ended = yield* Effect.forkScoped(steps.failed("Second"));
          const waited = yield* joinSoon(ended, "5 seconds");
          const loginFile = yield* joinSoon(loginSaved, 1);
          assert.include(loginFile, '"no_usable_login"');

          const storedFailure = ({ turnItems }: typeof waited) =>
            turnItems
              .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
              .at(-1);
          assert.include(storedFailure(refused), "usage limit");
          assert.include(storedFailure(waited), "still waiting when its model went out");
          const stored = [refused, waited].map((child) => JSON.stringify(child));
          for (const text of [...stored, limitFile, loginFile])
            assert.notInclude(text, FAKE_READER_KEY.slice(0, 12));
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});

const decodeCancelInput = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestratorMcpTaskCancelInput),
);

describe("a delegated task that the gateway's budget paused", () => {
  const paused = Effect.fnUntraced(function* (
    name: string,
    by: "the gateway" | "a pause" = "the gateway",
  ) {
    const sweeps = new Map<string, Effect.Effect<void>>();
    const harness: Effect.Success<ReturnType<typeof makeDelegationLayer>> =
      yield* makeDelegationLayer({
        name,
        settings: { autoResumeLimitedThreads: false },
        onInterrupt: () =>
          Effect.suspend(() => endTurn(harness.turns.at(-1)!, { status: "interrupted" })),
      });
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(source: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(source, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
      ),
      Layer.provideMerge(harness.layer),
    );
    const run = Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const steps = yield* delegationSteps(harness.cwd);
      const { orchestrator, watch, turnRunning, startParent } = steps;
      const parentRunning = yield* turnRunning();
      const delegation = yield* startParent;
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      const childRunning = yield* turnRunning();
      yield* orchestrator.dispatch(delegation);
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const parentThreadId = delegation.parentThreadId;
      const taskNow = Effect.map(
        orchestrator.getThreadProjection(parentThreadId),
        ({ subagents }) => subagents[0]!,
      );
      const { id: taskId, childThreadId } = yield* taskNow;
      const child = harness.turns.find(({ turn }) => turn.threadId === childThreadId)!;
      const isArmed = yield* watch(
        (event) =>
          event.type === "thread.metadata-updated" &&
          event.threadId === childThreadId &&
          event.payload.limitRecovery?.autoResume === true,
      );
      if (by === "the gateway") {
        const limit = usageLimit(DateTime.add(yield* DateTime.now, { minutes: 60 }));
        yield* endTurn(child, { ...limit, failure: { ...limit.failure, outage: "key_budget" } });
        yield* Fiber.join(isArmed);
      } else {
        const isCut = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.threadId === childThreadId &&
            event.payload.status === "interrupted",
        );
        yield* orchestrator.dispatch({
          type: "thread.pause.add",
          commandId: CommandId.make(`pause:${name}`),
          threadId: childThreadId!,
          cause: { type: "budget", id: "budget:1", at: DateTime.formatIso(yield* DateTime.now) },
        });
        yield* worker.drain();
        yield* Fiber.join(isCut);
      }
      yield* worker.drain();
      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make(`environment:${name}`),
        requestNamespace: `provider-session:${name}`,
        thread: {
          threadId: parentThreadId,
          providerSessionId: `provider-session:${name}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const childTurns = () =>
        harness.turns.filter(({ turn }) => turn.threadId === childThreadId).length;
      return {
        ...steps,
        childThreadId: childThreadId!,
        childTurns,
        parentThreadId,
        scope,
        service,
        taskId,
        taskNow,
        goOn: Effect.suspend(() => sweeps.get("usage-limit-recovery")!).pipe(
          Effect.andThen(worker.drain()),
        ),
        takeBack: service.cancelTask(scope, { taskId, onlyIfPaused: true }),
      };
    });
    return { harness, layer, run };
  });

  it.effect("is taken back by a parent that follows the notice to the letter", () =>
    Effect.gen(function* () {
      const { layer, run } = yield* paused("budget-notice-call");
      yield* Effect.gen(function* () {
        const steps = yield* run;
        const { childThreadId, childTurns, scope, service } = steps;
        const status = yield* service.taskStatus(scope, steps.taskId);
        assert.equal(status.status, "paused");
        assert.isNull(status.summary);
        assert.include(status.next, "1970-01-01 01:00 UTC");
        const listed = yield* service.listThreads(scope, { includeSubagents: true });
        assert.equal(
          listed.threads.find(({ threadId }) => threadId === childThreadId)?.budgetStop,
          "paused",
        );
        const notice = budgetPauseText(
          [{ task: yield* steps.taskNow, until: "1970-01-01T01:00:00.000Z" }],
          "first",
        );
        const [, call] = /call task_cancel (\{[^}]+\})/u.exec(notice) ?? [];
        const input = decodeCancelInput(call);
        assert.deepEqual(yield* service.cancelTask(scope, input), {
          taskId: steps.taskId,
          status: "cancelled",
        });
        yield* TestClock.adjust("2 hours");
        yield* steps.goOn;
        assert.equal(childTurns(), 1);
        const task = yield* steps.taskNow;
        assert.equal(task.completionDelivery?.state, "disposed");
        assert.deepEqual(yield* service.cancelTask(scope, input), {
          taskId: steps.taskId,
          status: "failed",
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("reads as paused, and is taken back, when a pause holds its thread", () =>
    Effect.gen(function* () {
      const { layer, run } = yield* paused("budget-pause-call", "a pause");
      yield* Effect.gen(function* () {
        const { scope, service, ...steps } = yield* run;
        const status = yield* service.taskStatus(scope, steps.taskId);
        assert.equal(status.status, "paused");
        assert.isNull(status.summary);
        assert.include(status.next, "a budget is used up");
        const [, call] = /call task_cancel (\{[^}]+\})/u.exec(status.next ?? "") ?? [];
        assert.deepEqual(yield* service.cancelTask(scope, decodeCancelInput(call)), {
          taskId: steps.taskId,
          status: "cancelled",
        });
        yield* steps.orchestrator.dispatch({
          type: "thread.pause.drop",
          commandId: CommandId.make("drop:budget-pause-call"),
          threadId: steps.childThreadId,
          causeId: "budget:1",
        });
        yield* TestClock.adjust("2 hours");
        yield* steps.goOn;
        assert.equal(steps.childTurns(), 1);
        assert.equal((yield* steps.taskNow).completionDelivery?.state, "disposed");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("is taken back while its follow-up waits, unstarted, for the pause to end", () =>
    Effect.gen(function* () {
      const { layer, run } = yield* paused("budget-pause-follow-up", "a pause");
      yield* Effect.gen(function* () {
        const { childThreadId, orchestrator, parentThreadId, scope, service, watch } = yield* run;
        const isToldAsStopped = yield* watch(
          (event) => event.type === "subagent.updated" && event.payload.result !== null,
        );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop:budget-pause-follow-up"),
          threadId: childThreadId,
        });
        yield* Fiber.join(isToldAsStopped);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:budget-pause-follow-up"),
          messageId: MessageId.make("message:budget-pause-follow-up"),
          threadId: childThreadId,
          senderThreadId: parentThreadId,
          text: "One more piece",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
        const { id: taskId } = subagents.at(-1)!;
        assert.equal(subagents.length, 2);
        assert.equal((yield* service.taskStatus(scope, taskId)).status, "paused");
        assert.deepEqual(yield* service.cancelTask(scope, { taskId, onlyIfPaused: true }), {
          taskId,
          status: "cancelled",
        });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("is left alone when it has started again before its parent asks", () =>
    Effect.gen(function* () {
      const { layer, run } = yield* paused("budget-started-first");
      yield* Effect.gen(function* () {
        const steps = yield* run;
        const goesOn = yield* steps.turnRunning();
        yield* TestClock.adjust("61 minutes");
        yield* steps.goOn;
        yield* Fiber.join(goesOn);
        assert.deepEqual(yield* steps.takeBack, {
          taskId: steps.taskId,
          status: "already_running",
        });
        assert.equal(steps.childTurns(), 2);
        const { runs } = yield* steps.orchestrator.getThreadProjection(steps.childThreadId);
        assert.isTrue(runs[1]?.resumesBudget);
        assert.deepEqual(
          runs.map(({ status }) => status),
          ["failed", "running"],
        );
        assert.equal((yield* steps.taskNow).status, "running");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["just before its start", "at the same moment as its start"] as const)(
    "runs its piece once when the cancel comes %s",
    (when) =>
      Effect.gen(function* () {
        const { layer, run } = yield* paused("budget-cancel-and-start");
        yield* Effect.gen(function* () {
          const steps = yield* run;
          yield* TestClock.adjust("61 minutes");
          const [{ status }] = yield* Effect.all([steps.takeBack, steps.goOn], {
            concurrency: when === "just before its start" ? 1 : "unbounded",
          });
          if (when === "just before its start") assert.equal(status, "cancelled");
          const { runs } = yield* steps.orchestrator.getThreadProjection(steps.childThreadId);
          assert.deepEqual(
            [runs.length, steps.childTurns()],
            status === "cancelled" ? [1, 1] : [2, 2],
          );
          if (status !== "cancelled") {
            assert.equal(status, "already_running");
            assert.notInclude(["interrupted", "cancelled"], runs[1]?.status);
          }
        }).pipe(Effect.provide(layer));
      }),
  );
});

describe("a delegated start that the provider never takes", () => {
  const startAndFail = Effect.fnUntraced(function* (
    { delegate, failed }: Effect.Success<ReturnType<typeof toolSteps>>,
    task: string,
  ) {
    yield* delegate(task);
    const ended = yield* Effect.forkScoped(failed(task));
    while (!ended.pollUnsafe()) yield* TestClock.adjust("5 seconds");
    return (yield* Fiber.join(ended)).turnItems.at(-1);
  });

  it.effect("two turns that never start in open sessions refuse the third start", () =>
    Effect.gen(function* () {
      let isStuck = false;
      const opened: Array<ThreadId> = [];
      const harness = yield* makeDelegationLayer({
        name: "never-starts",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
        onOpen: ({ threadId }) => Effect.sync(() => void opened.push(threadId)),
        onStart: ({ threadId, providerThread, runId }) =>
          isStuck
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId,
                  providerThreadId: providerThread.id,
                  runId,
                  cause: { _tag: "AcpTransportError", detail: "the agent closed the connection" },
                }),
              )
            : Effect.void,
      });
      yield* Effect.gen(function* () {
        const steps = yield* toolSteps(harness);
        isStuck = true;
        yield* startAndFail(steps, "First");
        yield* startAndFail(steps, "Second");
        const children = yield* steps.children;
        assert.sameMembers(opened, [
          steps.parentThreadId,
          ...children.map(({ childThreadId }) => childThreadId!),
        ]);
        const { message } = yield* Effect.flip(steps.delegate("Third"));
        assert.include(message, "Provider instance claudeAgent can't run");
        assert.include(message, "its sessions don't start");
        assert.include(message, "The provider could not start this turn.");
        assert.lengthOf(yield* steps.children, 2);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("two sessions that never open refuse the third start, until one opens again", () =>
    Effect.gen(function* () {
      let isStuck = false;
      const opened: Array<ThreadId> = [];
      const taken = { Fourth: yield* Deferred.make<void>(), Fifth: yield* Deferred.make<void>() };
      const harness = yield* makeDelegationLayer({
        name: "never-opens",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
        onOpen: ({ threadId, providerSessionId }) => {
          opened.push(threadId);
          return isStuck
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver,
                  providerSessionId,
                  cause: { _tag: "AcpTransportError", detail: "the agent closed the connection" },
                }),
              )
            : Effect.void;
        },
        onStart: ({ message }) =>
          Effect.forEach(
            Object.entries(taken).filter(([task]) => message.text.includes(task)),
            ([, started]) => Deferred.succeed(started, undefined),
            { discard: true },
          ),
      });
      yield* Effect.gen(function* () {
        const steps = yield* toolSteps(harness);
        const { children, delegate } = steps;
        isStuck = true;
        const stored = yield* startAndFail(steps, "First");
        assert.deepInclude(stored, { type: "error", title: "Provider session failed to open" });
        assert.include(
          stored?.type === "error" ? stored.failure.message : "",
          "the agent closed the connection",
        );
        yield* startAndFail(steps, "Second");
        const before = opened.length;
        const refused = yield* Effect.flip(delegate("Third"));
        assert.include(refused.message, "Provider instance claudeAgent can't run");
        assert.include(refused.message, "the agent closed the connection");
        assert.lengthOf(yield* children, 2);
        assert.lengthOf(opened, before);

        isStuck = false;
        yield* TestClock.adjust("2 minutes");
        yield* delegate("Fourth");
        yield* Deferred.await(taken.Fourth);
        yield* TestClock.adjust("1 second");
        yield* delegate("Fifth");
        yield* Deferred.await(taken.Fifth);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("a turn that is never taken fails after 5 minutes, and its parent hears why", () =>
    Effect.gen(function* () {
      const handedOver = yield* Deferred.make<void>();
      const harness = yield* makeDelegationLayer({
        name: "never-takes",
        settings: { autoResumeLimitedThreads: false },
        runEffectWorker: true,
        onStart: ({ message }) =>
          message.text.includes("Never taken")
            ? Effect.andThen(Deferred.succeed(handedOver, undefined), Effect.never)
            : Effect.void,
      });
      yield* Effect.gen(function* () {
        const { children, delegate, failed } = yield* toolSteps(harness);
        yield* delegate("Never taken");
        yield* Deferred.await(handedOver);
        const ended = yield* Effect.forkScoped(failed("Never taken"));
        yield* TestClock.adjust("4 minutes");
        yield* TestClock.adjust("59 seconds");
        assert.isUndefined(ended.pollUnsafe());
        yield* TestClock.adjust("1 second");
        const { turnItems, runs } = yield* Fiber.join(ended);
        assert.lengthOf(runs, 1);
        const reason =
          "The provider did not take the turn within the 5 minutes a start has, so T3 Code gave up on it. Send the message again; if it keeps failing, check the provider and the server logs.";
        const stored = turnItems.at(-1);
        assert.equal(stored?.type === "error" ? stored.failure.message : undefined, reason);
        const [task] = yield* children;
        assert.equal(task?.status, "failed");
        assert.include(task?.result ?? "", reason);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
