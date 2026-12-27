import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  BUDGET_PAUSE_INTERRUPT_REASON,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2LoadPausedContainer,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ResourceCleanupService from "./ResourceCleanupService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

class Unpaused extends Context.Service<
  Unpaused,
  Ref.Ref<ReadonlyArray<ReadonlyArray<OrchestrationV2LoadPausedContainer>>>
>()("t3/orchestration-v2/Orchestrator.load-pause.test/Unpaused") {}

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerUnpaused = Layer.effect(
  Unpaused,
  Ref.make<ReadonlyArray<ReadonlyArray<OrchestrationV2LoadPausedContainer>>>([]),
);
const layerCleanup = Layer.effect(
  ResourceCleanupService.ResourceCleanupService,
  Effect.gen(function* () {
    const base = yield* ResourceCleanupService.ResourceCleanupService;
    const unpaused = yield* Unpaused;
    return {
      ...base,
      unpauseLoadPausedContainers: (containers) =>
        Ref.update(unpaused, (calls) => [...calls, containers]),
    };
  }),
);
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "load-pause" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ).pipe(Layer.provide(layerCleanup)),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(layerUnpaused),
);

const containers = [{ id: "container:busy" }];
const reason = { rule: "loadPerCore", value: 4.2, threshold: 3, shareOfLoad: 0.8 };

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:load-pause"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const userSend = (
  threadId: ThreadId,
  text: string,
  type: "start_immediately" | "queue_after_active",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const agentSend = (
  threadId: ThreadId,
  text: string,
  type: "start_immediately" | "queue_after_active" = "queue_after_active",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`agent-send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

/** Marks the latest run running with a live provider turn, so an interrupt waits on the provider. */
const makeRunLive = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:session`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...projection.providerThreads.find((thread) => thread.id === run.providerThreadId)!,
        providerSessionId: ProviderSessionId.make(`session:${threadId}`),
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:turn`),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make(`turn:${threadId}`),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:running`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    return run.id;
  });

const settleRun = (threadId: ThreadId, runId: RunId, status: "interrupted" | "completed") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.id === runId,
    )!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:${runId}:${status}`),
      type: "run.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: { ...run, status, completedAt: now },
    });
  });

const PAUSED_AT = "1970-01-01T00:00:00.000Z";

const owedAfter = (runId: RunId) => ({ afterRunId: runId, cutRunId: runId, staysHeldRunIds: [] });

const pause = (threadId: ThreadId, runId: RunId, episodeId = "episode:1") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "thread.pause.add",
      commandId: CommandId.make(`pause:${threadId}:${episodeId}`),
      threadId,
      onlyWhileRunning: runId,
      cause: { type: "load", id: episodeId, at: PAUSED_AT, reason, containersPaused: containers },
    });
  });

const resume = (threadId: ThreadId, via: "thread.pause.drop" | "thread.metadata.update") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const commandId = CommandId.make(`resume:${threadId}`);
    yield* via === "thread.pause.drop"
      ? orchestrator.dispatch({ type: via, commandId, threadId, causeId: "episode:1" })
      : orchestrator.dispatch({ type: via, commandId, threadId, loadPause: { resume: true } });
    return commandId;
  });

/** Run labels in ordinal order, plus queue fields for queued runs. */
const runState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const textOf = (messageId: MessageId) =>
      projection.messages.find((message) => message.id === messageId)?.text ?? "?";
    return projection.runs.map((run) =>
      run.status === "queued"
        ? `${textOf(run.userMessageId)}:queued${run.queueHeld === true ? ":held" : ""}`
        : `${textOf(run.userMessageId)}:${run.status}`,
    );
  });

/** Queued messages in the order the queue starts them. */
const queueOrder = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return projection.runs
      .filter((run) => run.status === "queued")
      .toSorted(
        (left, right) =>
          (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
      )
      .map((run) => projection.messages.find((message) => message.id === run.userMessageId)?.text);
  });

const outbox = (commandId: CommandId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ effect_type: string; payload_json: string }>`
      SELECT effect_type, payload_json FROM orchestration_v2_effect_outbox
      WHERE command_id = ${commandId}
    `;
    return rows.map((row) => ({ type: row.effect_type, payload: JSON.parse(row.payload_json) }));
  });

/** Runs only the load pause cleanup: provider effects have no provider in this harness. */
const drainCleanup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_type != 'load-pause.cleanup'`;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  // The continuation can start a run, whose provider effects must stay queued.
  return yield* worker.drain(1);
});

const CONTINUE_TEXT = "Continue where you left off.";

it.effect.each([
  ["thread.pause.drop", "drain before settle"],
  ["thread.pause.drop", "settle before drain"],
  ["thread.metadata.update", "drain before settle"],
  ["thread.metadata.update", "settle before drain"],
] as const)(
  "a resume (%s) while the pause interrupt is in flight still owes the continuation, ahead of the held queue (%s)",
  ([via, order]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:load-pause-race:${via}:${order}`);
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const runId = yield* makeRunLive(threadId);
      yield* userSend(threadId, "user follow-up", "queue_after_active");
      yield* agentSend(threadId, "agent follow-up");

      yield* pause(threadId, runId);
      // The interrupt is requested but not settled: the run is still live.
      assert.deepEqual(yield* runState(threadId), [
        "active:running",
        "user follow-up:queued:held",
        "agent follow-up:queued:held",
      ]);

      const resumeId = yield* resume(threadId, via);
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.pause ?? null);
      // Held for the continuation, which goes first.
      assert.deepEqual(yield* runState(threadId), [
        "active:running",
        "user follow-up:queued:held",
        "agent follow-up:queued:held",
      ]);
      assert.deepEqual(yield* outbox(resumeId), [
        {
          type: "load-pause.cleanup",
          payload: {
            type: "load-pause.cleanup",
            containersPaused: containers,
            continuation: { runId, episodeId: "episode:1", owed: owedAfter(runId) },
          },
        },
      ]);

      if (order === "drain before settle") {
        assert.equal(yield* drainCleanup, 1);
        // The continuation is the durable record of what is owed: queued first, unheld.
        assert.deepEqual(yield* runState(threadId), [
          "active:running",
          "user follow-up:queued",
          "agent follow-up:queued",
          `${CONTINUE_TEXT}:queued`,
        ]);
        assert.deepEqual(yield* queueOrder(threadId), [
          CONTINUE_TEXT,
          "user follow-up",
          "agent follow-up",
        ]);
        yield* settleRun(threadId, runId, "interrupted");
        yield* orchestrator.resumeQueuedRuns;
      } else {
        yield* settleRun(threadId, runId, "interrupted");
        assert.equal(yield* drainCleanup, 1);
      }

      assert.deepEqual(yield* Ref.get(yield* Unpaused), [containers]);
      const final = yield* runState(threadId);
      assert.equal(final[0], "active:interrupted");
      assert.match(final[3]!, new RegExp(`^${CONTINUE_TEXT}:(preparing|starting|running)$`));
      assert.deepEqual(final.slice(1, 3), ["user follow-up:queued", "agent follow-up:queued"]);
      assert.deepEqual(yield* queueOrder(threadId), ["user follow-up", "agent follow-up"]);
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "a continuation is dropped when another run is active beside its source, and the queue is released",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:load-pause-two-active");
      yield* createThread(threadId);
      yield* userSend(threadId, "older", "start_immediately");
      yield* userSend(threadId, "source", "queue_after_active");
      const runId = yield* makeRunLive(threadId);
      // An older run still waiting on output: active, but not the latest executed run.
      const older = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:load-pause-two-active:older"),
        type: "run.updated",
        threadId,
        runId: older.id,
        occurredAt: now,
        payload: { ...older, status: "waiting", startedAt: now },
      });
      yield* userSend(threadId, "user follow-up", "queue_after_active");
      yield* pause(threadId, runId);
      const resumeId = yield* resume(threadId, "thread.pause.drop");
      assert.deepNestedInclude((yield* outbox(resumeId))[0], {
        "payload.continuation": { runId, episodeId: "episode:1", owed: owedAfter(runId) },
      });
      assert.deepEqual(yield* runState(threadId), [
        "older:waiting",
        "source:running",
        "user follow-up:queued:held",
      ]);

      assert.equal(yield* drainCleanup, 1);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.isFalse(projection.messages.some((message) => message.text === CONTINUE_TEXT));
      assert.deepEqual(yield* runState(threadId), [
        "older:waiting",
        "source:running",
        "user follow-up:queued",
      ]);
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "a load pause interrupts the live run but keeps buffered wakes, queued messages and the snooze",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:load-pause-set");
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const runId = yield* makeRunLive(threadId);
      yield* userSend(threadId, "user follow-up", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("notification:load-pause"),
        threadId,
        messageId: MessageId.make("notification:load-pause"),
        text: "Background activity updated",
        attachments: [],
        createdBy: "agent",
        creationSource: "provider",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        },
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);

      yield* pause(threadId, runId);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(yield* runState(threadId), [
        "active:running",
        "user follow-up:queued:held",
        "Background activity updated:queued:held",
      ]);
      assert.deepEqual(after.thread.pause, {
        cutRunId: runId,
        staysHeldRunIds: [],
        causes: [
          { type: "load", id: "episode:1", at: PAUSED_AT, reason, containersPaused: containers },
        ],
      });
      assert.equal(after.thread.snoozedUntil, before.thread.snoozedUntil);
      const request = after.turnItems.find(
        (item) => item.type === "run_interrupt_request" && item.runId === runId,
      );
      assert.equal(
        request?.type === "run_interrupt_request" ? request.message : undefined,
        "Paused: this machine is under load",
      );

      // One pause at a time: a second set keeps the first.
      yield* pause(threadId, runId, "episode:2");
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.pause?.causes.map(
          ({ id }) => id,
        ),
        ["episode:1"],
      );
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(pause(threadId, RunId.make("run:unknown"), "episode:3"))),
      );
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("while paused the queue waits for the user; a user send resumes it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:load-pause-hold");
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const runId = yield* makeRunLive(threadId);
    yield* pause(threadId, runId);
    yield* settleRun(threadId, runId, "interrupted");

    // Nothing is running, yet even an agent's start_immediately waits, held.
    yield* agentSend(threadId, "agent nudge", "start_immediately");
    assert.deepEqual(yield* runState(threadId), ["active:interrupted", "agent nudge:queued:held"]);
    const resumeQueue = yield* Effect.exit(
      orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("queue-resume:load-pause"),
        threadId,
      }),
    );
    assert.isTrue(Exit.isFailure(resumeQueue));
    assert.include(
      String(resumeQueue),
      "This thread is paused, and its queue goes on when the pause ends.",
    );
    // Even an unheld queued run waits while the thread is paused.
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* projections.apply({
      id: EventId.make("event:load-pause-hold:unheld"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: yield* DateTime.now,
      payload: { ...nudge, queueHeld: false },
    });
    yield* orchestrator.resumeQueuedRuns;
    assert.deepEqual(yield* runState(threadId), ["active:interrupted", "agent nudge:queued"]);

    yield* userSend(threadId, "back", "start_immediately");
    const resumed = yield* orchestrator.getThreadProjection(threadId);
    assert.isNull(resumed.thread.pause ?? null);
    const state = yield* runState(threadId);
    assert.equal(state[1], "agent nudge:queued");
    assert.match(state[2]!, /^back:(preparing|starting|running)$/);
    assert.deepInclude(
      (yield* outbox(CommandId.make(`send:${threadId}:back`))).find(
        ({ type }) => type === "load-pause.cleanup",
      ),
      { payload: { type: "load-pause.cleanup", containersPaused: containers } },
    );
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("clearing a pause whose run already ended releases the queue now, idempotently", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:load-pause-ended");
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const runId = yield* makeRunLive(threadId);
    yield* userSend(threadId, "user follow-up", "queue_after_active");
    yield* pause(threadId, runId);
    yield* settleRun(threadId, runId, "completed");

    const mismatch = CommandId.make("clear:load-pause-ended:other-episode");
    yield* orchestrator.dispatch({
      type: "thread.pause.drop",
      commandId: mismatch,
      threadId,
      causeId: "episode:other",
    });
    assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.pause ?? null);
    assert.deepEqual(yield* outbox(mismatch), []);

    const clearId = yield* resume(threadId, "thread.pause.drop");
    assert.deepEqual(yield* outbox(clearId), [
      {
        type: "load-pause.cleanup",
        payload: { type: "load-pause.cleanup", containersPaused: containers },
      },
    ]);
    const state = yield* runState(threadId);
    assert.equal(state[0], "active:completed");
    assert.match(state[1]!, /^user follow-up:(preparing|starting|running)$/);

    const again = CommandId.make("clear:load-pause-ended:again");
    yield* orchestrator.dispatch({
      type: "thread.pause.drop",
      commandId: again,
      threadId,
      causeId: "episode:1",
    });
    assert.deepEqual(yield* outbox(again), []);
    assert.deepEqual(yield* runState(threadId), state);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("a set while the run's sandbox is made is rejected; once it stands, it pauses", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:load-pause-making-sandbox");
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const become = (status: "preparing" | "starting") =>
      Effect.gen(function* () {
        yield* projections.apply({
          id: EventId.make(`event:${threadId}:${status}`),
          type: "run.updated",
          threadId,
          runId: run!.id,
          occurredAt: yield* DateTime.now,
          payload: { ...run!, status, place: "sandbox" },
        });
      });
    yield* become("preparing");
    assert.isTrue(Exit.isFailure(yield* Effect.exit(pause(threadId, run!.id))));
    assert.deepEqual(yield* runState(threadId), ["active:preparing"]);

    yield* become("starting");
    yield* pause(threadId, run!.id, "episode:2");
    const { thread } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(thread.pause?.cutRunId, run!.id);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect.each([
  { workspacePreparation: undefined, result: BUDGET_PAUSE_INTERRUPT_REASON },
  {
    workspacePreparation: { type: "worktree" as const, baseRef: "main" },
    result: "Run interrupted before provider start",
  },
])(
  "a turn a budget cuts before its provider starts says so, but keeps its row while its worktree is made (%#)",
  ({ workspacePreparation, result }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:budget-pause-before-start");
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const [run] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:preparing`),
        type: "run.updated",
        threadId,
        runId: run!.id,
        occurredAt: yield* DateTime.now,
        payload: { ...run!, ...(workspacePreparation && { workspacePreparation }) },
      });
      yield* orchestrator.dispatch({
        type: "thread.pause.add",
        commandId: CommandId.make("pause:budget-before-start"),
        threadId,
        cause: { type: "budget", id: "budget:1", at: PAUSED_AT },
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).turnItems.flatMap((item) =>
          item.type === "run_interrupt_request" || item.type === "run_interrupt_result"
            ? [[item.type, item.message]]
            : [],
        ),
        [
          ["run_interrupt_request", BUDGET_PAUSE_INTERRUPT_REASON],
          ["run_interrupt_result", result],
        ],
      );
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("a set for a run that already ended is rejected and leaves the thread unpaused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:load-pause-set-ended");
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const runId = yield* makeRunLive(threadId);
    yield* userSend(threadId, "user follow-up", "queue_after_active");
    yield* settleRun(threadId, runId, "completed");
    const before = yield* runState(threadId);

    assert.isTrue(Exit.isFailure(yield* Effect.exit(pause(threadId, runId))));
    assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.pause ?? null);
    assert.deepEqual(yield* runState(threadId), before);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "archiving a paused thread ends the pause and unpauses its containers, without a continuation",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:load-pause-archive");
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const runId = yield* makeRunLive(threadId);
      yield* pause(threadId, runId);
      yield* settleRun(threadId, runId, "interrupted");
      const archiveId = CommandId.make("archive:load-pause");
      yield* orchestrator.dispatch({ type: "thread.archive", commandId: archiveId, threadId });
      const archived = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(archived.thread.archivedAt);
      assert.isNull(archived.thread.pause ?? null);
      assert.deepInclude(
        (yield* outbox(archiveId)).find(({ type }) => type === "load-pause.cleanup"),
        { payload: { type: "load-pause.cleanup", containersPaused: containers } },
      );
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

const stopThread = (threadId: ThreadId, how: "Stop" | "an agent's interrupt") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const commandId = CommandId.make(`stop:${threadId}`);
    yield* how === "Stop"
      ? orchestrator.dispatch({
          type: "thread.stop",
          commandId,
          threadId,
          stopDelegatedTasks: false,
        })
      : threads.interruptThread({
          projectId: ProjectId.make("project:load-pause"),
          commandId,
          threadId,
        });
  });

it.effect.each([
  ["Stop", "the continuation is not sent yet"],
  ["Stop", "the continuation is queued"],
  ["an agent's interrupt", "the continuation is not sent yet"],
  ["an agent's interrupt", "the continuation is queued"],
] as const)("%s after a resume, while %s, starts nothing and holds the queue", ([how, when]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`thread:load-pause-stop:${how}:${when}`);
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const runId = yield* makeRunLive(threadId);
    yield* userSend(threadId, "user follow-up", "queue_after_active");
    yield* pause(threadId, runId);
    yield* resume(threadId, "thread.pause.drop");
    if (when === "the continuation is queued") {
      assert.equal(yield* drainCleanup, 1);
      yield* stopThread(threadId, how);
    } else {
      yield* stopThread(threadId, how);
      assert.equal(yield* drainCleanup, 1);
    }
    yield* settleRun(threadId, runId, "interrupted");
    yield* orchestrator.resumeQueuedRuns;
    assert.deepEqual(yield* queueOrder(threadId), ["user follow-up"]);
    assert.deepEqual(
      (yield* runState(threadId)).filter((run) => !run.startsWith(CONTINUE_TEXT)),
      ["active:interrupted", "user follow-up:queued:held"],
    );
    assert.isFalse(
      (yield* runState(threadId)).some((run) =>
        new RegExp(`^${CONTINUE_TEXT}:(queued|preparing|starting|running)`).test(run),
      ),
    );
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect.each([
  ["live", "the thread"],
  ["ended", "the thread"],
  ["ended", "its run"],
  ["ended", "its run, following a restart"],
  ["ended and resumed", "the thread"],
] as const)(
  "an agent's interrupt of a load-paused thread whose run is %s, naming %s, is a Stop",
  ([state, named]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(`thread:load-pause-interrupt:${state}:${named}`);
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const runId = yield* makeRunLive(threadId);
      yield* userSend(threadId, "user follow-up", "queue_after_active");
      yield* pause(threadId, runId);
      if (state !== "live") yield* settleRun(threadId, runId, "interrupted");
      if (state === "ended and resumed") yield* resume(threadId, "thread.pause.drop");

      const interrupted = yield* threads.interruptThread({
        projectId: ProjectId.make("project:load-pause"),
        commandId: CommandId.make(`interrupt:${threadId}`),
        threadId,
        reason: "Stopped by an agent",
        ...(named === "the thread" ? {} : { runId }),
        ...(named === "its run, following a restart" ? { followRestart: true } : {}),
      });
      assert.equal(interrupted.type, "interrupt_requested");
      if (state === "live") yield* settleRun(threadId, runId, "interrupted");

      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(stopped.thread.pause ?? null);
      assert.deepEqual(
        stopped.turnItems.flatMap((item) =>
          item.type === "run_interrupt_request" ? [item.message] : [],
        ),
        ["Stopped by an agent"],
      );
      if (state !== "ended and resumed") {
        assert.deepEqual(yield* outbox(yield* resume(threadId, "thread.pause.drop")), []);
      }
      assert.equal(yield* drainCleanup, 1);
      assert.deepEqual(yield* Ref.get(yield* Unpaused), [containers]);
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* runState(threadId), [
        "active:interrupted",
        "user follow-up:queued:held",
      ]);
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("stopping a thread's delegated tasks ends the pause of a child whose run it ended", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:load-pause-parent");
    yield* createThread(parentThreadId);
    yield* userSend(parentThreadId, "active", "start_immediately");
    const parentRunId = yield* makeRunLive(parentThreadId);
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:load-pause"),
      parentThreadId,
      parentRunId,
      parentNodeId: parent.runs.at(-1)!.rootNodeId!,
      task: "review the diff",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const childRunId = yield* makeRunLive(childThreadId);
    yield* pause(childThreadId, childRunId);
    yield* settleRun(childThreadId, childRunId, "interrupted");
    // The pause's interrupt ended the task with the run; only the pause is left to stop.
    yield* projections.apply({
      id: EventId.make("event:load-pause-parent:task"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: parentRunId,
      occurredAt: yield* DateTime.now,
      payload: { ...task, status: "interrupted", completedAt: yield* DateTime.now },
    });

    yield* threads.stopDelegatedTasks({
      threadId: parentThreadId,
      commandId: CommandId.make("stop-tasks:load-pause"),
    });
    assert.isNull((yield* orchestrator.getThreadProjection(childThreadId)).thread.pause ?? null);
    assert.deepEqual(yield* outbox(yield* resume(childThreadId, "thread.pause.drop")), []);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect.each([
  ["load", ["load"]],
  ["a budget", ["budget"]],
  ["both", ["load", "budget"]],
] as const)(
  "Force stop on a thread paused by %s ends the pause, so its run is not continued",
  ([name, causes]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make(`thread:load-pause-force-stop:${name}`);
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const runId = yield* makeRunLive(threadId);
      const attempt = (yield* orchestrator.getThreadProjection(threadId)).attempts.at(-1)!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:load-pause-force-stop:attempt"),
        type: "run-attempt.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: { ...attempt, status: "running", startedAt: now },
      });
      yield* userSend(threadId, "user follow-up", "queue_after_active");
      if (causes.some((cause) => cause === "load")) yield* pause(threadId, runId);
      if (causes.some((cause) => cause === "budget")) {
        yield* orchestrator.dispatch({
          type: "thread.pause.add",
          commandId: CommandId.make("pause:budget"),
          threadId,
          cause: { type: "budget", id: "budget:1", at: PAUSED_AT },
        });
      }

      yield* threads.forceStopThread({ threadId, runId });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.pause ?? null);
      const cleared = yield* resume(threadId, "thread.pause.drop");
      assert.deepEqual(yield* outbox(cleared), []);
      assert.deepEqual(yield* runState(threadId), [
        "active:interrupted",
        "user follow-up:queued:held",
      ]);
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect(
  "settling a paused thread ends the pause and unpauses its containers, and nothing starts later",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:load-pause-settle");
      const settle = (id: string) =>
        orchestrator.dispatch({ type: "thread.settle", commandId: CommandId.make(id), threadId });
      yield* createThread(threadId);
      yield* userSend(threadId, "active", "start_immediately");
      const runId = yield* makeRunLive(threadId);
      yield* agentSend(threadId, "agent follow-up");
      yield* pause(threadId, runId);

      // As without a pause, a thread whose run has not ended cannot be settled.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(settle("settle:load-pause:live"))));
      yield* settleRun(threadId, runId, "interrupted");

      yield* settle("settle:load-pause");
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(settled.thread.settledOverride, "settled");
      assert.isNull(settled.thread.pause ?? null);
      assert.deepEqual(
        (yield* outbox(CommandId.make("settle:load-pause"))).filter(
          ({ type }) => type === "load-pause.cleanup",
        ),
        [
          {
            type: "load-pause.cleanup",
            payload: { type: "load-pause.cleanup", containersPaused: containers },
          },
        ],
      );
      // As without a pause, settling cancels the queued agent message.
      const ended = ["active:interrupted", "agent follow-up:cancelled"];
      assert.deepEqual(yield* runState(threadId), ended);

      const clearId = yield* resume(threadId, "thread.pause.drop");
      assert.deepEqual(yield* outbox(clearId), []);
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("unsettle:load-pause"),
        threadId,
        reason: "user",
      });
      assert.equal(yield* drainCleanup, 1);
      yield* orchestrator.resumeQueuedRuns;
      assert.deepEqual(yield* Ref.get(yield* Unpaused), [containers]);
      assert.deepEqual(yield* runState(threadId), ended);
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

const waysIn = {
  "an agent's message": { createdBy: "agent", creationSource: "mcp" },
  "a linked machine's message": {
    createdBy: "agent",
    creationSource: "mcp",
    linkedSender: {
      environmentId: EnvironmentId.make("environment:linked"),
      threadId: ThreadId.make("thread:linked"),
      title: "Linked thread",
    },
  },
  "a schedule": {
    createdBy: "user",
    creationSource: "server",
    scheduledTaskId: ScheduledTaskId.make("scheduled-task:load-pause"),
  },
  "a provider's wake": {
    createdBy: "agent",
    creationSource: "provider",
    notification: {
      source: { kind: "background_task" },
      outcome: "completed",
      summary: "Build finished",
    },
  },
} as const;

it.effect.each(
  (["load", "budget"] as const).flatMap((type) =>
    (Object.keys(waysIn) as ReadonlyArray<keyof typeof waysIn>).map((way) => [way, type] as const),
  ),
)("%s waits, held, while the thread is paused by %s and follows the continuation", ([way, type]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`thread:pause-way:${type}:${way}`);
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const runId = yield* makeRunLive(threadId);
    if (type === "load") yield* pause(threadId, runId);
    else
      yield* orchestrator.dispatch({
        type: "thread.pause.add",
        commandId: CommandId.make(`pause:${threadId}`),
        threadId,
        cause: { type, id: "episode:1", at: PAUSED_AT },
      });
    yield* settleRun(threadId, runId, "interrupted");

    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`way:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:way`),
      text: "way in",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      ...waysIn[way],
    });
    yield* orchestrator.resumeQueuedRuns;
    assert.deepEqual(yield* runState(threadId), ["active:interrupted", "way in:queued:held"]);

    yield* resume(threadId, "thread.pause.drop");
    assert.equal(yield* drainCleanup, 1);
    const state = yield* runState(threadId);
    assert.equal(state[1], "way in:queued");
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map((run) => run.resumesBudget === true),
      [false, type === "budget", type === "budget"],
    );
    assert.match(state[2]!, /^Continue where you left off\.:(preparing|starting|running)$/);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);

it.effect("deleting a paused thread unpauses its containers and continues nothing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:load-pause-delete");
    yield* createThread(threadId);
    yield* userSend(threadId, "active", "start_immediately");
    const runId = yield* makeRunLive(threadId);
    yield* pause(threadId, runId);
    yield* settleRun(threadId, runId, "interrupted");
    const commandId = CommandId.make("delete:load-pause");
    yield* orchestrator.dispatch({ type: "thread.delete", commandId, threadId });
    assert.deepEqual(
      (yield* outbox(commandId)).filter(({ type }) => type === "load-pause.cleanup"),
      [
        {
          type: "load-pause.cleanup",
          payload: { type: "load-pause.cleanup", containersPaused: containers },
        },
      ],
    );
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(NodeCrypto.layer)))),
);
