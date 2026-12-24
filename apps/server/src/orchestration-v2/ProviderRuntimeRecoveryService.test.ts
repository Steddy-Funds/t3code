import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { nextMessageIds } from "../compute/SwitchMessage.ts";
import { WORKSPACE_PREPARATION_INPUT } from "./WorkspacePreparation.ts";

it.effect.each([
  "queued",
  "preparing",
  "preparing-sandbox",
  "starting",
  "starting-other-request",
  "starting-own-request",
  "starting-scheduled",
  "starting-steered",
  "running",
  "running-delegated",
  "running-delegated-capped",
  "running-delegated-snoozed",
  "running-delegated-stopped",
  "running-resume",
  "running-turn",
  "starting-agent",
  "starting-merged",
  "queued-own-next",
  "preparing-own-next",
  "preparing-sandbox-own-next",
  "preparing-sandbox-continues",
  "preparing-sandbox-continues-task-result",
  "starting-own-next",
] as const)("recovers $0 work after restart", (scenario) => {
  const status = scenario.startsWith("starting")
    ? "starting"
    : scenario.startsWith("running")
      ? "running"
      : scenario.startsWith("preparing")
        ? "preparing"
        : "queued";
  // What an agent that changed places left itself to go on with.
  const ownNext = scenario.endsWith("own-next");
  const inSandbox = scenario.startsWith("preparing-sandbox");
  // Waits for its next sandbox, up to an hour after the second one was lost.
  const continues = scenario.startsWith("preparing-sandbox-continues");
  // Written by a person, it can be tried again.
  const failed = scenario === "preparing-sandbox" || scenario === "preparing-sandbox-continues";
  const taskResult = scenario === "preparing-sandbox-continues-task-result";
  const ended = failed ? "failed" : "cancelled";
  const resent =
    scenario === "starting-scheduled" ||
    scenario === "running-delegated" ||
    taskResult ||
    (ownNext && status !== "queued");
  const terminalized =
    (status === "preparing" && !ownNext && !taskResult) ||
    scenario === "starting-own-request" ||
    scenario === "starting-steered" ||
    scenario === "running-delegated-capped" ||
    scenario === "running-delegated-snoozed" ||
    scenario === "running-delegated-stopped" ||
    scenario === "running-resume" ||
    scenario === "running-turn" ||
    scenario === "starting-agent";
  const fromAgent = scenario === "starting-agent" || scenario === "starting-merged";
  const startedAt =
    status === "running" || scenario === "starting-steered"
      ? DateTime.makeUnsafe("2026-11-01T19:34:40.403Z")
      : null;
  const threadId = ThreadId.make("thread_queued_restart");
  const userMessageId = ownNext
    ? nextMessageIds(threadId, "asked").messageId
    : MessageId.make("message_queued_restart");
  const runId = RunId.make("run_queued_restart");
  const attemptId = RunAttemptId.make("attempt_queued_restart");
  const steeredAttemptId = RunAttemptId.make("attempt_queued_restart_steered");
  const rootNodeId = NodeId.make("node_queued_restart");
  let committedInput: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | null =
    null;
  const written: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
  const partialUsage = {
    usageStatus: "partial",
    usageScope: "main_agent",
    hasSubagents: false,
    inputTokens: 1200,
    outputTokens: 30,
  } as const;
  const projection = {
    thread: {
      id: threadId,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      snoozedUntil:
        scenario === "running-delegated-snoozed"
          ? DateTime.makeUnsafe("2099-07-25T09:00:00.000Z")
          : null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      ...(scenario === "running-resume"
        ? {
            limitRecovery: {
              runId: RunId.make("run_queued_restart_limited"),
              resetAt: "2026-11-01T19:34:00.000Z",
              autoResume: true,
            },
          }
        : {}),
    },
    runtimeRequests: scenario.endsWith("request")
      ? [
          {
            id: RuntimeRequestId.make("pending-recovery-request"),
            nodeId:
              scenario === "starting-own-request" ? rootNodeId : NodeId.make("other-run-request"),
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        ]
      : [],
    providerSessions: [],
    providerThreads: inSandbox ? [{ id: "provider-thread", driver: "codex" }] : [],
    providerTurns:
      scenario === "starting-steered"
        ? [
            {
              id: ProviderTurnId.make("provider_turn_queued_restart_steered"),
              runAttemptId: steeredAttemptId,
              status: "interrupted",
            },
          ]
        : scenario === "running-turn"
          ? [
              {
                id: ProviderTurnId.make("provider_turn_queued_restart"),
                runAttemptId: attemptId,
                status: "running",
                turnTokenUsage: partialUsage,
              },
            ]
          : [],
    runs: [
      {
        id: runId,
        status,
        startedAt,
        rootNodeId,
        activeAttemptId: attemptId,
        userMessageId,
        queuePosition: 1,
        providerInstanceId: ProviderInstanceId.make("codex"),
        ...(inSandbox ? { place: "sandbox", providerThreadId: "provider-thread" } : {}),
        ...(continues ? { continuesSandbox: true } : {}),
        ...(scenario === "running-resume"
          ? { usageLimitContinuationOfRunId: RunId.make("run_queued_restart_limited") }
          : {}),
        ...(status === "preparing"
          ? {
              workspacePreparation: {
                type: "worktree",
                baseRef: "parent-local-commit",
                startFromOrigin: false,
              },
            }
          : {}),
      },
    ],
    attempts: [
      ...(scenario === "starting-steered"
        ? [{ id: steeredAttemptId, runId, rootNodeId, status: "interrupted" }]
        : []),
      {
        id: attemptId,
        runId,
        rootNodeId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    nodes: [
      ...(scenario === "starting-other-request"
        ? [
            {
              id: NodeId.make("other-run-request"),
              runId: RunId.make("earlier-run"),
              status: "waiting",
            },
          ]
        : []),
      {
        id: rootNodeId,
        runId,
        status: status === "running" ? "running" : "pending",
        startedAt: status === "running" ? startedAt : null,
      },
    ],
    subagents: [],
    messages:
      status === "starting" || status === "running" || ownNext || continues
        ? [
            {
              id: userMessageId,
              ...(ownNext ? { notification: { kind: "test" } } : {}),
              ...(taskResult ? { delegatedCompletion: { taskIds: [] } } : {}),
              ...(ownNext || taskResult || scenario.startsWith("running-delegated")
                ? { createdBy: "agent", creationSource: "mcp" }
                : scenario === "running-resume"
                  ? { createdBy: "agent", creationSource: "server" }
                  : { createdBy: fromAgent ? "agent" : "user" }),
              ...(scenario === "starting-scheduled" ? { scheduledTaskId: "scheduled-task" } : {}),
            },
          ]
        : [],
    turnItems: scenario.endsWith("request")
      ? [
          {
            type: "user_input_request",
            requestId: RuntimeRequestId.make("pending-recovery-request"),
            nodeId:
              scenario === "starting-own-request" ? rootNodeId : NodeId.make("other-run-request"),
          },
        ]
      : scenario === "running-delegated-stopped"
        ? [
            {
              id: TurnItemId.make("turn_item_queued_restart_stop"),
              type: "run_interrupt_request",
              runId,
              nodeId: rootNodeId,
              status: "completed",
            },
          ]
        : (ownNext || continues) && status === "preparing"
          ? [
              {
                id: "item:wait",
                type: "command_execution",
                input: WORKSPACE_PREPARATION_INPUT,
                runId,
                nodeId: rootNodeId,
                status: "running",
              },
            ]
          : // A run that opens with two messages carries a queued agent message merged into its turn.
            ["message_queued_restart", "message_merged_restart"]
              .slice(0, scenario === "starting-merged" ? 2 : scenario === "starting-agent" ? 1 : 0)
              .map((messageId) => ({
                id: `item:${messageId}`,
                type: "user_message",
                runId,
                messageId,
                inputIntent: "queued_turn",
                status: "completed",
              })),
  } as unknown as OrchestrationV2ThreadProjection;
  const layer = ProviderRuntimeRecovery.layer.pipe(
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getRecoveryThreadIds: () => Effect.succeed([threadId]),
          // Like the store, recovery state carries only provider turns that have not ended.
          getRuntimeRecoveryProjection: () =>
            Effect.succeed({
              ...projection,
              providerTurns: projection.providerTurns.filter((turn) => turn.status === "running"),
            }),
          getMessagesById: (requestedThreadId, messageIds) =>
            Effect.succeed(
              new Map(
                projection.messages
                  .filter(
                    (message) => requestedThreadId === threadId && messageIds.includes(message.id),
                  )
                  .map((message) => [message.id, message]),
              ),
            ),
          getThreadRecords: () => Effect.succeed(projection),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          commitCommand: (input) => {
            committedInput = input;
            return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
          },
          writeWithEffects: (input) => {
            written.push(...input.effects);
            return Effect.succeed([]);
          },
        }),
        IdAllocator.layer,
        Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({
          runRecoveryOnce: Effect.succeed(false),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          // Three earlier restarts each cut a resend the worker had claimed.
          listByCommandId: () =>
            Effect.succeed(
              scenario === "running-delegated-capped"
                ? ([1, 1, 1].map((attemptCount) => ({ attemptCount })) as never)
                : [],
            ),
          cancelUnsettled: () => Effect.succeed([]),
          reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
        }),
      ),
    ),
  );

  return Effect.gen(function* () {
    const summary =
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).reconcile("startup");
    assert.equal(summary.terminalizedRuns, terminalized ? 1 : 0);
    const command = committedInput;
    // Nothing was cut that would let it go later, so it stays as it was and isn't held.
    if (scenario === "queued-own-next") return assert.isNull(command);
    assert.isNotNull(command);
    if (command === null) return;
    const runEvent = command.events.find((event) => event.type === "run.updated");
    const attemptEvent = command.events.find((event) => event.type === "run-attempt.updated");
    const nodeEvent = command.events.find((event) => event.type === "node.updated");
    assert.deepInclude(runEvent?.type === "run.updated" ? runEvent.payload : null, {
      status: terminalized ? ended : resent ? "starting" : "queued",
      startedAt: scenario === "starting-steered" || scenario === "running-turn" ? startedAt : null,
    });
    assert.isEmpty(command.effects);
    assert.deepEqual(
      written.map((effect) => effect.request),
      resent ? [{ type: "provider-turn.start", runId }] : [],
    );
    if (ownNext || taskResult) {
      assert.notProperty(runEvent?.payload, "continuesSandbox");
      assert.notProperty(runEvent?.payload, "workspacePreparation");
      assert.notProperty(runEvent?.payload, "place");
      // Its wait is over, once, and is no background work its agent hears it lost.
      const items = command.events.filter(({ type }) => type === "turn-item.updated");
      assert.deepEqual(
        items.map(({ payload }) => "status" in payload && payload.status),
        status === "preparing" ? ["cancelled"] : [],
      );
    }
    if (scenario === "running-turn") {
      const turnEvent = command.events.find((event) => event.type === "provider-turn.updated");
      assert.deepInclude(turnEvent?.payload, { status: "cancelled", turnTokenUsage: partialUsage });
    }
    if (terminalized) {
      assert.equal(
        attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload.status : null,
        ended,
      );
      assert.equal(
        nodeEvent?.type === "node.updated" ? nodeEvent.payload.status : null,
        scenario === "starting-own-request" ? null : ended,
      );
    } else {
      if (!resent) {
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queuePosition : null, 1);
        assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queueHeld : false, true);
      }
      if (status === "running") {
        assert.deepInclude(
          attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload : null,
          { status: "pending", startedAt: null },
        );
        assert.deepInclude(nodeEvent?.type === "node.updated" ? nodeEvent.payload : null, {
          status: "pending",
          startedAt: null,
        });
      } else {
        assert.isUndefined(attemptEvent);
        assert.isUndefined(nodeEvent);
      }
    }
    assert.equal(
      command.events.some(
        (event) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "error" &&
          event.payload.failure.sandbox !== undefined,
      ),
      failed,
    );
    // The unsent auto-resume gets a fresh request id so the limit worker sends it again.
    if (scenario === "running-resume") {
      const rearmed = command.events.find((event) => event.type === "thread.metadata-updated");
      assert.equal(
        rearmed?.type === "thread.metadata-updated"
          ? rearmed.payload.limitRecovery?.requestId
          : null,
        command.commandId,
      );
    }
    assert.deepEqual(
      command.events.flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.type === "user_message"
          ? [[event.payload.id, event.payload.status]]
          : [],
      ),
      scenario === "starting-merged"
        ? [
            ["item:message_queued_restart", "pending"],
            ["item:message_merged_restart", "pending"],
          ]
        : [],
    );
  }).pipe(Effect.provide(layer.pipe(Layer.provide(NodeCrypto.layer))));
});
