import { layerEmptyStore, layerStub, sandboxBinding } from "../compute/ComputeService.testkit.ts";
import type { ComputeService } from "../compute/ComputeService.ts";
import { ComputeStore } from "../compute/ComputeStore.ts";
import { failure } from "../compute/Core.ts";
import { admitRun } from "../compute/records/RunRecords.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, vi } from "vite-plus/test";
import { it as effectIt } from "@effect/vitest";
import {
  type GatewayKeyName,
  CheckpointScopeId,
  ComposerContextId,
  type ComputeBindingStatus,
  ContextHandoffId,
  ContextTransferId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSetupError,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  ProjectId,
  type ChatAttachment,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Redacted from "effect/Redacted";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnStart from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as ProviderUsageAnalytics from "../telemetry/ProviderUsageAnalytics.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import { workspacePreparationItem } from "./WorkspacePreparation.ts";

const isDomainEvent = Schema.is(OrchestrationV2DomainEvent);

const managedWorktreesDir = "/tmp/provider-turn-start-worktrees";
const layerWorktreeLocation = (
  worktreesDir = managedWorktreesDir,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Layer.mergeAll(
    Path.layer,
    Layer.mock(ServerConfig.ServerConfig)({
      worktreesDir,
      attachmentsDir: "/attachments",
    } as ServerConfig.ServerConfig["Service"]),
    ServerSettings.layerTest(settings),
  );

function makeLocalCommandHarness(input: {
  readonly text: string;
  readonly launches?: Partial<DelegateLaunches.DelegateLaunches["Service"]>;
  readonly gatewayKeys?: Pick<
    Effect.Success<typeof GatewayKeys.GatewayKeys>,
    "nameFor" | "choiceOf"
  >;
  readonly context?: OrchestrationV2ThreadProjection["messages"][number]["context"];
  readonly agentReviewNotesEnabled?: boolean;
  readonly computeStore?: Layer.Layer<ComputeStore>;
  readonly attach?: ComputeService["Service"]["attach"];
  readonly sandboxStatus?: Partial<ComputeBindingStatus>;
  readonly returned?: ComputeService["Service"]["returned"];
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly history?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly manualContinuation?: boolean;
  readonly nativeResumeUnsupported?: boolean;
  readonly steeringRestart?: boolean;
  readonly nativeGoals?: boolean;
  readonly canForkWhileSourceRunning?: boolean;
  readonly exposesNativeTurnId?: boolean;
  readonly goalDriver?: "opencode" | "antigravity";
  readonly worktreePath?: string;
  readonly worktreesDir?: string;
  readonly workspaceRoot?: string;
  readonly gitWorkflow?: GitWorkflow.GitWorkflowService["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly previousNativeSession?: boolean;
  readonly previousMessages?: ReadonlyArray<string>;
  readonly createdBy?: "agent" | "system";
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly tags?: ReadonlyArray<string>;
  readonly lineage?: {
    readonly relationshipToParent: "subagent" | "fork";
    readonly sideChat?: true;
  };
  /** A remote delegate_task child: no local parent, a stamped parent there. */
  readonly delegatedFrom?: true;
  /** Slash commands reach the provider and the session can compact. */
  readonly promptedTurn?: boolean;
  readonly logoutFailure?: string;
  readonly openFailure?: unknown;
  readonly ensureThreadFailure?: unknown;
  readonly historyReadFailureAfterFallback?: unknown;
  readonly resumeFailure?: ProviderAdapter.ProviderAdapterError;
  readonly interruptOpen?: boolean;
  readonly interruptRunBeforeOpenFailure?: boolean;
  readonly writeFailure?: unknown;
  readonly failReadsAfterRunning?: boolean;
  readonly missingProviderSession?: boolean;
  readonly recoveryReadFailure?: string;
  readonly previousTurn?: {
    readonly runStatus: "failed" | "completed" | "interrupted";
    readonly turnStatus: "running" | "completed" | "interrupted";
    readonly differentThread?: boolean;
    readonly liveSession?: boolean;
    readonly interruptFailure?: boolean;
    readonly interruptCurrentRun?: boolean;
    /** Puts the running turn on an attempt a steering restart superseded. */
    readonly supersededTurn?: boolean;
  };
  /**
   * A side chat whose context targets this run, an earlier run that failed or was cancelled before
   * the provider, or an earlier run that delivered it. `nativeForkFrom` plans a native fork of the
   * parent. `switchedProvider` puts the earlier run and its context on another provider thread.
   */
  readonly sideChat?: {
    readonly contextRun: "current" | "failed" | "cancelled" | "delivered";
    readonly unsentResume?: boolean;
    readonly repeatedResume?: boolean;
    readonly acceptedResume?: boolean;
    readonly restartedResume?: boolean;
    readonly nativeForkFrom?: "idle" | "busy";
    readonly sourceBoundary?: "native" | "synthetic";
    readonly sourceRolledBack?: boolean;
    readonly switchedProvider?: boolean;
    readonly threadRuntimeMode?: OrchestrationV2ThreadProjection["thread"]["runtimeMode"];
  };
}) {
  const settledRuns: Array<string> = [];
  const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
  const threadId = ThreadId.make("thread-native-account-command");
  const runId = RunId.make("run-native-account-command");
  const rootNodeId = NodeId.make("root-native-account-command");
  const attemptId = RunAttemptId.make("attempt-native-account-command");
  const providerThreadId = ProviderThreadId.make("new-provider-thread");
  const providerSessionId = ProviderSessionId.make("new-provider-session");
  const oldProviderThreadId = ProviderThreadId.make("existing-native-provider-thread");
  const oldInstanceId = ProviderInstanceId.make("antigravity-personal");
  const newInstanceId = ProviderInstanceId.make("codex-personal");
  const checkpointScopeId = CheckpointScopeId.make("scope-native-account-command");
  const messageId = MessageId.make("message-native-account-command");
  const run: OrchestrationV2ThreadProjection["runs"][number] = {
    ...(input.manualContinuation ? { manualContinuationOfRunId: RunId.make("stopped-run") } : {}),
    id: runId,
    threadId,
    ordinal: 2,
    providerInstanceId: newInstanceId,
    modelSelection: { instanceId: newInstanceId, model: "gpt-5.4" },
    providerThreadId,
    userMessageId: messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    status: "starting",
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] = {
    id: providerThreadId,
    driver: ProviderDriverKind.make(
      input.nativeGoals === undefined ? "codex" : (input.goalDriver ?? "opencode"),
    ),
    providerInstanceId: newInstanceId,
    providerSessionId: input.missingProviderSession === true ? null : providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: 2,
    lastRunOrdinal: 2,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const message: OrchestrationV2ThreadProjection["messages"][number] = {
    id: messageId,
    threadId,
    runId,
    nodeId: rootNodeId,
    role: "user",
    text: input.text,
    ...(input.context === undefined ? {} : { context: input.context }),
    attachments: input.attachments ?? [],
    streaming: false,
    createdBy: input.createdBy ?? "user",
    creationSource: input.createdBy === undefined ? "web" : "mcp",
    ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
    createdAt: now,
    updatedAt: now,
  };
  let projection: OrchestrationV2ThreadProjection = {
    thread: {
      id: threadId,
      activeProviderThreadId: providerThreadId,
      projectId: ProjectId.make("project-native-account-command"),
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: input.worktreePath === undefined ? null : "feature/restore",
      worktreePath: input.worktreePath ?? null,
      lineage:
        input.lineage === undefined
          ? { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId }
          : {
              parentThreadId: ThreadId.make("autonomy-parent"),
              rootThreadId: ThreadId.make("autonomy-parent"),
              ...input.lineage,
            },
      tags: input.tags ?? [],
      ...(input.delegatedFrom
        ? {
            delegatedFrom: {
              environmentId: "environment-laptop",
              threadId: ThreadId.make("thread-laptop-parent"),
              title: "Laptop parent",
            },
          }
        : {}),
    } as OrchestrationV2ThreadProjection["thread"],
    runs: [
      ...(input.previousNativeSession
        ? [
            {
              ...run,
              id: RunId.make("previous-native-run"),
              ordinal: 1,
              status: "completed" as const,
              providerInstanceId: oldInstanceId,
              providerThreadId: oldProviderThreadId,
            },
          ]
        : []),
      run,
    ],
    attempts: [
      {
        id: attemptId,
        runId,
        rootNodeId,
        attemptOrdinal: 1,
        providerInstanceId: newInstanceId,
        providerThreadId,
        providerTurnId: null,
        reason: input.steeringRestart ? "steering_restart" : "initial",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    ],
    nodes: [
      {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId,
        startedAt: null,
        completedAt: null,
      },
    ],
    providerThreads: [
      ...(input.previousNativeSession
        ? [
            {
              ...providerThread,
              id: oldProviderThreadId,
              providerInstanceId: oldInstanceId,
              driver: ProviderDriverKind.make("antigravity"),
              lastRunOrdinal: 1,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("antigravity"),
                nativeId: "existing-session",
                strength: "strong" as const,
              },
            },
          ]
        : []),
      providerThread,
    ],
    messages: [
      ...(input.previousMessages ?? []).map((text, index) => ({
        ...message,
        id: MessageId.make(`previous-message-${index}`),
        text,
      })),
      message,
    ],
    checkpointScopes: [
      {
        id: checkpointScopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/tmp/native-account-command",
        createdAt: now,
      },
    ],
    providerSessions: [],
    providerTurns: [],
    contextHandoffs: [],
    contextTransfers: [],
    turnItems: [],
    visibleTurnItems: [],
    runtimeRequests: [],
    subagents: [],
    plans: [],
    checkpoints: [],
    updatedAt: now,
  };
  const parentThreadId = ThreadId.make("side-chat-parent");
  const parentRunId = RunId.make("side-chat-parent-run");
  const parentProviderThread = {
    ...providerThread,
    id: ProviderThreadId.make("side-chat-parent-provider-thread"),
    appThreadId: parentThreadId,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-parent-native",
      strength: "strong" as const,
    },
  };
  const parentProviderTurn = (ordinal: number, attemptRunId: RunId) => ({
    attempt: {
      ...projection.attempts[0]!,
      id: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      runId: attemptRunId,
      providerThreadId: parentProviderThread.id,
      status: "completed" as const,
    },
    turn: {
      id: ProviderTurnId.make(`side-chat-parent-turn-${ordinal}`),
      providerThreadId: parentProviderThread.id,
      nodeId: rootNodeId,
      runAttemptId: RunAttemptId.make(`side-chat-parent-attempt-${ordinal}`),
      nativeTurnRef:
        ordinal === 1 && input.sideChat?.sourceBoundary === "synthetic"
          ? null
          : {
              driver: providerThread.driver,
              nativeId: `side-chat-parent-native-turn-${ordinal}`,
              strength: "strong" as const,
            },
      ordinal,
      status: "completed" as const,
      startedAt: now,
      completedAt: now,
    },
  });
  const parentRolledBackRunId = RunId.make("side-chat-parent-rolled-back-run");
  const parentTurns = [
    parentProviderTurn(1, parentRunId),
    parentProviderTurn(2, parentRolledBackRunId),
  ];
  const parentRecords = {
    ...projection,
    thread: { ...projection.thread, id: parentThreadId },
    runs: [
      {
        ...run,
        id: parentRunId,
        threadId: parentThreadId,
        ordinal: 1,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[0]!.attempt.id,
        status:
          input.sideChat?.sourceRolledBack === true
            ? ("rolled_back" as const)
            : ("completed" as const),
        completedAt: now,
      },
      {
        ...run,
        id: parentRolledBackRunId,
        threadId: parentThreadId,
        ordinal: 2,
        providerThreadId: parentProviderThread.id,
        activeAttemptId: parentTurns[1]!.attempt.id,
        status: "rolled_back" as const,
        completedAt: now,
      },
      ...(input.sideChat?.nativeForkFrom === "busy"
        ? [
            {
              ...run,
              id: RunId.make("side-chat-parent-busy-run"),
              threadId: parentThreadId,
              ordinal: 3,
              providerThreadId: parentProviderThread.id,
              status: "running" as const,
            },
          ]
        : []),
    ],
    providerThreads: [parentProviderThread],
    attempts: parentTurns.map(({ attempt }) => attempt),
    providerTurns: parentTurns.map(({ turn }) => turn),
    turnItems: [],
  };
  if (input.sideChat !== undefined) {
    const earlierRunId = RunId.make("side-chat-earlier-run");
    projection = {
      ...projection,
      thread: {
        ...projection.thread,
        runtimeMode: input.sideChat.threadRuntimeMode ?? "full-access",
        lineage: {
          parentThreadId,
          relationshipToParent: "fork",
          rootThreadId: parentThreadId,
          sideChat: true,
        },
      },
      runs:
        input.sideChat.contextRun === "current"
          ? projection.runs
          : [
              {
                ...run,
                id: earlierRunId,
                ordinal: 1,
                userMessageId: MessageId.make("side-chat-earlier-message"),
                activeAttemptId: RunAttemptId.make("side-chat-earlier-attempt"),
                ...(input.sideChat.switchedProvider
                  ? { providerThreadId: oldProviderThreadId }
                  : {}),
                status:
                  input.sideChat.contextRun === "delivered"
                    ? "completed"
                    : input.sideChat.contextRun,
                completedAt: now,
              },
              run,
            ],
      contextTransfers:
        input.sideChat.nativeForkFrom === undefined
          ? []
          : [
              {
                id: ContextTransferId.make("side-chat-fork"),
                type: "fork",
                sourceThreadId: parentThreadId,
                targetThreadId: threadId,
                sourcePoint: { threadId: parentThreadId, runId: parentRunId },
                basePoint: null,
                sourceProviderInstanceId: newInstanceId,
                targetProviderInstanceId: newInstanceId,
                targetRunId: runId,
                status: "pending",
                resolution: null,
                createdBy: "user",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: null,
              },
            ],
      contextHandoffs: [
        {
          id: ContextHandoffId.make("side-chat-context"),
          transferId: ContextTransferId.make("side-chat-fork"),
          threadId,
          targetRunId: input.sideChat.contextRun === "current" ? runId : earlierRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.sideChat.switchedProvider
            ? oldProviderThreadId
            : providerThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: "SIDE_CHAT_CONTEXT",
          createdByProviderInstanceId: null,
          createdAt: now,
          updatedAt: now,
          ...(input.sideChat.contextRun === "delivered"
            ? {
                delivery: {
                  nativeThreadId: "side-chat-native",
                  status: "inline" as const,
                  itemIds: [],
                },
              }
            : {}),
        },
      ],
    };
  }
  if (input.sideChat?.unsentResume) {
    const originalMessageId = MessageId.make("original-unsent-message");
    projection = {
      ...projection,
      runs: [
        {
          ...run,
          id: RunId.make("stopped-run"),
          manualContinuationOfRunId: undefined,
          userMessageId: originalMessageId,
          status: "interrupted",
          ordinal: 1,
        },
        ...projection.runs,
      ],
      messages: [
        { ...message, id: originalMessageId, text: "Original request" },
        ...projection.messages,
      ],
    };
  }
  if (input.sideChat?.repeatedResume) {
    const retry = RunId.make("stopped-resume");
    projection = {
      ...projection,
      runs: projection.runs
        .map((r) => (r.id === runId ? { ...r, manualContinuationOfRunId: retry } : r))
        .concat({
          ...run,
          id: retry,
          manualContinuationOfRunId: RunId.make("stopped-run"),
          status: "interrupted",
        }),
    };
  }
  if (input.sideChat?.acceptedResume) {
    const acceptedId = RunAttemptId.make("accepted-original");
    projection = {
      ...projection,
      attempts: [
        ...projection.attempts,
        {
          ...projection.attempts[0]!,
          id: acceptedId,
          runId: RunId.make("stopped-run"),
          providerThreadId: oldProviderThreadId,
          status: "interrupted",
        },
        ...(input.sideChat.restartedResume
          ? [
              {
                ...projection.attempts[0]!,
                id: RunAttemptId.make("unaccepted-replacement"),
                runId: RunId.make("stopped-run"),
                attemptOrdinal: 2,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
              },
            ]
          : []),
      ],
      providerTurns: [
        ...projection.providerTurns,
        {
          id: ProviderTurnId.make("accepted-original-turn"),
          runAttemptId: acceptedId,
          providerThreadId: oldProviderThreadId,
          nodeId: rootNodeId,
          ordinal: 1,
          nativeTurnRef: null,
          status: "interrupted",
          startedAt: now,
          completedAt: now,
        },
      ],
    };
  }
  if ("historyReadFailureAfterFallback" in input || "resumeFailure" in input) {
    const nativeThreadRef = {
      driver: providerThread.driver,
      nativeId: "native-resume-thread",
      strength: "strong" as const,
    };
    projection = {
      ...projection,
      providerThreads: projection.providerThreads.map((candidate) =>
        candidate.id === providerThreadId ? { ...candidate, nativeThreadRef } : candidate,
      ),
    };
  }
  const previousTurnId = ProviderTurnId.make("previous-provider-turn");
  if (input.previousTurn !== undefined) {
    const previousRunId = RunId.make("previous-failed-run");
    const previousAttemptId = RunAttemptId.make("previous-failed-attempt");
    const steeredAttemptId = RunAttemptId.make("previous-steered-attempt");
    const previousProviderThreadId = input.previousTurn.differentThread
      ? oldProviderThreadId
      : providerThreadId;
    projection = {
      ...projection,
      attempts: [
        {
          id: previousAttemptId,
          runId: previousRunId,
          attemptOrdinal: 1,
          rootNodeId: NodeId.make("previous-root"),
          providerInstanceId: newInstanceId,
          providerThreadId: previousProviderThreadId,
          providerTurnId: null,
          reason: "initial",
          status: input.previousTurn.supersededTurn === true ? "superseded" : "interrupted",
          startedAt: now,
          completedAt: now,
        },
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: steeredAttemptId,
                runId: previousRunId,
                attemptOrdinal: 2,
                rootNodeId: NodeId.make("previous-steered-root"),
                providerInstanceId: newInstanceId,
                providerThreadId: previousProviderThreadId,
                providerTurnId: null,
                reason: "steering_restart" as const,
                status: "interrupted" as const,
                startedAt: null,
                completedAt: now,
              },
            ]
          : []),
        ...projection.attempts,
      ],
      runs: [
        {
          ...run,
          id: previousRunId,
          ordinal: 1,
          status: input.previousTurn.runStatus,
          rootNodeId:
            input.previousTurn.supersededTurn === true
              ? NodeId.make("previous-steered-root")
              : NodeId.make("previous-root"),
          activeAttemptId:
            input.previousTurn.supersededTurn === true ? steeredAttemptId : previousAttemptId,
          providerThreadId: previousProviderThreadId,
          completedAt: now,
        },
        run,
      ],
      providerThreads: [
        {
          ...providerThread,
          nativeThreadRef: {
            driver: providerThread.driver,
            nativeId: "existing-native-conversation",
            strength: "strong",
          },
        },
      ],
      providerTurns: [
        // The steered attempt reached the provider once; only the earlier attempt's
        // turn is still running when the run was interrupted.
        ...(input.previousTurn.supersededTurn === true
          ? [
              {
                id: ProviderTurnId.make("previous-steered-turn"),
                providerThreadId: previousProviderThreadId,
                nodeId: NodeId.make("previous-steered-root"),
                runAttemptId: steeredAttemptId,
                ordinal: 0,
                nativeTurnRef: null,
                status: "interrupted" as const,
                startedAt: now,
                completedAt: now,
              },
            ]
          : []),
        {
          id: previousTurnId,
          providerThreadId: previousProviderThreadId,
          nodeId: NodeId.make("previous-root"),
          runAttemptId: previousAttemptId,
          ordinal: 1,
          nativeTurnRef: null,
          status: input.previousTurn.turnStatus,
          startedAt: now,
          completedAt: input.previousTurn.turnStatus === "running" ? null : now,
        },
      ],
    };
  }
  let providerBusy =
    (input.previousTurn?.runStatus === "failed" ||
      input.previousTurn?.runStatus === "interrupted") &&
    input.previousTurn.turnStatus === "running" &&
    !input.previousTurn.differentThread &&
    input.previousTurn.liveSession !== false;
  const interruptTurn = vi.fn((request: ProviderAdapter.ProviderAdapterInterruptInput) =>
    Effect.gen(function* () {
      expect(request.providerTurnId).toBe(previousTurnId);
      expect(request.providerThread.id).toBe(providerThreadId);
      if (input.previousTurn?.interruptFailure) {
        return yield* new ProviderAdapter.ProviderAdapterInterruptError({
          driver: providerThread.driver,
          providerThreadId,
          providerTurnId: request.providerTurnId,
          cause: "provider interrupt failed",
        });
      }
      providerBusy = false;
      if (input.previousTurn?.interruptCurrentRun) interruptRun();
    }),
  );
  const events: Array<OrchestrationV2DomainEvent> = [];
  const interruptRun = () => {
    projection = {
      ...projection,
      runs: projection.runs.map((candidate) =>
        candidate.id === runId
          ? { ...candidate, status: "interrupted", completedAt: now }
          : candidate,
      ),
    };
  };
  const ensureThread = vi.fn(() =>
    Effect.sync(() => {
      if (input.interruptRunBeforeOpenFailure === true) interruptRun();
    }).pipe(
      Effect.andThen(
        Effect.fail(
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: input.ensureThreadFailure,
          }),
        ),
      ),
    ),
  );
  const fallbackEnsureThread = vi.fn(() => Effect.succeed(providerThread));
  const providerSession = {
    id: providerSessionId,
    driver: providerThread.driver,
    providerInstanceId: newInstanceId,
    status: "ready",
    cwd: "/tmp/native-account-command",
    model: null,
    capabilities: {
      ...CodexProviderCapabilities,
      threads: {
        ...CodexProviderCapabilities.threads,
        canForkWhileSourceRunning:
          input.canForkWhileSourceRunning ??
          CodexProviderCapabilities.threads.canForkWhileSourceRunning,
      },
      turns: {
        ...CodexProviderCapabilities.turns,
        exposesNativeTurnId:
          input.exposesNativeTurnId ?? CodexProviderCapabilities.turns.exposesNativeTurnId,
        ...(input.nativeGoals === undefined ? {} : { supportsNativeGoals: input.nativeGoals }),
      },
    },
    createdAt: now,
    updatedAt: now,
    lastError: null,
  };
  const resumeFallbackSession = {
    driver: providerThread.driver,
    providerSession,
    resumeThread: () =>
      Effect.fail(
        input.resumeFailure ??
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: providerThread.driver,
            providerSessionId,
            cause: "native thread is gone",
          }),
      ),
    ensureThread: fallbackEnsureThread,
  };
  const startTurn = vi.fn((_turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.void);
  const compactThread = vi.fn((_turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.void);
  const sideChatThread = {
    ...providerThread,
    nativeThreadRef: {
      driver: providerThread.driver,
      nativeId: "side-chat-native",
      strength: "strong" as const,
    },
  };
  const forkThread = vi.fn<ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"]>(() =>
    Effect.succeed(sideChatThread),
  );
  const sideChatSession = {
    driver: providerThread.driver,
    providerSession,
    ensureThread: () => Effect.succeed(sideChatThread),
    resumeThread: () => Effect.succeed(sideChatThread),
    forkThread,
    startTurn,
    resumeTurn: input.nativeResumeUnsupported
      ? undefined
      : (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
          startTurn(ProviderAdapter.resumeTurnInput(input)),
    compactThread,
  };
  const open = vi.fn<
    (
      ...input: Partial<
        Parameters<ProviderSessionManager.ProviderSessionManagerV2["Service"]["open"]>
      >
    ) => Effect.Effect<never, ProviderSessionManager.ProviderSessionManagerV2Error>
  >(() =>
    input.sideChat !== undefined || input.promptedTurn === true
      ? Effect.succeed(sideChatSession as never)
      : input.interruptOpen === true
        ? Effect.interrupt
        : "historyReadFailureAfterFallback" in input || "resumeFailure" in input
          ? Effect.succeed(resumeFallbackSession as never)
          : "ensureThreadFailure" in input
            ? Effect.succeed({ driver: providerThread.driver, ensureThread } as never)
            : "openFailure" in input
              ? Effect.sync(() => {
                  if (input.interruptRunBeforeOpenFailure === true) interruptRun();
                }).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new ProviderSessionManager.ProviderSessionOpenError({
                        instanceId: newInstanceId,
                        providerSessionId,
                        cause: input.openFailure,
                      }),
                    ),
                  ),
                )
              : input.failReadsAfterRunning === true || input.previousTurn !== undefined
                ? Effect.succeed({
                    driver: providerThread.driver,
                    providerSession,
                    ensureThread: () => Effect.succeed(providerThread),
                    resumeThread: () => Effect.succeed(projection.providerThreads[0]),
                  } as never)
                : Effect.die("A local command must not open a native session."),
  );
  const startRootRun = vi.fn<
    (
      input: RunExecutionService.RunExecutionServiceV2StartRootRunInput,
    ) => Effect.Effect<void, RunExecutionService.RunExecutionServiceV2Error>
  >((runInput) =>
    input.sideChat !== undefined || input.promptedTurn === true
      ? (runInput.resume
          ? runInput.session.resumeTurn!({
              ...runInput,
              messageId: runInput.message.messageId,
            } as never)
          : runInput.message.text.trim().toLowerCase() === "/compact"
            ? runInput.session.compactThread!(runInput as never)
            : runInput.session.startTurn(runInput as never)
        ).pipe(Effect.orDie)
      : input.failReadsAfterRunning === true || input.previousTurn !== undefined
        ? Effect.suspend(() =>
            providerBusy ? Effect.die("The previous provider turn is still running.") : Effect.void,
          )
        : Effect.die("A local command must not start a native turn."),
  );
  const failReadIfRunning = Effect.suspend(() =>
    input.failReadsAfterRunning === true &&
    projection.runs.find((candidate) => candidate.id === runId)?.status === "running"
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({ threadId, cause: "database unavailable" }),
        )
      : Effect.void,
  );
  const tryHandlePromptCommand = vi.fn(() =>
    input.logoutFailure === undefined
      ? Effect.succeed(input.promptedTurn !== true)
      : Effect.fail(
          new ProviderSetupError({
            instanceId: oldInstanceId,
            operation: "logout",
            detail: input.logoutFailure,
          }),
        ),
  );
  const writeIfRunCurrent = vi.fn<EventSink.EventSinkV2["Service"]["writeIfRunCurrent"]>(
    ({ events: incoming, activeAttemptId, expectedStatus }) =>
      "writeFailure" in input
        ? Effect.fail(
            new EventSink.EventSinkWriteError({
              eventCount: incoming.length,
              cause: input.writeFailure,
            }),
          )
        : Effect.sync(() => {
            const current = projection.runs.find((candidate) => candidate.id === runId);
            const committed =
              current !== undefined &&
              current.activeAttemptId === activeAttemptId &&
              current.status === expectedStatus;
            if (committed) {
              for (const event of incoming) {
                expect(isDomainEvent(event)).toBe(true);
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
            }
            return { committed, storedEvents: [] };
          }),
  );
  const resolveRuntimePolicy = vi.fn(
    ({ thread }: Parameters<RuntimePolicy.RuntimePolicyV2Shape["resolve"]>[0]) =>
      Effect.succeed({
        cwd: thread.worktreePath ?? "/tmp/native-account-command",
        runtimeMode: thread.runtimeMode,
      } as never),
  );
  const createWorktree = vi.fn<GitWorkflow.GitWorkflowService["Service"]["createWorktree"]>(() =>
    Effect.succeed({} as never),
  );
  const getThreadRecords = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>((id) =>
    Effect.succeed(id === parentThreadId ? parentRecords : projection),
  );
  const prepareProviderHandoff = vi.fn<
    ContextHandoffService.ContextHandoffServiceV2["Service"]["prepareProviderHandoff"]
  >((handoff) =>
    input.sideChat?.nativeForkFrom === undefined
      ? Effect.die("history read must fail first")
      : Effect.succeed({
          ...handoff,
          id: ContextHandoffId.make("side-chat-fork-context"),
          createdByProviderInstanceId: handoff.toProviderInstanceId,
          status: "ready",
          summaryMessageId: null,
          summaryText: "PARENT_HISTORY",
          updatedAt: handoff.createdAt,
        }),
  );
  const getTurnStartContext = vi.fn(() =>
    Effect.succeed({
      ...projection,
      routableSubagents: [],
      hasConversation: projection.messages.some(
        (m) =>
          m.role === "user" &&
          (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
      ),
    }),
  );
  const getRuntimeRecoveryProjection = vi.fn<
    ProjectionStore.ProjectionStoreV2Shape["getRuntimeRecoveryProjection"]
  >(() =>
    input.recoveryReadFailure !== undefined
      ? Effect.fail(
          new ProjectionStore.ProjectionStoreReadError({
            threadId,
            cause: input.recoveryReadFailure,
          }),
        )
      : Effect.as(failReadIfRunning, {
          ...projection,
          hasConversation: projection.messages.some(
            (m) =>
              m.role === "user" &&
              (m.text.trim().toLowerCase() !== "/compact" || m.attachments.length > 0),
          ),
        }),
  );
  const getRun = vi.fn<ProjectionStore.ProjectionStoreV2Shape["getRun"]>((_threadId, id) =>
    Effect.as(
      failReadIfRunning,
      projection.runs.find((candidate) => candidate.id === id),
    ),
  );
  const get = vi.fn(() =>
    Effect.succeed(
      input.previousTurn?.liveSession === false
        ? Option.none()
        : Option.some({
            driver: providerThread.driver,
            providerSessionId,
            interruptTurn,
          } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
    ),
  );
  const detach = vi.fn<ProviderSessionManager.ProviderSessionManagerV2["Service"]["detach"]>(
    () => Effect.void,
  );
  let settled = false;
  const layer = ProviderTurnStart.layer.pipe(
    Layer.provide(input.computeStore ?? layerEmptyStore),
    Layer.provide(WorktreeSetupTracker.layer),
    Layer.provide(
      layerStub({
        ...(input.attach && { attach: input.attach }),
        returned:
          input.returned ?? (() => Effect.succeed({ machine: "Workshop", branch: "t3/parser" })),
        applySwitch: () => Effect.succeed(null),
        returning: () => Effect.succeed(false),
        settled: () =>
          Effect.sync(() => {
            settled = true;
          }),
        // Before that a move can still be under way.
        binding: (_, { threadId }) =>
          settled
            ? Effect.succeed({ threadId, revision: 0, binding: null, ...input.sandboxStatus })
            : Effect.fail(failure("busy", "workspace")),
      }),
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({
          prepareProviderHandoff,
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent,
          write: ({ events: incoming }) =>
            Effect.sync(() => {
              for (const event of incoming) {
                events.push(event);
                projection = ProjectionStore.applyToProjection(projection, event);
              }
              return [];
            }),
        }),
        IdAllocator.layer,
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: input.runSetup ?? (() => Effect.succeed({ status: "no-script" })),
        }),
        layerWorktreeLocation(
          input.worktreesDir,
          input.agentReviewNotesEnabled === undefined
            ? input.settings
            : { agentReviewNotesEnabled: input.agentReviewNotesEnabled },
        ),
        layerNoTaskFolders,
        input.fileSystem === undefined
          ? FileSystem.layerNoop({ exists: () => Effect.succeed(true) })
          : Layer.succeed(FileSystem.FileSystem, input.fileSystem),
        input.gitWorkflow === undefined
          ? Layer.mock(GitWorkflow.GitWorkflowService)({
              pruneWorktrees: () => Effect.void,
              listLocalBranchNames: () => Effect.succeed(["feature/restore"]),
              createWorktree,
              currentBranch: () => Effect.succeed("main"),
            })
          : Layer.succeed(GitWorkflow.GitWorkflowService, input.gitWorkflow),
        input.launches
          ? Layer.mock(DelegateLaunches.DelegateLaunches)(input.launches)
          : DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        input.gatewayKeys
          ? Layer.succeed(GatewayKeys.GatewayKeys, {
              areSet: Effect.succeed(true),
              nameForStart: () => Effect.succeed("own"),
              spareAccess: Effect.undefined,
              changes: Stream.empty,
              ...input.gatewayKeys,
            })
          : Layer.empty,
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              workspaceRoot: input.workspaceRoot ?? "/tmp/native-account-project",
            } as never),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getForkSourceRunIds: () => Effect.succeed(parentRecords.runs.map((run) => run.id)),
          getThreadRecords,
          getLastGatewayKey: () => Effect.undefined,
          getInheritedBackgroundTurnItems: () => Effect.succeed([]),
          getThread: () => Effect.succeed(projection.thread),
          hasUnpairedRunInterruptRequest: () => Effect.succeed(false),
          getTurnItem: ({ itemId }) =>
            Effect.succeed(projection.turnItems.find((item) => item.id === itemId) ?? null),
          getTurnStartContext,
          getRuntimeRecoveryProjection,
          getRun,
          getTurnStartHistory: () =>
            input.sideChat !== undefined ||
            input.previousTurn !== undefined ||
            input.promptedTurn === true
              ? Effect.succeed(input.history ?? [])
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreReadError({
                    threadId,
                    cause: input.historyReadFailureAfterFallback,
                  }),
                ),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open,
          get,
          detach,
        }),
        Layer.mock(ProviderAuthService.ProviderAuthService)({ tryHandlePromptCommand }),
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          startRootRun,
          forkBaseline: () => Effect.succeed(Effect.void),
        }),
        Layer.succeed(ProviderUsageAnalytics.ProviderTurnAnalytics, {
          runStarted: () => Effect.void,
          turnCompleted: () => Effect.void,
          runSettled: (report) => Effect.sync(() => void settledRuns.push(report.status)),
        }),
        Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
          getInstance: () => Effect.undefined,
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: resolveRuntimePolicy,
        }),
      ),
    ),
  );
  const layerStarting = layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        BackgroundCompactionService.layer,
        NodeCrypto.layer,
        Layer.mock(ThreadWorktreeRestore)({
          restore: () => Effect.void,
          pendingSetup: () => Effect.undefined,
        }),
      ),
    ),
  );
  return {
    layer,
    layerStarting,
    detach,
    interruptRun,
    settledRuns,
    getThreadRecords,
    getTurnStartContext,
    getRuntimeRecoveryProjection,
    getRun,
    setProjection: (next: OrchestrationV2ThreadProjection) => {
      projection = next;
    },
    resolveRuntimePolicy,
    createWorktree,
    open,
    get,
    fallbackEnsureThread,
    writeIfRunCurrent,
    startRootRun,
    startTurn,
    compactThread,
    forkThread,
    prepareProviderHandoff,
    interruptTurn,
    tryHandlePromptCommand,
    events,
    oldInstanceId,
    newInstanceId,
    attemptId,
    projection: () => projection,
    start: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({ threadId, runId });
    }).pipe(Effect.provide(layerStarting)),
    startWithRetry: Effect.gen(function* () {
      yield* (yield* ProviderTurnStart.ProviderTurnStartServiceV2).start({
        threadId,
        runId,
        willRetry: true,
      });
    }).pipe(Effect.provide(layerStarting)),
  };
}

effectIt.effect.each([
  { tags: ["autonomy:on"], text: "Ship it", autonomy: "Autonomy is on" },
  { tags: ["autonomy:off"], text: "Ship it", autonomy: "Autonomy is off" },
  { tags: [], text: "Ship it", autonomy: null },
  { tags: ["autonomy:on"], text: "/compact", previousMessages: ["Earlier"], autonomy: null },
  // Compaction drops earlier inline context, so the next prompted turn must carry it again.
  {
    tags: ["autonomy:on"],
    text: "Continue",
    previousMessages: ["Earlier", "/compact"],
    autonomy: "Autonomy is on",
  },
  { tags: ["autonomy:on"], text: "/goal ship the release", autonomy: null },
  { tags: ["autonomy:on"], text: "/review", autonomy: null },
  { tags: ["autonomy:on"], text: "/tmp/out.log shows the crash", autonomy: "Autonomy is on" },
  {
    tags: ["autonomy:on"],
    text: "Ship it",
    lineage: { relationshipToParent: "subagent" },
    autonomy: "Autonomy is on",
    delegated: true,
  },
  {
    tags: ["autonomy:off"],
    text: "Ship it",
    lineage: { relationshipToParent: "subagent" },
    autonomy: "ask your parent thread and wait",
  },
  {
    tags: ["autonomy:on"],
    text: "Ship it",
    delegatedFrom: true,
    autonomy: "Autonomy is on",
    delegated: true,
  },
  // Forks and side chats copy the tags but still answer to the user.
  {
    tags: ["autonomy:on"],
    text: "Ship it",
    lineage: { relationshipToParent: "fork" },
    autonomy: "Autonomy is on",
    delegated: false,
  },
  {
    tags: ["autonomy:on"],
    text: "Ship it",
    lineage: { relationshipToParent: "fork", sideChat: true },
    autonomy: "Autonomy is on",
    delegated: false,
  },
  {
    tags: ["autonomy:off"],
    text: "Ship it",
    lineage: { relationshipToParent: "fork", sideChat: true },
    autonomy: "ask the user and wait",
  },
] as const)(
  "sends the thread autonomy block ahead of the prompt: $tags $text $lineage",
  ({ tags, text, autonomy, ...row }) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text,
        tags,
        promptedTurn: true,
        ...("previousMessages" in row ? { previousMessages: row.previousMessages } : {}),
        ...("lineage" in row ? { lineage: row.lineage } : {}),
        ...("delegatedFrom" in row ? { delegatedFrom: row.delegatedFrom } : {}),
      });

      yield* harness.start;

      const sent = [...harness.startTurn.mock.calls, ...harness.compactThread.mock.calls].map(
        ([turn]) => turn.message.text,
      );
      expect(sent).toHaveLength(1);
      const [prompt] = sent;
      if (autonomy === null) {
        expect(prompt).toBe(text);
      } else {
        expect(prompt?.startsWith("<autonomy>")).toBe(true);
        expect(prompt).toContain(autonomy);
        expect(prompt?.endsWith(`\n\nUser message:\n${text}`)).toBe(true);
        if ("delegated" in row) {
          expect(prompt?.includes("This is a delegated thread")).toBe(row.delegated);
        }
      }
      expect(harness.projection().messages.at(-1)?.text).toBe(text);
    }),
);

effectIt.effect.each([
  { keeps: "made-up-spare-key", name: "spare", sent: "made-up-spare-key" },
  { keeps: "a key no setting has any more", name: "own", sent: undefined },
  { keeps: undefined, name: "own", sent: undefined },
  { keeps: "made-up-user-key", name: "user", sent: "made-up-user-key" },
] as const)("a turn goes on under the key its session kept: $keeps", ({ keeps, name, sent }) =>
  Effect.gen(function* () {
    const keyed = (key: string | undefined) =>
      key === undefined ? {} : { gatewayKey: Redacted.make(key) };
    const harness = makeLocalCommandHarness({ text: "Go on", promptedTurn: true });
    const session = yield* harness.open();
    harness.open.mockImplementation(() =>
      Effect.succeed({
        ...(session as object),
        takeGatewayKey: () => Effect.succeed(ProviderAdapter.gatewayKeyDigest(keyed(keeps))),
      } as never),
    );
    const resolved = harness.resolveRuntimePolicy.getMockImplementation()!;
    harness.resolveRuntimePolicy.mockImplementation((asked) =>
      Effect.map(
        resolved(asked),
        (policy) => ({ ...(policy as object), ...keyed("made-up-user-key") }) as never,
      ),
    );
    const keys = yield* GatewayKeys.GatewayKeys;
    yield* harness.start.pipe(
      Effect.provideService(GatewayKeys.GatewayKeys, {
        ...keys,
        nameFor: () => Effect.succeed("user"),
        choiceOf: (_instanceId, asked) =>
          Effect.succeed(
            asked === "own"
              ? { name: asked }
              : {
                  name: asked,
                  url: "https://gateway.example",
                  key: Redacted.make(`made-up-${asked}-key`),
                },
          ),
      }),
    );
    expect(harness.projection().runs.at(-1)?.gatewayKey).toBe(name);
    const { gatewayKey } = harness.startTurn.mock.calls[0]![0].runtimePolicy;
    expect(gatewayKey && Redacted.value(gatewayKey)).toBe(sent);
  }),
);

effectIt.effect(
  "a start the provider never answers fails after 5 minutes in all, retries included",
  () =>
    Effect.gen(function* () {
      const failed: Array<
        Parameters<DelegateLaunches.DelegateLaunches["Service"]["startFailed"]>[0]
      > = [];
      const harness = makeLocalCommandHarness({
        text: "Go on",
        promptedTurn: true,
        launches: {
          finish: () => Effect.void,
          startFailed: (failure) => Effect.sync(() => void failed.push(failure)),
        },
      });
      harness.open.mockImplementation((asked) =>
        asked!
          .startLimit!.within(
            "open a session",
            harness.open.mock.calls.length === 1
              ? Effect.delay(Effect.fail("connection reset"), "3 minutes")
              : Effect.never,
          )
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionManager.ProviderSessionOpenError({
                  instanceId: harness.newInstanceId,
                  providerSessionId: ProviderSessionId.make("new-provider-session"),
                  cause,
                }),
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const { start } = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const run = harness.projection().runs.at(-1)!;
        const attempt = start({ threadId: run.threadId, runId: run.id, willRetry: true });
        const first = yield* Effect.forkChild(Effect.exit(attempt));
        yield* TestClock.adjust("3 minutes");
        expect((yield* Fiber.join(first))._tag).toBe("Failure");
        const second = yield* Effect.forkChild(attempt);
        yield* TestClock.adjust("119 seconds");
        expect(harness.projection().runs.at(-1)?.status).toBe("starting");
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(second);
      }).pipe(Effect.provide(harness.layerStarting));

      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      const error = harness.projection().turnItems.at(-1);
      const failure = {
        message:
          "The provider did not open a session within the 5 minutes a start has, so T3 Code gave up on it. Send the message again; if it keeps failing, check the provider and the server logs.",
      };
      expect(error).toMatchObject({ type: "error", failure });
      expect(failed).toMatchObject([{ model: "gpt-5.4", failure }]);
      expect(harness.detach).toHaveBeenCalledTimes(1);
      expect(harness.startRootRun).not.toHaveBeenCalled();
    }),
);

effectIt.effect(
  "the gate is asked about the key a start chose, not the one stored with its run",
  () =>
    Effect.gen(function* () {
      let wanted: GatewayKeyName = "user";
      const folders = new Set<string | undefined>();
      const closedFor: unknown[] = [];
      const held = yield* Deferred.make<Effect.Effect<GatewayKeyName>>();
      const harness = makeLocalCommandHarness({
        text: "Go on",
        createdBy: "agent",
        worktreePath: "/worktrees/feature",
        gatewayKeys: {
          nameFor: () => Effect.sync(() => wanted),
          choiceOf: (_instanceId, name, cwd) =>
            Effect.sync(() => {
              folders.add(cwd);
              return name === "own"
                ? { name }
                : { name, url: "https://gateway.test", key: Redacted.make("their-key") };
            }),
        },
        launches: {
          finish: () => Effect.void,
          isBudgetClosed: (_instanceId, _model, gatewayKey) =>
            Effect.sync(() => closedFor.push(gatewayKey)).pipe(Effect.as(true)),
          acquire: (_instanceId, _parent, _attemptId, { readGatewayKey }) =>
            Deferred.succeed(held, readGatewayKey!).pipe(Effect.andThen(Effect.never)),
        },
      });
      yield* Effect.gen(function* () {
        const { start } = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const run = () => harness.projection().runs.at(-1)!;
        expect(run().gatewayKey).toBeUndefined();
        yield* start({
          threadId: run().threadId,
          runId: run().id,
          launchSlot: { capacity: 1, release: Effect.void },
        }).pipe(Effect.forkScoped);
        const readKey = yield* Deferred.await(held);
        expect(closedFor).toEqual(["user"]);
        expect(run().gatewayKey).toBe("user");
        for (const name of ["own", "user"] as const) {
          wanted = name;
          expect(yield* readKey).toBe(name);
          expect(run().gatewayKey).toBe(name);
        }
      }).pipe(Effect.provide(harness.layerStarting), Effect.scoped);
      expect([...folders]).toEqual(["/worktrees/feature"]);
    }),
);

effectIt.effect(
  "a start goes on only with the key its session gets, and chooses again otherwise",
  () =>
    Effect.gen(function* () {
      let isReadable = true;
      const asked: Array<{ readonly granted: GatewayKeyName; readonly sessions: GatewayKeyName }> =
        [];
      const gatewayKeys = {
        nameFor: () => Effect.succeed("user" as const),
        choiceOf: (_instanceId: ProviderInstanceId, name: GatewayKeyName) =>
          Effect.sync(() =>
            name === "own" || !isReadable
              ? ({ name: "own" } as const)
              : { name, url: "https://gateway.test", key: Redacted.make("their-key") },
          ),
      };
      const harness = makeLocalCommandHarness({
        text: "Go on",
        createdBy: "agent",
        delegatedFrom: true,
        gatewayKeys,
        launches: {
          accepted: () => Effect.void,
          finish: () => Effect.void,
          acquire: (_instanceId, _parent, _attemptId, { readGatewayKey }) =>
            Effect.gen(function* () {
              let granted = yield* readGatewayKey!;
              isReadable = false;
              return {
                valid: (sessions: GatewayKeyName) =>
                  Effect.sync(() => {
                    asked.push({ granted, sessions });
                    return sessions === granted;
                  }),
                retry: Effect.map(readGatewayKey!, (name) => void (granted = name)),
              };
            }),
        },
      });
      harness.resolveRuntimePolicy.mockImplementation((input) =>
        Effect.map(
          RuntimePolicy.sessionsGatewayKey(gatewayKeys, input),
          (key) => ({ cwd: "/tmp/feature", runtimeMode: "full-access", ...key }) as never,
        ),
      );
      yield* Effect.gen(function* () {
        const { start } = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const run = harness.projection().runs.at(-1)!;
        yield* start({
          threadId: run.threadId,
          runId: run.id,
          launchSlot: { capacity: 1, release: Effect.void },
        });
      }).pipe(Effect.provide(harness.layerStarting), Effect.exit);
      expect(asked).toEqual([
        { granted: "user", sessions: "own" },
        { granted: "own", sessions: "own" },
      ]);
      expect(harness.projection().runs.at(-1)?.gatewayKey).toBe("own");
      expect(harness.open).toHaveBeenCalledTimes(1);
    }),
);

effectIt.effect("a start whose key is gone before its session opens chooses anew", () =>
  Effect.gen(function* () {
    let isReadable = true;
    const checkedFor: Array<GatewayKeyName | undefined> = [];
    const gatewayKeys = {
      nameFor: () => Effect.succeed("user" as const),
      choiceOf: (_instanceId: ProviderInstanceId, name: GatewayKeyName) =>
        Effect.sync(() =>
          name === "own" || !isReadable
            ? ({ name: "own" } as const)
            : { name, url: "https://gateway.test", key: Redacted.make("their-key") },
        ),
    };
    const harness = makeLocalCommandHarness({
      text: "Go on",
      gatewayKeys,
      launches: {
        accepted: () => Effect.void,
        finish: () => Effect.void,
        isBudgetClosed: (_instanceId, _model, gatewayKey) =>
          Effect.sync(() => checkedFor.push(gatewayKey)).pipe(Effect.as(false)),
      },
    });
    harness.resolveRuntimePolicy.mockImplementation((input) => {
      isReadable = false;
      return Effect.map(
        RuntimePolicy.sessionsGatewayKey(gatewayKeys, input),
        (key) => ({ cwd: "/tmp/feature", runtimeMode: "full-access", ...key }) as never,
      );
    });
    yield* Effect.gen(function* () {
      const { start } = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
      const run = harness.projection().runs.at(-1)!;
      yield* start({
        threadId: run.threadId,
        runId: run.id,
        launchSlot: { capacity: 1, release: Effect.void },
      });
    }).pipe(Effect.provide(harness.layerStarting), Effect.exit);
    expect(checkedFor).toEqual(["user", "own"]);
    expect(harness.projection().runs.at(-1)?.gatewayKey).toBe("own");
    expect(harness.open).toHaveBeenCalledTimes(1);
  }),
);

effectIt.effect(
  "a waiting start ends with the reason once its model is out, and isn't retried",
  () =>
    Effect.gen(function* () {
      const refused = new DelegateLaunches.DelegateStartRefused({
        outage: {
          kind: "no_usable_login",
          model: "gpt-5.4",
          since: "2026-09-04T11:30:00.000Z",
          message: "auth_unavailable: no auth available (providers=codex, model=gpt-5.4)",
          vendors: ["Codex"],
        },
      });
      const harness = makeLocalCommandHarness({
        text: "Go on",
        createdBy: "agent",
        delegatedFrom: true,
        launches: { finish: () => Effect.void, acquire: () => Effect.fail(refused) },
      });
      yield* Effect.gen(function* () {
        const { start } = yield* ProviderTurnStart.ProviderTurnStartServiceV2;
        const run = harness.projection().runs.at(-1)!;
        yield* start({
          threadId: run.threadId,
          runId: run.id,
          willRetry: true,
          launchSlot: { capacity: 1, release: Effect.void },
        });
      }).pipe(Effect.provide(harness.layerStarting));

      expect(harness.projection().runs.at(-1)?.status).toBe("failed");
      expect(harness.projection().turnItems.at(-1)).toMatchObject({
        type: "error",
        failure: {
          outage: "no_usable_login",
          message:
            "This start was still waiting when its model went out. gpt-5.4 on provider instance codex-personal can't run since 2026-09-04 11:30 UTC: no Codex login can serve it, and the endpoint doesn't say why. It said: auth_unavailable: no auth available (providers=codex, model=gpt-5.4). When it can run again isn't known. T3 Code won't start it later by itself.",
        },
      });
      expect(harness.open).not.toHaveBeenCalled();
    }),
);

effectIt.effect.each([
  { live: "the same session", handoffs: 0 },
  { live: "another session", handoffs: 1 },
  { live: "no session", handoffs: 1 },
])("hands a sandbox turn T3's context unless it goes on in $live", ({ live, handoffs }) =>
  Effect.gen(function* () {
    const store = yield* ComputeStore;
    // It stepped back for the message of this turn, and its own turn is still to come.
    const waitingRunId = RunId.make("waiting-run");
    const said = (runId: RunId) => ({ id: runId, type: "user_message", runId, attachments: [] });
    const harness = makeLocalCommandHarness({
      text: "Go on",
      history: ["previous-failed-run", waitingRunId].map((id) => said(RunId.make(id)) as never),
      previousTurn: { runStatus: "completed", turnStatus: "completed" },
      computeStore: Layer.succeed(ComputeStore, store),
    });
    const binding = sandboxBinding(harness.projection().thread.id);
    const { workspaceId, target, roots, threadId } = binding;
    yield* store.workspaces.insert({
      workspaceId,
      target,
      roots,
      revision: 1,
      snapshotDigest: null,
    });
    yield* store.bindings.insert({ threadId, revision: 1, binding });
    const projection = harness.projection();
    harness.setProjection({
      ...projection,
      runs: projection.runs.flatMap((run) =>
        run.ordinal === 1
          ? [
              { ...run, startedAt: run.requestedAt },
              { ...run, id: waitingRunId, ordinal: 2, status: "queued" as const },
            ]
          : [{ ...run, ordinal: 3, startedAt: run.requestedAt }],
      ),
    });
    const compute = { binding, grants: [], instructions: "", skillIndex: "" };
    harness.resolveRuntimePolicy.mockReturnValue(
      Effect.succeed({ cwd: null, runtimeMode: "full-access", compute } as never),
    );
    const opened = yield* harness.open();
    harness.open.mockReturnValue(Effect.succeed(opened));
    harness.get.mockReturnValue(
      Effect.succeed(
        live === "no session"
          ? Option.none()
          : Option.some(live === "the same session" ? opened : ({} as never)),
      ),
    );

    // The harness stops at the first handoff, so only a turn without one gets to run.
    yield* Effect.exit(harness.start);

    expect(harness.prepareProviderHandoff).toHaveBeenCalledTimes(handoffs);
    expect(harness.startRootRun).toHaveBeenCalledTimes(1 - handoffs);
    for (const [handoff] of harness.prepareProviderHandoff.mock.calls) {
      expect(handoff.items.map(({ id }) => id)).toEqual(["previous-failed-run"]);
      expect(handoff.coveredRunOrdinals).toEqual({ from: 1, to: 1 });
    }
  }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([{ to: "a sandbox" }, { to: "this machine" }])(
  "takes a thread that moved to $to out of the session it had",
  ({ to }) =>
    Effect.gen(function* () {
      const store = yield* ComputeStore;
      const harness = makeLocalCommandHarness({
        text: "Go on",
        promptedTurn: true,
        previousTurn: { runStatus: "completed", turnStatus: "completed" },
        computeStore: Layer.succeed(ComputeStore, store),
      });
      const projection = harness.projection();
      const threadId = projection.thread.id;
      const [earlier, run] = projection.runs;
      const { derive } = IdAllocator;
      const shared = derive.providerSession(run!);
      const own = derive.sandboxSession({ ...run!, threadId });
      const [from, into] = to === "a sandbox" ? [shared, own] : [own, shared];
      harness.setProjection({
        ...projection,
        providerThreads: projection.providerThreads.map((thread) => ({
          ...thread,
          providerSessionId: from,
          nativeThreadRef: {
            driver: thread.driver,
            nativeId: "native",
            strength: "strong" as const,
          },
          nativeMetadata: { itemIdentityVersion: 2 as const },
          pendingBackgroundTasks: [
            { taskId: "server", kind: "command", description: "vp run dev" },
          ],
        })),
        runs: [{ ...earlier!, startedAt: earlier!.requestedAt }, run!],
        providerSessions: [{ id: into } as (typeof projection.providerSessions)[number]],
      });
      if (to === "a sandbox") {
        const binding = sandboxBinding(threadId);
        const { workspaceId, target, roots } = binding;
        const workspace = { workspaceId, target, roots, revision: 1, snapshotDigest: null };
        yield* store.workspaces.insert(workspace);
        yield* store.bindings.insert({ threadId, revision: 1, binding });
        const compute = { binding, grants: [], instructions: "", skillIndex: "" };
        harness.resolveRuntimePolicy.mockReturnValue(
          Effect.succeed({ cwd: null, runtimeMode: "full-access", compute } as never),
        );
      }

      yield* Effect.exit(harness.start);

      expect(harness.detach.mock.calls.map(([call]) => call.providerSessionId)).toEqual([from]);
      expect(harness.open.mock.calls).toMatchObject([[{ providerSessionId: into }]]);
      const ended = harness.events.filter(({ type }) => type === "run.background-work-cancelled");
      const work = [{ label: "vp run dev (id server)", moved: true }];
      expect(ended).toMatchObject(
        to === "a sandbox"
          ? [{ runId: earlier!.id, payload: { restartCancelledBackgroundWork: work } }]
          : [],
      );
      // A sandbox session starts with an empty profile, so it has nothing to resume.
      const [asked] = harness.open.mock.lastCall as unknown as [object];
      expect(Object.keys(asked).filter((key) => /^(resume|initial)/.test(key))).toEqual(
        to === "a sandbox"
          ? []
          : ["resumeFromSession", "initialNativeThreadId", "initialProviderItemIdentityVersion"],
      );
      const [stored] = harness.projection().providerThreads;
      expect(stored?.providerSessionId).toBe(into);
    }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([{ forSandbox: true }, { forSandbox: false }])(
  "starts on this machine after a return meanwhile, unless it was for the sandbox: $forSandbox",
  ({ forSandbox }) =>
    Effect.gen(function* () {
      const harness = yield* sandboxHarness({});
      const store = yield* ComputeStore;
      const sandboxed = harness.projection();
      const threadId = sandboxed.thread.id;
      harness.resolveRuntimePolicy.mockImplementationOnce(() =>
        Effect.gen(function* () {
          const row = yield* store.bindings.get(threadId);
          yield* store.bindings.replace({ threadId, revision: 2, binding: null }, row!.version);
          if (forSandbox)
            harness.setProjection({
              ...sandboxed,
              runs: sandboxed.runs.map((run) => ({ ...run, forSandbox })),
            });
          return { cwd: "/tmp", runtimeMode: "full-access" } as never;
        }).pipe(Effect.orDie),
      );
      harness.resolveRuntimePolicy.mockReturnValue(
        Effect.succeed({ cwd: "/tmp", runtimeMode: "full-access" } as never),
      );

      yield* Effect.exit(harness.start);

      const { turnItems } = harness.projection();
      expect(harness.open.mock.calls).toMatchObject(
        forSandbox ? [] : [[{ runtimePolicy: { cwd: "/tmp" } }]],
      );
      const failure = turnItems.find((item) => item.type === "error");
      expect(failure?.type === "error" && failure.failure.class).toBe(
        forSandbox && "validation_error",
      );
    }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([{ last: "a sandbox" }, { last: "this machine" }])(
  "tells the agent once that its thread left the sandbox, when its last turn was in $last",
  ({ last }) =>
    Effect.gen(function* () {
      const store = yield* ComputeStore;
      const harness = makeLocalCommandHarness({
        text: "Go on",
        promptedTurn: true,
        previousTurn: { runStatus: "completed", turnStatus: "completed" },
        computeStore: Layer.succeed(ComputeStore, store),
      });
      const projection = harness.projection();
      const [run] = projection.runs;
      const [attempt] = projection.attempts;
      const [turn] = projection.providerTurns;
      const earlier = {
        run: { ...run!, id: RunId.make("earlier"), ordinal: 0 },
        attempt: { ...attempt!, id: RunAttemptId.make("earlier"), runId: RunId.make("earlier") },
      };
      if (last === "this machine")
        harness.setProjection({
          ...projection,
          runs: [earlier.run, ...projection.runs],
          attempts: [earlier.attempt, ...projection.attempts],
          providerTurns: [
            { ...turn!, id: ProviderTurnId.make("earlier"), runAttemptId: earlier.attempt.id },
            ...projection.providerTurns,
          ],
        });
      const binding = sandboxBinding(projection.thread.id);
      const { workspaceId, target, roots } = binding;
      const workspace = { workspaceId, target, roots, revision: 1, snapshotDigest: null };
      yield* store.workspaces.insert(workspace);
      yield* admitRun(store, {
        attempt: last === "a sandbox" ? attempt! : earlier.attempt,
        binding,
        context: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        runtime: {
          adapterVersion: "1",
          driver: run!.providerInstanceId as never,
          instanceId: run!.providerInstanceId,
          harnessVersion: "1",
        },
        startedAtMs: 1,
      });

      yield* harness.start;

      const prompt = harness.startTurn.mock.calls[0]?.[0].message.text ?? "";
      expect(prompt).toContain("Go on");
      if (last === "this machine") return expect(prompt).not.toContain("sandbox");
      expect(prompt).toContain("Workshop now, in /");
      expect(prompt).toContain("already brought to the branch t3/parser");
    }).pipe(Effect.provide(layerEmptyStore)),
);

const reportFile = (id: string): ChatAttachment => ({
  type: "file",
  id,
  name: `${id}.csv`,
  mimeType: "text/csv",
  sizeBytes: 3,
});

const sandboxHarness = Effect.fn(function* (
  input: Pick<
    Parameters<typeof makeLocalCommandHarness>[0],
    "attach" | "attachments" | "history" | "previousTurn"
  >,
) {
  const store = yield* ComputeStore;
  const harness = makeLocalCommandHarness({
    text: "Look",
    promptedTurn: true,
    computeStore: Layer.succeed(ComputeStore, store),
    ...input,
  });
  const binding = sandboxBinding(harness.projection().thread.id);
  const { workspaceId, target, roots, threadId } = binding;
  const workspace = { workspaceId, target, roots, revision: 1, snapshotDigest: null };
  yield* store.workspaces.insert(workspace);
  yield* store.bindings.insert({ threadId, revision: 1, binding });
  const compute = { binding, grants: [], instructions: "", skillIndex: "" };
  harness.resolveRuntimePolicy.mockReturnValue(
    Effect.succeed({ cwd: null, runtimeMode: "full-access", compute } as never),
  );
  return harness;
});

effectIt.effect("fails a message whose file can't be put in the sandbox, and says why", () =>
  Effect.gen(function* () {
    const harness = yield* sandboxHarness({
      attachments: [reportFile("small"), reportFile("large")],
      attach: (_, { attachment }) =>
        attachment.id === "large" ? Effect.fail(failure("no_capacity", "quota")) : Effect.void,
    });

    yield* harness.start;

    expect(harness.open).not.toHaveBeenCalled();
    const item = harness.projection().turnItems.at(-1);
    expect(item?.type === "error" && item.failure.message).toContain("no room for “large.csv”");
  }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect("puts the thread's earlier files in a new sandbox and names those it has", () =>
  Effect.gen(function* () {
    const earlier = [reportFile("kept"), reportFile("lost")];
    const harness = yield* sandboxHarness({
      history: [{ type: "user_message", runId: null, attachments: earlier } as never],
      attach: (_, { attachment }) =>
        attachment.id === "lost" ? Effect.fail(failure("not_found", "digest")) : Effect.void,
    });

    yield* harness.start;

    const prompt = harness.startTurn.mock.calls[0]?.[0].message.text ?? "";
    expect(prompt).toContain('"kept.csv" is saved at: /opt/t3-compute/attachments/kept.csv');
    expect(prompt).not.toContain("lost.csv");
  }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([
  { named: "its message", told: true },
  { named: "a message that never got to the agent", told: true },
  { named: "a message the agent got", told: false },
])(
  "tells the agent in the sandbox that its files are an earlier run's, named by $named: $told",
  ({ named, told }) =>
    Effect.gen(function* () {
      const harness = yield* sandboxHarness(
        named === "its message"
          ? {}
          : { previousTurn: { runStatus: "interrupted", turnStatus: "interrupted" } },
      );
      const projection = harness.projection();
      const run = projection.runs[0]!;
      const fromRun = { threadId: ThreadId.make("source"), runId: RunId.make("source") };
      const messageId =
        named === "its message" ? run.userMessageId : MessageId.make("earlier-message");
      const asked = { type: "user_message", runId: run.id, messageId, fromRun };
      harness.setProjection({
        ...projection,
        ...(named === "a message that never got to the agent" && { providerTurns: [] }),
        turnItems: [...projection.turnItems, { ...asked, attachments: [] } as never],
      });

      yield* harness.start;

      const prompt = harness.startTurn.mock.calls[0]?.[0].message.text ?? "";
      expect(prompt).toContain("Look");
      expect(prompt.includes("\n\n(This thread starts from an earlier run.")).toBe(told);
      expect(harness.projection().messages.map(({ text }) => text)).toEqual(["Look"]);
    }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([
  "admitted",
  "denied",
  "ended",
  "silent",
  "silent again after a moment",
  "given up after a moment",
  "ended after its wait",
  "the second lost, and an agent writes",
] as const)(
  "records a sandbox run before a session opens, unless it waits for a new one: %s",
  (outcome) =>
    Effect.gen(function* () {
      const store = yield* ComputeStore;
      const lostAgain = outcome === "the second lost, and an agent writes";
      const silent = outcome.startsWith("silent");
      const givenUp = outcome === "given up after a moment";
      const refused = outcome === "ended after its wait";
      const waits = outcome === "ended" || silent || givenUp || lostAgain;
      const harness = makeLocalCommandHarness({
        text: "Ship it",
        promptedTurn: true,
        computeStore: Layer.succeed(ComputeStore, store),
        ...((outcome === "ended" || refused) && { sandboxStatus: { continues: true } }),
        ...(givenUp && {
          sandboxStatus: { continues: true, ended: { reason: "gone", silentSinceMs: 1 } },
        }),
        ...(lostAgain && {
          createdBy: "agent",
          sandboxStatus: { continues: true, ended: { reason: "gone", again: true } },
        }),
        ...(silent && {
          sandboxStatus: { connection: "unreachable", continuesIfSilent: true },
        }),
      });
      const { id: threadId, projectId } = harness.projection().thread;
      if (outcome.includes("after")) {
        const projection = harness.projection();
        const run = projection.runs.at(-1)!;
        const now = yield* DateTime.now;
        const item = workspacePreparationItem({ driver: "codex" as never, run, ordinal: 2, now });
        harness.setProjection({
          ...projection,
          turnItems: [...projection.turnItems, { ...item, status: "completed" }],
        });
      }
      const binding = sandboxBinding(threadId);
      const { workspaceId, target, roots } = binding;
      const workspace = { workspaceId, target, roots, revision: 1, snapshotDigest: null };
      yield* store.workspaces.insert(workspace);
      yield* store.bindings.insert({ threadId, revision: 1, binding });
      const compute = { binding, grants: [], instructions: "", skillIndex: "" };
      harness.resolveRuntimePolicy.mockReturnValue(
        outcome === "admitted"
          ? Effect.succeed({ cwd: "/work", runtimeMode: "full-access", compute } as never)
          : (Effect.fail(
              new RuntimePolicy.RuntimePolicyResolveError({
                projectId,
                providerInstanceId: harness.newInstanceId,
                computeFailure: "Sandbox unavailable",
                computeCode: silent || givenUp ? "unavailable" : "denied",
              }),
            ) as never),
      );
      const record = store.runs
        .get(harness.attemptId)
        .pipe(Effect.map((row) => row?.value.outcome ?? null));
      let atOpen: string | null = null;
      const open = harness.open.getMockImplementation();
      harness.open.mockImplementation(
        () =>
          Effect.andThen(
            Effect.map(record, (value) => (atOpen = value)),
            open?.() ?? Effect.void,
          ) as never,
      );

      yield* harness.start;

      expect(yield* record).toBe(waits ? null : refused ? "denied" : outcome);
      const [run] = harness.projection().runs.slice(-1);
      expect(run?.status === "preparing" && run.continuesSandbox).toBe(waits);
      expect(run?.inSandbox).toBe(waits ? undefined : true);
      expect(atOpen).toBe(outcome === "admitted" ? "admitted" : null);
    }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([
  [
    "the commits it brought",
    "worktree",
    { branch: "t3/parser", start: { commit: "a".repeat(40), branch: "release" } },
    { baseRef: "t3/parser~0", mergesInto: "release" },
  ],
  [
    "the commit of its sandbox",
    "worktree",
    { start: { commit: "a".repeat(40), branch: "release" } },
    { baseRef: "a".repeat(40), mergesInto: "release" },
  ],
  [
    "a detached commit",
    "worktree",
    { start: { commit: "a".repeat(40) } },
    { baseRef: "a".repeat(40) },
  ],
  ["no worktree", "local", { branch: "t3/parser" }, null],
] as const)(
  "a thread that left its sandbox starts from %s where new threads start in: %s",
  ([, defaultThreadEnvMode, left, base]) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Go on with the parser",
        promptedTurn: true,
        settings: { defaultThreadEnvMode, newWorktreesStartFromOrigin: true },
        returned: () =>
          Effect.succeed({
            machine: "Workshop",
            ...left,
            switched: { name: "Workshop", sinceMs: 0 },
          }),
      });
      yield* harness.start;
      const [run] = harness.projection().runs.slice(-1);
      expect(run?.place).toBeUndefined();
      if (base === null) {
        expect(run?.status).not.toBe("preparing");
        expect(harness.open).toHaveBeenCalled();
      } else {
        expect(run?.status).toBe("preparing");
        expect(run?.workspacePreparation).toEqual({
          type: "worktree",
          startFromOrigin: false,
          ...base,
        });
        expect(harness.open).not.toHaveBeenCalled();
      }
    }).pipe(Effect.provide(layerEmptyStore)),
);

effectIt.effect.each([true, false])(
  "asks for an inline reply to a review comment only while agents can send one: %s",
  (agentReviewNotesEnabled) =>
    Effect.gen(function* () {
      const harness = makeLocalCommandHarness({
        text: "Look at [client.ts +21](t3-context://v1/review-comment/ctx_retry)",
        promptedTurn: true,
        agentReviewNotesEnabled,
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "review-comment",
              contextId: ComposerContextId.make("ctx_retry"),
              label: "client.ts +21",
              sectionId: "turn:run-1",
              sectionTitle: "Turn 1",
              filePath: "src/client.ts",
              startIndex: 0,
              endIndex: 0,
              rangeLabel: "+21",
              text: "Only retry GETs.",
              diff: "@@ -21,1 +21,1 @@\n-  retries = 0,\n+  retries = 3,",
            },
          ],
        },
      });

      yield* harness.start;

      const prompt = harness.startTurn.mock.calls[0]?.[0].message.text ?? "";
      expect(prompt).toContain("Only retry GETs.");
      expect(prompt.includes("reply_to_review_comment")).toBe(agentReviewNotesEnabled);
    }),
);
