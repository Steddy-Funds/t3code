import { expect, it } from "@effect/vitest";
import {
  ComposerContextId,
  EnvironmentId,
  IsoDateTime,
  MailId,
  MessageId,
  NodeId,
  type MessageSignature,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  OrchestratorMcpThreadReadResult,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  SECRET_REQUEST_UNSAVED_NOTE,
  Signer,
  ThreadId,
  type ThreadPullRequestLink,
  TurnItemId,
} from "@t3tools/contracts";
import {
  approvalFeedbackMessageId,
  approvalMessageId,
  approvalRequestAnswerValue,
  asyncAnswerMessageId,
  userInputRequestAnswerValue,
} from "@t3tools/shared/questionAnswers";
import { canonicalAnswerSha256 } from "@t3tools/shared/signedText";
import { generateThrowawayKey } from "@t3tools/shared/signatureVerify.testkit";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { screenerChatOf } from "../mailbox/mailScreenerChat.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Identity from "../identity/index.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const encodeThreadRead = Schema.encodeEffect(OrchestratorMcpThreadReadResult);
const environmentId = EnvironmentId.make("environment-mcp-orchestrator-detail");
const environmentDescriptor = descriptorOf(environmentId, "MCP activity test");
const projectId = ProjectId.make("project-mcp-orchestrator-detail");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-parent");
const childThreadId = ThreadId.make("thread-mcp-orchestrator-child");
const activeRunId = RunId.make("run-mcp-active");
const cancelledRunId = RunId.make("run-mcp-cancelled");
const taskId = NodeId.make("node-mcp-task-1");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const customCodexInstanceId = ProviderInstanceId.make("codex-custom-workspace");
const parentInstanceId = ProviderInstanceId.make("codex");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const emptyDispatchResult: Orchestrator.OrchestratorV2DispatchResult = {
  sequence: 1,
  storedEvents: [],
};

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-activity-test-",
  name: "mcp-activity-test",
  environmentDescriptor,
});

const layerService = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagementService.ThreadManagementService,
        Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
          ThreadManagementService.ThreadManagementService.of({
            ...real,
            ...threads,
          }),
        ),
      ),
    ),
  );

function makeShell(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectId?: ProjectId;
  readonly creationSource?: OrchestrationV2ThreadShell["creationSource"];
  readonly lineage?: OrchestrationV2ThreadShell["lineage"];
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink>;
  readonly status?: OrchestrationV2ThreadShell["status"];
  readonly activeRunId?: RunId | null;
}): OrchestrationV2ThreadShell {
  return {
    ...liveThreadShell(input.threadId, {
      activeRunId: input.activeRunId ?? null,
    }),
    projectId: input.projectId ?? projectId,
    title: input.title,
    createdBy: "user",
    creationSource: input.creationSource ?? "mcp",
    providerInstanceId: parentInstanceId,
    modelSelection: {
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: input.lineage ?? {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    status: input.status ?? "running",
    latestRunId: null,
    ...(input.pullRequests === undefined ? {} : { pullRequests: input.pullRequests }),
    archivedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeProjection(
  shell: OrchestrationV2ThreadShell,
  overrides: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  return {
    ...idleThreadProjection(shell),
    ...overrides,
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeRun(input: {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly threadId?: ThreadId;
  readonly rootNodeId?: NodeId | null;
  readonly activeAttemptId?: RunAttemptId | null;
}): OrchestrationV2Run {
  return {
    id: input.id,
    threadId: input.threadId ?? parentThreadId,
    ordinal: input.ordinal,
    status: input.status,
    modelSelection: {
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: parentInstanceId,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${input.id}`),
    rootNodeId: input.rootNodeId ?? null,
    activeAttemptId: input.activeAttemptId ?? null,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeTimelineRow(input: {
  readonly position: number;
  readonly visibility: "local" | "inherited";
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly runId: RunId;
  readonly title: string | null;
  readonly content:
    | string
    | { readonly input: string; readonly output: string }
    | { readonly messageId: MessageId; readonly text: string };
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: input.visibility,
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      ...(typeof input.content === "string"
        ? { type: "reasoning" as const, text: input.content, streaming: false }
        : "input" in input.content
          ? { type: "command_execution" as const, ...input.content }
          : {
              type: "user_message" as const,
              createdBy: "user" as const,
              creationSource: "web" as const,
              inputIntent: "turn_start" as const,
              attachments: [],
              ...input.content,
            }),
      status: "completed",
      title: input.title,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeDynamicToolTimelineRow(input: {
  readonly position: number;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly runId: RunId;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly toolOutput: unknown;
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: "local",
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: input.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      type: "dynamic_tool",
      status: "completed",
      title: null,
      toolName: input.toolName,
      input: input.toolInput,
      output: input.toolOutput,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeAssistantMessageTimelineRow(input: {
  readonly position: number;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly messageId: MessageId;
  readonly text: string;
}): OrchestrationV2ThreadProjection["visibleTurnItems"][number] {
  return {
    position: input.position,
    visibility: "inherited",
    sourceThreadId: input.sourceThreadId,
    sourceItemId: input.sourceItemId,
    item: {
      id: input.sourceItemId,
      threadId: input.sourceThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.position,
      type: "assistant_message",
      messageId: input.messageId,
      status: "completed",
      title: null,
      text: input.text,
      streaming: false,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function makeSecretRequestItem(input: {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly secretStatus: "pending" | "saved" | "declined" | "cancelled";
}): OrchestrationV2TurnItem {
  return {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: taskId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "secret_request",
    status: input.secretStatus === "pending" ? "pending" : "completed",
    title: null,
    label: "Secret",
    reason: "Test",
    secretStatus: input.secretStatus,
    startedAt: now,
    completedAt: input.secretStatus === "pending" ? null : now,
    updatedAt: now,
  };
}

function makeSendResult(
  input: ThreadManagementService.ThreadManagementSendInput,
  runId: RunId,
): ThreadManagementService.ThreadManagementSendResult {
  return {
    dispatch: emptyDispatchResult,
    message: {
      id: input.messageId,
      threadId: input.threadId,
      runId,
      nodeId: null,
      createdBy: "agent",
      creationSource: "mcp",
      role: "user",
      text: input.text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
    run: makeRun({ id: runId, threadId: input.threadId, ordinal: 1, status: "queued" }),
    turnItem: null,
    delivery: "started",
  };
}

function makeShellSnapshot(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): OrchestrationV2ShellSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    threads,
    archivedThreads: [],
    projects: [],
  };
}

it.layer(layerBase)("OrchestratorMcpService activity", (it) => {
  it.effect(
    "readThread preserves caller access errors and matches shell status and latestRunId",
    () =>
      Effect.gen(function* () {
        let callerUnavailable = false;
        let shellState: Pick<
          OrchestrationV2ThreadShell,
          "status" | "latestRunId" | "activeRunId" | "activityRunStatus"
        > = {
          status: "running",
          latestRunId: activeRunId,
          activeRunId,
          activityRunStatus: "running",
        };
        const earlierRunId = RunId.make("run-mcp-earlier");
        let pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"] = [
          {
            taskId: "task-subagent",
            runId: earlierRunId,
            kind: "subagent",
            parentTaskId: "task-parent",
            providerInstanceId: parentInstanceId,
            childThreadId,
          },
          { taskId: "legacy", kind: "command" },
        ];
        const pullRequestLink = (
          number: number,
          state: "open" | "merged",
          watched: boolean,
        ): ThreadPullRequestLink => ({
          host: "github.com",
          repository: "acme/web",
          number,
          url: `https://github.com/acme/web/pull/${number}`,
          source: "agent",
          linkedAt: `2026-08-04T11:0${number}:00.000Z`,
          snapshot: {
            state,
            title: `PR #${number}`,
            headBranch: `feat/pr-${number}`,
            baseBranch: "main",
            isDraft: false,
            updatedAt: `2026-08-04T11:0${number}:00.000Z`,
            syncedAt: `2026-08-04T11:0${number}:00.000Z`,
          },
          stack: null,
          ...(watched
            ? {
                watch: {
                  startedAt: "2026-08-04T11:30:00.000Z",
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  remarksThrough: "2026-08-04T11:30:00.000Z",
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                },
              }
            : {}),
        });
        const baseParentShell = makeShell({
          threadId: parentThreadId,
          title: "Parent",
          pullRequests: [
            pullRequestLink(1, "merged", false),
            pullRequestLink(2, "open", true),
            ...[3, 4, 5, 6, 7, 8].map((number) => pullRequestLink(number, "open", false)),
          ],
        });
        let currentRuns: ReadonlyArray<OrchestrationV2Run> = [
          makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
          makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
        ];
        const currentProjection = () => makeProjection(baseParentShell, { runs: currentRuns });

        const layer = layerService({
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
          getThreadRecords: (threadId) =>
            callerUnavailable
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause: "Caller unavailable",
                  }),
                )
              : threadId === parentThreadId
                ? Effect.sync(currentProjection)
                : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) =>
            callerUnavailable
              ? Effect.die("A failed caller read must not reach the target")
              : Effect.succeed(
                  threadId === parentThreadId
                    ? {
                        ...baseParentShell,
                        ...shellState,
                        pinnedAt: now,
                        blockedOnThreadWait: true,
                        pendingBackgroundTasks,
                      }
                    : null,
                ),
          getProjectThreadRecords: (input) =>
            input.threadId === parentThreadId
              ? Effect.sync(currentProjection)
              : Effect.die(`unexpected thread ${input.threadId}`),
          getRunCount: () => Effect.sync(() => currentRuns.length),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(result.thread.status).toBe("running");
          expect(result.thread.latestRunId).toBe(activeRunId);
          expect(result.thread.activeRunId).toBe(activeRunId);
          expect(result.recentRuns.map((run) => run.ordinal)).toEqual([2]);
          expect(result.thread.pinned).toBe(true);
          expect(result.thread.blockedOnThreadWait).toBe(true);
          const encoded = yield* encodeThreadRead(result);
          expect(encoded.thread.pendingBackgroundTasks).toEqual([
            { taskId: "task-subagent", runId: earlierRunId, kind: "subagent", childThreadId },
            { taskId: "legacy", kind: "command" },
          ]);
          // Every page read must not repeat each linked PR, and an open PR shows whether it is watched.
          // A thread with many open PRs previews a few, watched first, then newest.
          const listed = result.thread.pullRequests ?? [];
          expect(listed.map((link) => link.number)).toEqual([2, 8, 7, 6, 5]);
          expect(result.thread.openPullRequestCount).toBe(7);
          expect(listed.find((link) => link.number === 2)).toMatchObject({
            watching: true,
            watchStartedAt: "2026-08-04T11:30:00.000Z",
          });
          const laterPage = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            afterPosition: 0,
          });
          expect(laterPage.thread.pullRequests).toBeUndefined();
          expect(laterPage.thread.pullRequestCount).toBe(8);
          // A read from past the tail is the newest page, which a linked environment asks for.
          const newestPage = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            beforePosition: Number.MAX_SAFE_INTEGER,
          });
          expect(newestPage.thread.pullRequests?.map((link) => link.number)).toEqual([
            2, 8, 7, 6, 5,
          ]);

          currentRuns = [
            makeRun({ id: activeRunId, ordinal: 1, status: "waiting" }),
            makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
          ];
          shellState = {
            status: "waiting",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: "waiting",
          };
          const waitingRun = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(waitingRun.thread.status).toBe("waiting");
          expect(waitingRun.thread.latestRunId).toBe(activeRunId);
          expect(waitingRun.thread.activeRunId).toBe(activeRunId);

          currentRuns = [
            makeRun({ id: activeRunId, ordinal: 1, status: "completed" }),
            makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
          ];
          shellState = {
            status: "completed",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: null,
          };
          const awaiting = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(awaiting.thread.status).toBe("waiting");
          expect(awaiting.thread.latestRunId).toBe(activeRunId);

          currentRuns = [makeRun({ id: activeRunId, ordinal: 1, status: "failed" })];
          shellState = {
            status: "failed",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: null,
          };
          const failed = yield* service.readThread(makeScope(), { threadId: parentThreadId });
          expect(failed.thread.status).toBe("failed");

          currentRuns = [makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" })];
          shellState = {
            status: "completed",
            latestRunId: activeRunId,
            activeRunId: null,
            activityRunStatus: null,
          };
          // An unawaited command (a dev server) does not hold the thread once its turn ends.
          pendingBackgroundTasks = [{ taskId: "dev-server", kind: "command" }];
          const released = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            runLimit: 1,
          });
          expect(released.thread.status).toBe("completed");
          expect(released.thread.latestRunId).toBe(activeRunId);

          callerUnavailable = true;
          const denied = yield* service
            .readThread({ ...makeScope(), capabilities: new Set() }, { threadId: parentThreadId })
            .pipe(Effect.flip);
          expect(denied.code).toBe("capability_denied");
          const missingCaller = yield* service
            .readThread(makeScope(), { threadId: parentThreadId })
            .pipe(Effect.flip);
          expect(missingCaller.code).toBe("orchestration_error");
          expect(missingCaller.message).toContain(`Unable to read thread ${parentThreadId}:`);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("readThread preserves emoji and pages the user reply before quoted excerpts", () =>
    Effect.gen(function* () {
      const replyId = TurnItemId.make("reply");
      const quotes = ["春", "夏", "秋"].map((season) => {
        const text = season.repeat(200);
        return serializeAssistantCitation({
          version: 1,
          environmentId,
          threadId: parentThreadId,
          messageId: MessageId.make(`answer-${season}`),
          text,
          start: 0,
          end: text.length,
          prefix: "",
          suffix: "",
        });
      });
      const reply = `読む順番は${quotes.join("、")}です。冬も追加してください。`;
      const text = "a😀bc";
      const itemId = TurnItemId.make("turn-item-mcp-reasoning");
      const webhookToolItemId = TurnItemId.make("turn-item-mcp-webhook-tool");
      const webhookToken = "wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY1234";
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = makeProjection(shell, {
        runs: [
          ...Array.from({ length: 5 }, (_, index) =>
            makeRun({
              id: RunId.make(`run-mcp-compact-${index + 1}`),
              ordinal: index + 1,
              status: "completed",
            }),
          ),
          makeRun({ id: activeRunId, ordinal: 6, status: "running" }),
        ],
      });
      const rows: ReadonlyArray<OrchestrationV2ThreadProjection["visibleTurnItems"][number]> = [
        makeTimelineRow({
          position: 0,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: itemId,
          runId: activeRunId,
          title: null,
          content: text,
        }),
        ...Array.from({ length: 11 }, (_, index) =>
          makeTimelineRow({
            position: index + 1,
            visibility: "local",
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make(`turn-item-mcp-${index}`),
            runId: activeRunId,
            title: null,
            content: "x".repeat(600),
          }),
        ),
        makeDynamicToolTimelineRow({
          position: 12,
          sourceThreadId: parentThreadId,
          sourceItemId: webhookToolItemId,
          runId: activeRunId,
          toolName: "schedule_task",
          toolInput: {
            prompt: "Triage {{body.action}}",
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "",
                secret: "s3",
              },
            },
          },
          toolOutput: {
            webhookUrl: `https://relay.test/v1/hooks/0123456789abcdef/task-1/${webhookToken}`,
            path: `/api/hooks/task-1/${webhookToken}`,
            escaped: "/api/hooks/task-2/example".replaceAll("/", "\\/"),
            encoded: "/api/hooks/task-3/%41bc%44?test=1",
          },
        }),
        makeTimelineRow({
          position: 13,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: replyId,
          runId: activeRunId,
          title: null,
          content: { messageId: MessageId.make("reply"), text: reply },
        }),
      ];

      const layer = layerService({
        getTimelinePage: (_threadId, options) => {
          const remaining = rows.filter(
            (candidate) =>
              candidate.position > (options.afterPosition ?? -1) &&
              candidate.position < (options.beforePosition ?? Infinity) &&
              (options.itemId === undefined || candidate.sourceItemId === options.itemId),
          );
          return Effect.succeed({
            items: remaining.slice(0, options.limit),
            totalItems: rows.length,
            hasMore: remaining.length > options.limit,
            hasEarlier: false,
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () => Effect.succeed(shell),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        for (const [maxCharsPerItem, expected] of [
          [2, ["a", "😀", "bc"]],
          [1, ["a", "😀", "b", "c"]],
        ] as const) {
          let textOffset = 0;
          for (const [index, text] of expected.entries()) {
            const result = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              itemId,
              textOffset,
              maxCharsPerItem,
            });
            textOffset += text.length;
            expect(result.items[0]).toMatchObject({
              text,
              textTruncated: index < expected.length - 1,
            });
            expect(result.items[0]?.nextTextOffset).toBe(
              index < expected.length - 1 ? textOffset : undefined,
            );
          }
        }
        for (const [maxCharsPerItem, expected] of [
          [1, { text: "😀", textTruncated: true, nextTextOffset: 3 }],
          [5, { text: "😀bc", textTruncated: false }],
        ] as const) {
          const midPair = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            view: "activity",
            itemId,
            textOffset: 2,
            maxCharsPerItem,
          });
          expect(midPair.items[0]).toMatchObject(expected);
          if (!expected.textTruncated) {
            expect(midPair.items[0]?.nextTextOffset).toBeUndefined();
          }
        }
        const first = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
        });
        expect(first.items[1]).toMatchObject({
          text: "x".repeat(500),
          textTruncated: true,
          nextTextOffset: 500,
        });
        expect(first.items).toHaveLength(10);
        expect(first).toMatchObject({ nextPosition: 9, hasMore: true });
        const { items: _firstItems, ...firstEnvelope } = first;
        const firstHint = JSON.stringify(firstEnvelope);
        expect(firstHint).toContain("maxCharsPerItem");
        expect(firstHint).toContain("textOffset");

        expect(first.recentRuns.map((run) => run.ordinal)).toEqual([6]);
        expect("executedModel" in first.recentRuns[0]!).toBe(false);
        expect("pullRequests" in first.thread).toBe(false);
        expect("pullRequestCount" in first.thread).toBe(false);
        expect("openPullRequestCount" in first.thread).toBe(false);
        expect("lastTitleRegeneration" in first.thread).toBe(false);
        expect("pinned" in first.thread).toBe(false);
        expect("blockedOnThreadWait" in first.thread).toBe(false);
        expect("pendingBackgroundTasks" in first.thread).toBe(false);
        expect("earlierPosition" in first).toBe(false);
        expect("nextTextOffset" in first.items[0]!).toBe(false);

        const paged = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          beforePosition: 1,
        });
        expect(paged.recentRuns).toEqual([]);

        const explicit = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          runLimit: 4,
        });
        expect(explicit.recentRuns.map((run) => run.ordinal)).toEqual([6, 5, 4, 3]);

        const read = { threadId: parentThreadId, itemId: replyId, maxCharsPerItem: 1_500 };
        const page = (yield* service.readThread(makeScope(), read)).items[0]!;
        expect(page.text).toContain("冬も追加してください。\n\n<assistant_citations>");
        expect(page.text).not.toContain("t3-citation://");
        expect(page.textTruncated).toBe(true);
        const rest = yield* service.readThread(makeScope(), {
          ...read,
          textOffset: page.nextTextOffset!,
        });
        expect(rest.items[0]?.textTruncated).toBe(false);
        expect([page.text, rest.items[0]?.text].join("")).toBe(
          expandAssistantCitationsForProvider(reply),
        );

        const webhookTool = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          itemId: webhookToolItemId,
          maxCharsPerItem: 2_000,
        });
        const webhookToolText = webhookTool.items[0]?.text ?? "";
        expect(webhookToolText).toContain("/v1/hooks/0123456789abcdef/task-1/[withheld]");
        expect(webhookToolText).toContain("/api/hooks/task-1/[withheld]");
        expect(webhookToolText).toContain("task-2\\\\/[withheld]");
        expect(webhookToolText).toContain("/api/hooks/task-3/[withheld]?test=1");
        expect(webhookToolText).not.toContain(webhookToken);
        expect(webhookToolText).not.toContain('"s3"');
        expect(webhookToolText).not.toContain('\n  "');
        expect(webhookTool.recentRuns).toEqual([]);
        expect(webhookTool.earlierPosition).toBeUndefined();
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("readThread returns the newest items that fit the response budget", () =>
    Effect.gen(function* () {
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = makeProjection(shell, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
      });
      // A long thread's newest 100 activity items, the read agents make most.
      const rows = Array.from({ length: 100 }, (_, position) =>
        makeTimelineRow({
          position,
          visibility: "local",
          sourceThreadId: parentThreadId,
          sourceItemId: TurnItemId.make(`turn-item-mcp-long-${position}`),
          runId: activeRunId,
          title: null,
          content: "x".repeat(1_500),
        }),
      );
      const pageOptions: Array<unknown> = [];

      const layer = layerService({
        getTimelinePage: (_threadId, options) => {
          pageOptions.push(options);
          return Effect.succeed({
            items: rows,
            totalItems: 3_000,
            hasMore: false,
            hasEarlier: true,
          });
        },
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () => Effect.succeed(shell),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const read = {
          threadId: parentThreadId,
          view: "activity" as const,
          limit: 100,
          maxCharsPerItem: 1_500,
        };
        const result = yield* service.readThread(makeScope(), read);
        // An outside MCP client, such as claude.ai, reads without a thread or a link.
        const outside = yield* service.readThread(
          {
            ...makeScope(),
            thread: undefined,
            client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
          },
          read,
        );
        const fromStart = yield* service.readThread(makeScope(), { ...read, afterPosition: -1 });
        const linked = yield* service.readThread(
          {
            ...makeScope(),
            thread: undefined,
            client: {
              sessionId: "laptop",
              label: "T3 Code · laptop",
              access: "auto",
              linked: true,
            },
          },
          read,
        );

        expect(pageOptions).toEqual([
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
          { afterPosition: -1, limit: 100, view: "activity" },
          { beforePosition: Number.POSITIVE_INFINITY, limit: 100, view: "activity" },
        ]);
        // Claude Code saves results over ~50k chars of this JSON to a file instead of showing them.
        expect(JSON.stringify(result).length).toBeLessThan(31_000);
        expect(result.items.length).toBeLessThan(100);
        expect(result.items.at(-1)?.position).toBe(99);
        expect(result.earlierPosition).toBe(result.items[0]?.position);
        expect(result.hasMore).toBe(false);
        expect(outside.items.at(-1)?.position).toBe(99);
        expect(outside.earlierPosition).toBe(outside.items[0]?.position);
        expect(outside.hasMore).toBe(false);
        // The t3 thread CLI pages forward from here, following only hasMore.
        expect(fromStart.items[0]?.position).toBe(0);
        expect(fromStart.hasMore).toBe(true);
        expect(fromStart.nextPosition).toBe(fromStart.items.at(-1)?.position);
        expect(linked.items.at(-1)?.position).toBe(99);
        expect(linked.earlierPosition).toBe(linked.items[0]?.position);
        expect(linked.hasMore).toBe(false);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "readThread keeps an activity page within an MCP client's output limit and pages the rest",
    () =>
      Effect.gen(function* () {
        let threadTitle = "Parent";
        const currentShell = () => makeShell({ threadId: parentThreadId, title: threadTitle });
        const currentProjection = () =>
          makeProjection(currentShell(), {
            runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
          });
        const input = "echo /api/hooks/task/token\nprintf '😀'";
        const output = "😀a".repeat(30_000);
        const rows = Array.from({ length: 60 }, (_, position) =>
          makeTimelineRow({
            position,
            visibility: "local",
            sourceThreadId: parentThreadId,
            sourceItemId: TurnItemId.make(`turn-item-mcp-reasoning-${position}`),
            runId: activeRunId,
            // Command titles can carry a whole command.
            title: position === 1 ? "標".repeat(60_000) : null,
            content: position === 0 ? { input, output } : `${position} `.padEnd(3_000, "x"),
          }),
        );

        const layer = layerService({
          getTimelinePage: (_threadId, options) => {
            const after =
              options.itemId === undefined
                ? rows.filter((row) => row.position > (options.afterPosition ?? -1))
                : rows.filter((row) => row.sourceItemId === options.itemId);
            return Effect.succeed({
              items: after.slice(0, options.limit),
              totalItems: rows.length,
              hasMore: after.length > options.limit,
              hasEarlier: false,
            });
          },
          getThreadRecords: () => Effect.sync(currentProjection),
          getProjectThreadRecords: () => Effect.sync(currentProjection),
          getRunCount: () => Effect.succeed(1),
          getThreadShell: () => Effect.sync(currentShell),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const positions: Array<number> = [];
          let afterPosition: number | undefined;
          for (let page = 0; page < rows.length; page++) {
            const result = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              limit: 100,
              maxCharsPerItem: 1_500,
              afterPosition: afterPosition ?? -1,
            });
            // Claude Code rejects MCP results over 25k tokens; CJK text is about a token per char.
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
            if (page === 0) expect(result.hasMore).toBe(true);
            positions.push(...result.items.map((item) => item.position));
            if (!result.hasMore) break;
            afterPosition = result.nextPosition ?? undefined;
          }
          expect(positions).toEqual(rows.map((row) => row.position));

          const redacted = input.replace("token", "[withheld]");
          const pages: Array<string> = [];
          const inputs: string[] = [];
          const outputs: string[] = [];
          let textOffset: number | null = 0;
          while (textOffset !== null) {
            const result: OrchestratorMcpThreadReadResult = yield* service.readThread(makeScope(), {
              threadId: parentThreadId,
              view: "activity",
              itemId: rows[0]!.sourceItemId,
              textOffset,
              maxCharsPerItem: 50_000,
            });
            expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
            const [item] = result.items;
            expect(item?.text?.isWellFormed()).toBe(true);
            pages.push(item!.text!);
            inputs.push(item!.commandInput!);
            outputs.push(item!.commandOutput ?? "");
            textOffset = item!.nextTextOffset ?? null;
          }
          expect(pages.length).toBeGreaterThan(1);
          expect(pages.join("")).toBe(`$ ${redacted}\n${output}`);
          expect(inputs.join("")).toBe(redacted);
          expect(outputs.join("")).toBe(output);

          threadTitle = "標".repeat(30_000);
          const underHugeTitle = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            view: "activity",
            itemId: rows[0]!.sourceItemId,
            maxCharsPerItem: 50_000,
          });
          expect(underHugeTitle.items[0]?.text?.length).toBeGreaterThan(1_000);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "pages quote openings within the item budget and omits unsigned standing without a roster",
    () =>
      Effect.gen(function* () {
        const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
        const id = MessageId.make("message");
        const itemId = TurnItemId.make("item");
        const projection = makeProjection(shell);
        const source = { environmentId, threadId: parentThreadId, messageId: id };
        const text = "q".repeat(10000);
        const row = makeAssistantMessageTimelineRow({
          position: 0,
          sourceThreadId: parentThreadId,
          sourceItemId: itemId,
          messageId: id,
          text: "ok",
        });
        let quoted = false;
        const layer = layerService({
          getThreadShell: () => Effect.succeed(shell),
          getThreadRecords: () =>
            Effect.succeed({
              ...projection,
              messages: [
                {
                  threadId: parentThreadId,
                  id,
                  text: "ok",
                  createdBy: "user" as const,
                  creationSource: "mcp" as const,
                  role: "user" as const,
                  attachments: [],
                  streaming: false,
                  runId: null,
                  nodeId: null,
                  createdAt: now,
                  updatedAt: now,
                  ...(quoted
                    ? {
                        context: {
                          version: 1 as const,
                          records: [
                            {
                              kind: "quote" as const,
                              version: 1 as const,
                              contextId: ComposerContextId.make("quote0"),
                              label: "quote",
                              request: source,
                              quote: {
                                found: "original" as const,
                                source,
                                text,
                                carriedText: "altered pasted words",
                                attestedBy: environmentId,
                                author: { createdBy: "user" as const },
                                sentAt: DateTime.formatIso(now),
                                signature: {
                                  statement: {
                                    version: 1 as const,
                                    kind: "message" as const,
                                    signers: ["github:mreed-acme"],
                                    to: { environmentId, threadId: parentThreadId },
                                    id,
                                    date: DateTime.formatIso(now),
                                    files: [],
                                  },
                                  armored:
                                    "-----BEGIN PGP SIGNATURE-----\nfake\n-----END PGP SIGNATURE-----",
                                  fingerprint: "A".repeat(40),
                                  checkedAt: DateTime.formatIso(now),
                                  verdict: {
                                    is: "bad" as const,
                                    why: "key_removed" as const,
                                  },
                                },
                                removedKey: {
                                  person: "Meredith",
                                  removedAt: "2026-01-05T14:00:00.000Z",
                                },
                                overridden: {
                                  by: source,
                                  how: "withdrawn" as const,
                                  at: DateTime.formatIso(now),
                                  reason: "superseded",
                                },
                                laterFromSigner: { signed: 2, unsigned: 1 },
                                answers: [
                                  {
                                    messageId: id,
                                    text,
                                    covered: true,
                                    hashMatches: false,
                                  },
                                ],
                              },
                            },
                            {
                              kind: "quote" as const,
                              version: 1 as const,
                              contextId: ComposerContextId.make("quote1"),
                              label: "quote",
                              request: source,
                              quote: {
                                found: "original" as const,
                                source,
                                text: "ok",
                                attestedBy: environmentId,
                                author: { createdBy: "user" as const },
                                sentAt: DateTime.formatIso(now),
                                laterFromSigner: { signed: 0, unsigned: 0 },
                              },
                            },
                            {
                              kind: "quote" as const,
                              version: 1 as const,
                              contextId: ComposerContextId.make("quote2"),
                              label: "quote",
                              request: source,
                              quote: {
                                found: "not_found" as const,
                                claimed: source,
                                text: "Quote cannot be found for message msg-quoted.",
                              },
                            },
                          ],
                        },
                      }
                    : {}),
                },
              ],
            }),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          getRunCount: () => Effect.succeed(0),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const request = { threadId: parentThreadId, maxCharsPerItem: 500 };
          const bare = yield* service.readThread(makeScope(), request);
          expect.soft(bare.items[0]).not.toHaveProperty("standing");
          quoted = true;
          const page = yield* service.readThread(makeScope(), request);
          const preview = page.items[0]?.quotes?.[0];
          expect(preview).toMatchObject({
            found: "preview",
            state: "original",
            attestedBy: environmentId,
            verdict: { is: "bad", why: "key_removed" },
            removedKey: { person: "Meredith", removedAt: "2026-01-05T14:00:00.000Z" },
            overridden: "withdrawn",
            carriedTextDiffers: true,
            answerHashMismatch: true,
            laterFromSigner: { signed: 2, unsigned: 1 },
            fullLength: text.length,
            textTruncated: true,
            fullQuoteWithItemId: itemId,
          });
          expect(preview).not.toHaveProperty("signer");
          expect(page.items[0]?.quotes).toHaveLength(3);
          expect(page.items[0]?.quotes?.[2]).toMatchObject({
            found: "preview",
            state: "not_found",
            source,
          });
          expect(preview).not.toHaveProperty("answers");
          expect(preview).not.toHaveProperty("carriedText");
          const tiny = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            maxCharsPerItem: 1,
          });
          expect(tiny.items[0]?.quotes?.[0]).toMatchObject({
            found: "preview",
            state: "original",
            attestedBy: environmentId,
            verdict: { is: "bad", why: "key_removed" },
            removedKey: { person: "Meredith", removedAt: "2026-01-05T14:00:00.000Z" },
            overridden: "withdrawn",
            carriedTextDiffers: true,
            answerHashMismatch: true,
            laterFromSigner: { signed: 2, unsigned: 1 },
            text: "",
            textTruncated: true,
            fullLength: text.length,
            fullQuoteWithItemId: itemId,
          });
          expect(tiny.items[0]?.quotes?.[0]).not.toHaveProperty("signer");
          expect(tiny.items[0]?.quotes?.[2]).toMatchObject({
            found: "preview",
            state: "not_found",
            text: "",
            textTruncated: true,
          });
          const longer = yield* service.readThread(makeScope(), {
            ...request,
            maxCharsPerItem: 12000,
          });
          expect(longer.items[0]?.quotes?.[1]).toMatchObject({
            found: "preview",
            textTruncated: false,
            fullLength: 2,
            text: "ok",
          });
          expect(longer.items[0]?.quotes?.[1]).not.toHaveProperty("laterFromSigner");
          expect(longer.items[0]?.quotes?.[1]).not.toHaveProperty("carriedTextDiffers");
          expect(longer.items[0]?.quotes?.[1]).not.toHaveProperty("answerHashMismatch");
          expect(preview?.text.length).toBeLessThanOrEqual(498);
          const full = yield* service.readThread(makeScope(), {
            ...request,
            itemId,
            signed: "sig",
          });
          expect(full.items[0]).not.toHaveProperty("signedBlock");
          expect(full.items[0]?.quotes?.map((q) => q.found)).toEqual([
            "original",
            "original",
            "not_found",
          ]);
          expect(full.items[0]?.quotes?.[0]).toMatchObject({
            text,
            carriedText: "altered pasted words",
            answers: [{ text, hashMatches: false }],
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("readThread and sendToThread reach threads in other projects", () =>
    Effect.gen(function* () {
      let parentShell: OrchestrationV2ThreadShell | null = null;
      let parentRuns: ReadonlyArray<OrchestrationV2Run> = [
        makeRun({ id: RunId.make("run-parent-live"), ordinal: 1, status: "running" }),
      ];
      const foreignProjectId = ProjectId.make("project-mcp-orchestrator-foreign");
      const foreignThreadId = ThreadId.make("thread-mcp-orchestrator-foreign");
      const parentBaseShell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const foreignShell = (threadId: ThreadId) =>
        makeShell({ threadId, projectId: foreignProjectId, title: "Foreign" });
      const foreignProjection = (threadId: ThreadId) =>
        makeProjection(foreignShell(threadId), {
          runs: [],
          visibleTurnItems: [
            makeAssistantMessageTimelineRow({
              position: 0,
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make("item-1"),
              messageId: MessageId.make("assistant-1"),
              text: "Foreign thread said hello",
            }),
          ],
        });

      const layer = layerService({
        getThreadRecords: (threadId) => {
          if (threadId === parentThreadId) {
            return Effect.sync(() => makeProjection(parentBaseShell, { runs: parentRuns }));
          }
          if (threadId === foreignThreadId) return Effect.succeed(foreignProjection(threadId));
          return Effect.die(`unexpected thread ${threadId}`);
        },
        getThreadShell: (threadId) =>
          Effect.succeed(
            threadId === foreignThreadId
              ? foreignShell(threadId)
              : threadId === parentThreadId
                ? parentShell
                : null,
          ),
        getTimelinePage: (threadId) =>
          Effect.succeed({
            items: foreignProjection(threadId).visibleTurnItems,
            totalItems: 1,
            hasMore: false,
            hasEarlier: false,
          }),
        getRunCount: (threadId) => Effect.succeed(foreignProjection(threadId).runs.length),
        getProjectThreadRecords: (input) =>
          input.threadId === foreignThreadId && input.projectId === foreignProjectId
            ? Effect.succeed(foreignProjection(input.threadId))
            : Effect.fail(
                new ThreadManagementService.ThreadManagementThreadNotFoundError({
                  projectId: input.projectId,
                  threadId: input.threadId,
                }),
              ),
        sendToThread: (input) =>
          input.text === "you have left"
            ? Effect.fail(
                new Orchestrator.OrchestratorThreadMovedError({
                  commandId: input.commandId,
                  threadId: input.threadId,
                  label: "Box",
                  state: "departed",
                }),
              )
            : Effect.succeed(makeSendResult(input, RunId.make("run-foreign"))),
      });

      yield* Effect.gen(function* () {
        const schedules = yield* ScheduledTaskService.ScheduledTaskService;
        const { task: foreignTask } = yield* schedules.upsert({
          title: "Foreign schedule",
          prompt: "Check foreign project",
          projectId: foreignProjectId,
          schedule: { type: "interval", everyMs: 3_600_000 },
          enabled: true,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: parentInstanceId, model: "gpt-5.4" },
          runtimeMode: "approval-required",
          interactionMode: "default",
        });

        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const foreign = yield* service.readThread(makeScope(), { threadId: foreignThreadId });
        expect(foreign.thread.threadId).toBe(foreignThreadId);
        expect(foreign.thread.projectId).toBe(foreignProjectId);
        expect(foreign.items.map((item) => item.text)).toEqual(["Foreign thread said hello"]);

        const sent = yield* service.sendToThread(makeScope(), {
          threadId: foreignThreadId,
          message: "hi",
        });
        expect(sent.threadId).toBe(foreignThreadId);
        const departed = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "you have left" })
          .pipe(Effect.flip);
        expect(departed).toMatchObject({
          code: "thread_not_found",
          message: "This thread moved to Box. Continue it there.",
        });

        parentRuns = [];
        yield* service.readThread(makeScope(), { threadId: foreignThreadId });
        const stale = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "hi again" })
          .pipe(Effect.flip);
        expect(stale.code).toBe("parent_not_active");
        const staleInterrupt = yield* service
          .interruptThread(makeScope(), { threadId: foreignThreadId })
          .pipe(Effect.flip);
        expect(staleInterrupt.code).toBe("parent_not_active");

        const staleSchedule = yield* service
          .scheduleTask(makeScope(), {
            projectId: foreignProjectId,
            prompt: "check in later",
            schedule: { type: "interval", everyMs: 3_600_000 },
          })
          .pipe(Effect.flip);
        expect(staleSchedule.code).toBe("parent_not_active");
        const staleUpdate = yield* service
          .updateScheduledTask(makeScope(), {
            scheduledTaskId: foreignTask.id,
            enabled: false,
          })
          .pipe(Effect.flip);
        expect(staleUpdate.code).toBe("parent_not_active");
        const staleDelete = yield* service
          .deleteScheduledTask(makeScope(), { scheduledTaskId: foreignTask.id })
          .pipe(Effect.flip);
        expect(staleDelete.code).toBe("parent_not_active");

        const backgroundTasks = [
          {
            taskId: "background-subagent",
            kind: "subagent" as const,
            providerInstanceId: parentInstanceId,
          },
        ];
        parentShell = {
          ...liveThreadShell(parentThreadId, { activeRunId: null }),
          pendingBackgroundTasks: backgroundTasks,
        };
        const backgroundSent = yield* service.sendToThread(makeScope(), {
          threadId: foreignThreadId,
          message: "background",
        });
        expect(backgroundSent.threadId).toBe(foreignThreadId);
        const delegate = yield* service
          .delegateTask(makeScope(), { task: "requires a run" })
          .pipe(Effect.flip);
        expect(delegate.code).toBe("parent_not_active");
        const create = yield* service
          .createThreads(makeScope(), { threads: [{ prompt: "requires a run" }] })
          .pipe(Effect.flip);
        expect(create.code).toBe("parent_not_active");
        const secret = yield* service
          .requestSecret(makeScope(), { label: "Secret", reason: "requires a run" })
          .pipe(Effect.flip);
        expect(secret.code).toBe("parent_not_active");

        parentShell = { ...parentShell, providerInstanceId: customCodexInstanceId };
        const switchedScope = {
          ...makeScope(),
          thread: { ...makeScope().thread!, providerInstanceId: customCodexInstanceId },
        };
        const switched = yield* service
          .sendToThread(switchedScope, { threadId: foreignThreadId, message: "wrong owner" })
          .pipe(Effect.flip);
        expect(switched.code).toBe("parent_not_active");
        const mismatched = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "stale provider" })
          .pipe(Effect.flip);
        expect(mismatched.code).toBe("parent_not_active");

        parentShell = liveThreadShell(parentThreadId);
        const restarted = yield* service.sendToThread(makeScope(), {
          threadId: foreignThreadId,
          message: "new run",
        });
        expect(restarted.threadId).toBe(foreignThreadId);

        parentShell = {
          ...parentShell,
          activeRunId: null,
          pendingBackgroundTasks: backgroundTasks,
          archivedAt: now,
        };
        const archived = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "archived" })
          .pipe(Effect.flip);
        expect(archived.code).toBe("parent_not_active");

        parentShell = { ...parentShell, archivedAt: null, pendingBackgroundTasks: [] };
        const stopped = yield* service
          .sendToThread(makeScope(), { threadId: foreignThreadId, message: "after stop" })
          .pipe(Effect.flip);
        expect(stopped.code).toBe("parent_not_active");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "requestSecret writes pasted values to real files and enforces fields card delivery policy",
    () =>
      Effect.gen(function* () {
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
        const projection = () => {
          const card = dispatched.find((command) => command.type === "secret_request.record");
          return makeProjection(shell, {
            runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId })],
            turnItems:
              card === undefined
                ? []
                : [
                    makeSecretRequestItem({
                      id: card.turnItemId,
                      threadId: parentThreadId,
                      runId: activeRunId,
                      secretStatus: "declined",
                    }),
                  ],
          });
        };
        const layer = layerService({
          getThreadRecords: (threadId) =>
            threadId === parentThreadId
              ? Effect.sync(projection)
              : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) => Effect.succeed(threadId === parentThreadId ? shell : null),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return emptyDispatchResult;
            }),
        });
        const fields = [
          { name: "email", label: "Email", secret: false },
          { name: "password", label: "Password" },
        ];

        yield* Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const pasted = yield* service.requestSecret(makeScope(), {
            label: "Pixel PIN",
            reason: "Unlocks the test phone.",
            value: "482916",
            clientRequestId: "pin-1",
          });
          expect(pasted.status).toBe("saved");
          expect("file" in pasted && typeof pasted.file === "string").toBe(true);
          expect(JSON.stringify(pasted)).not.toContain("482916");
          if ("file" in pasted && pasted.file !== undefined) {
            expect(yield* fileSystem.readFileString(pasted.file)).toBe("482916");
          }
          expect(dispatched).toEqual([]);

          const asRef = yield* service
            .requestSecret(makeScope(), {
              label: "Pixel PIN",
              reason: "Unlocks the test phone.",
              value: "482916",
              delivery: "secretRef",
            })
            .pipe(Effect.flip);
          expect(asRef.code).toBe("invalid_request");
          expect(asRef.message).not.toContain("482916");

          for (const conflicting of [{ delivery: "secretRef" as const }, { value: "pw" }]) {
            const refused = yield* service
              .requestSecret(makeScope(), {
                label: "Staging login",
                reason: "Signs in the QA account.",
                fields,
                ...conflicting,
              })
              .pipe(Effect.flip);
            expect(refused.code).toBe("invalid_request");
          }
          expect(dispatched).toEqual([]);

          yield* service.requestSecret(makeScope(), {
            label: "Staging login",
            reason: "Signs in the QA account.",
            fields,
          });
          expect(dispatched[0]).toMatchObject({
            type: "secret_request.record",
            secretStatus: "pending",
            delivery: "file",
            fields,
          });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "requestSecret returns the unsaved note for a declined, cancelled or timed-out card",
    () =>
      Effect.gen(function* () {
        const outcomes = ["declined", "cancelled", "pending"] as const;
        const results = yield* Effect.forEach(outcomes, (outcome) => {
          const dispatched: Array<OrchestrationV2ServerCommand> = [];
          const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
          const projection = () => {
            const card = dispatched.find((command) => command.type === "secret_request.record");
            return makeProjection(shell, {
              runs: [
                makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId }),
              ],
              turnItems:
                card === undefined
                  ? []
                  : [
                      makeSecretRequestItem({
                        id: card.turnItemId,
                        threadId: parentThreadId,
                        runId: activeRunId,
                        secretStatus: outcome,
                      }),
                    ],
            });
          };
          let steerWaits = 0;
          const layer = layerService({
            getThreadRecords: () => Effect.sync(projection),
            getThreadShell: () => Effect.succeed(shell),
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                return emptyDispatchResult;
              }),
            awaitActiveSteerDelivery: () =>
              Effect.sync(() => {
                steerWaits += 1;
              }).pipe(Effect.andThen(Effect.never)),
          });
          return Effect.gen(function* () {
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            const request = yield* service
              .requestSecret(makeScope(), {
                label: "Staging password",
                reason: "Signs in the QA account.",
                delivery: "file",
                timeoutMs: 1_000,
              })
              .pipe(Effect.forkChild({ startImmediately: true }));
            yield* TestClock.adjust("2 seconds");
            const result = yield* Fiber.join(request);
            return {
              result,
              recorded: dispatched
                .filter((command) => command.type === "secret_request.record")
                .map((command) => command.secretStatus),
              steerWaits,
            };
          }).pipe(Effect.provide(layer));
        });

        expect(results).toEqual([
          {
            result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
            recorded: ["pending"],
            steerWaits: 0,
          },
          {
            result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
            recorded: ["pending"],
            steerWaits: 1,
          },
          {
            result: { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
            recorded: ["pending", "cancelled"],
            steerWaits: 0,
          },
        ]);
      }),
  );

  it.effect("requestSecret cancels its card when a steering restart supersedes the request", () =>
    Effect.gen(function* () {
      const originalRoot = NodeId.make("node-mcp-secret-root-original");
      const steeredRoot = NodeId.make("node-mcp-secret-root-steered");
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      let steered = false;
      const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
      const projection = () => {
        const card = dispatched.find(
          (
            command,
          ): command is Extract<
            OrchestrationV2ServerCommand,
            { readonly type: "secret_request.record" }
          > => command.type === "secret_request.record" && command.secretStatus === "pending",
        );
        return makeProjection(shell, {
          runs: [
            makeRun({
              id: activeRunId,
              ordinal: 1,
              status: "running",
              rootNodeId: steered ? steeredRoot : originalRoot,
              activeAttemptId: RunAttemptId.make("attempt-mcp-secret-original"),
            }),
          ],
          turnItems:
            card === undefined
              ? []
              : [
                  makeSecretRequestItem({
                    id: card.turnItemId,
                    threadId: parentThreadId,
                    runId: activeRunId,
                    secretStatus: "pending",
                  }),
                ],
        });
      };
      const layer = layerService({
        getThreadRecords: () => Effect.sync(projection),
        getThreadShell: () => Effect.succeed(shell),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            // The user steers right after the card opens, replacing the run's root.
            if (command.type === "secret_request.record" && command.secretStatus === "pending") {
              steered = true;
            }
            return emptyDispatchResult;
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const result = yield* service.requestSecret(makeScope(), {
          label: "Booking details",
          reason: "To check the passenger in.",
          timeoutMs: 60_000,
        });
        // The wait ended the moment its attempt was superseded instead of blocking
        // the agent's turn until the timeout, and the card closed with it.
        expect(result).toEqual({
          status: "cancelled",
          note: SECRET_REQUEST_UNSAVED_NOTE.cancelled,
        });
        const records = dispatched.filter((command) => command.type === "secret_request.record");
        expect(records.map((command) => command.secretStatus)).toEqual(["pending", "cancelled"]);
        expect(records.every((command) => command.nodeId === originalRoot)).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("provider-run subagents are read-only to sends; delegate_task children are not", () =>
    Effect.gen(function* () {
      const otherParentId = ThreadId.make("thread-mcp-other-parent");
      const ownNativeId = ThreadId.make("thread-mcp-own-native");
      const otherNativeId = ThreadId.make("thread-mcp-other-native");
      const delegatedChildId = ThreadId.make("thread-mcp-delegated-child");
      const closedChatId = screenerChatOf(MailId.make("6f0d3c1e-3a52-4f0b-9a63-0d5a1c2b7e11"));
      const makeEntry = (
        threadId: ThreadId,
        parent?: ThreadId,
        creationSource: OrchestrationV2ThreadShell["creationSource"] = "web",
      ): OrchestrationV2ThreadShell =>
        makeShell({
          threadId,
          title: threadId,
          creationSource,
          status: "completed",
          activeRunId: null,
          lineage: {
            parentThreadId: parent ?? null,
            relationshipToParent: parent === undefined ? null : "subagent",
            rootThreadId: parent ?? threadId,
          },
        });
      const threads = new Map<ThreadId, OrchestrationV2ThreadShell>(
        [
          makeEntry(parentThreadId),
          makeEntry(otherParentId),
          makeEntry(ownNativeId, parentThreadId, "provider"),
          makeEntry(otherNativeId, otherParentId, "provider"),
          makeEntry(delegatedChildId, parentThreadId, "mcp"),
          makeEntry(closedChatId, parentThreadId, "server"),
        ].map((entry) => [entry.id, entry]),
      );
      const projection = (threadId: ThreadId) =>
        makeProjection(threads.get(threadId)!, {
          runs: [
            makeRun({
              id: activeRunId,
              threadId,
              ordinal: 1,
              status: threadId === parentThreadId ? "running" : "completed",
            }),
          ],
        });
      const sends: Array<ThreadId> = [];

      const layer = layerService({
        getThreadRecords: (threadId) => Effect.succeed(projection(threadId)),
        getProjectThreadRecords: (input) => Effect.succeed(projection(input.threadId)),
        getThreadShell: (threadId) => Effect.succeed(threads.get(threadId) ?? null),
        getTimelinePage: () =>
          Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
        getRunCount: () => Effect.succeed(1),
        listProjectThreads: () => Effect.succeed([...threads.values()]),
        getShellSnapshot: () => Effect.succeed(makeShellSnapshot([...threads.values()])),
        sendToThread: (input) => {
          sends.push(input.threadId);
          return Effect.succeed(makeSendResult(input, RunId.make("run-follow-up")));
        },
      });

      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const listed = yield* service.listThreads(makeScope(), {});
        expect(listed.threads.map((item) => [item.threadId, item.readOnly])).toEqual([
          [parentThreadId, undefined],
          [otherParentId, undefined],
          [ownNativeId, true],
          [otherNativeId, true],
          [delegatedChildId, undefined],
        ]);
        expect(
          (yield* service.readThread(makeScope(), { threadId: otherNativeId })).thread.readOnly,
        ).toBe(true);
        expect(
          (yield* service.readThread(makeScope(), { threadId: delegatedChildId })).thread.readOnly,
        ).toBeUndefined();

        const own = yield* service
          .sendToThread(makeScope(), { threadId: ownNativeId, message: "also check X" })
          .pipe(Effect.flip);
        expect(own.code).toBe("thread_not_sendable");
        expect(own.message).toContain("your own subagent");
        const other = yield* service
          .sendToThread(makeScope(), { threadId: otherNativeId, message: "also check X" })
          .pipe(Effect.flip);
        expect(other.code).toBe("thread_not_sendable");
        expect(other.message).toContain(`message its parent thread ${otherParentId}`);

        yield* service.sendToThread(makeScope(), {
          threadId: delegatedChildId,
          message: "follow-up",
        });
        expect(sends).toEqual([delegatedChildId]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "readThread keeps full itemId quotes within the 30KB response budget and omits quotes on textOffset > 0",
    () =>
      Effect.gen(function* () {
        const shell = makeShell({ threadId: parentThreadId, title: "Parent" });
        const id = MessageId.make("msg-big-quotes");
        const itemId = TurnItemId.make("item-big-quotes");
        const projection = makeProjection(shell);
        const source = { environmentId, threadId: parentThreadId, messageId: id };
        const bodyText = "x".repeat(400);
        const row = makeAssistantMessageTimelineRow({
          position: 0,
          sourceThreadId: parentThreadId,
          sourceItemId: itemId,
          messageId: id,
          text: bodyText,
        });
        const quotes = Array.from({ length: 6 }, (_, idx) => ({
          kind: "quote" as const,
          version: 1 as const,
          contextId: ComposerContextId.make(`quote_${idx}`),
          label: `quote ${idx}`,
          request: source,
          quote: {
            found: "original" as const,
            source,
            text: `${idx}:` + "a".repeat(8_000),
            author: { createdBy: "user" as const },
            sentAt: DateTime.formatIso(now),
            laterFromSigner: { signed: 0, unsigned: 0 },
          },
        }));
        const layer = layerService({
          getThreadShell: () => Effect.succeed(shell),
          getThreadRecords: () =>
            Effect.succeed({
              ...projection,
              messages: [
                {
                  threadId: parentThreadId,
                  id,
                  text: bodyText,
                  createdBy: "user" as const,
                  creationSource: "mcp" as const,
                  role: "user" as const,
                  attachments: [],
                  streaming: false,
                  runId: null,
                  nodeId: null,
                  createdAt: now,
                  updatedAt: now,
                  context: { version: 1 as const, records: quotes },
                },
              ],
            }),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getTimelinePage: () =>
            Effect.succeed({ items: [row], totalItems: 1, hasMore: false, hasEarlier: false }),
          getRunCount: () => Effect.succeed(0),
        });
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const full = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            itemId,
          });
          const encoded = yield* encodeThreadRead(full);
          expect(Buffer.byteLength(JSON.stringify(encoded), "utf8")).toBeLessThanOrEqual(30_000);
          expect(full.items[0]?.quoteCount).toBe(6);
          expect(full.items[0]?.quotes?.length ?? 0).toBeGreaterThan(0);
          expect(full.items[0]?.quotes?.length ?? 0).toBeLessThan(6);
          expect(full.items[0]?.quotes?.every((q) => q.found === "original")).toBe(true);

          const laterSlice = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            itemId,
            textOffset: 100,
          });
          expect(laterSlice.items[0]).not.toHaveProperty("quotes");
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "createThreads validates quotes before creating any thread and treats quote-only entries as starting work",
    () =>
      Effect.gen(function* () {
        const parentShell = makeShell({ threadId: parentThreadId, title: "Parent" });
        const dispatched: Array<OrchestrationV2ServerCommand> = [];
        const layer = layerService({
          getThreadShell: (id) => Effect.succeed(id === parentThreadId ? parentShell : null),
          getThreadRecords: () =>
            Effect.succeed(
              makeProjection(parentShell, {
                runs: [
                  makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId }),
                ],
              }),
            ),
          getProjectThreadRecords: () =>
            Effect.succeed(
              makeProjection(parentShell, {
                runs: [
                  makeRun({ id: activeRunId, ordinal: 1, status: "running", rootNodeId: taskId }),
                ],
              }),
            ),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return emptyDispatchResult;
            }),
        });
        const readyCodex: ServerProvider = {
          instanceId: parentInstanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "test",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: DateTime.formatIso(now),
          models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        };
        const readyCodexAdapter = {
          instanceId: parentInstanceId,
          driver: ProviderDriverKind.make("codex"),
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("unused"),
        } as ProviderAdapter.ProviderAdapter["Service"];
        const mockedThreads = Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadShell: (id) => Effect.succeed(id === parentThreadId ? parentShell : null),
              getThreadRecords: () =>
                Effect.succeed(
                  makeProjection(parentShell, {
                    runs: [
                      makeRun({
                        id: activeRunId,
                        ordinal: 1,
                        status: "running",
                        rootNodeId: taskId,
                      }),
                    ],
                  }),
                ),
              getProjectThreadRecords: () =>
                Effect.succeed(
                  makeProjection(parentShell, {
                    runs: [
                      makeRun({
                        id: activeRunId,
                        ordinal: 1,
                        status: "running",
                        rootNodeId: taskId,
                      }),
                    ],
                  }),
                ),
              dispatch: (command) =>
                Effect.sync(() => {
                  dispatched.push(command);
                  return emptyDispatchResult;
                }),
            }),
          ),
        );
        const layerWithProvider = OrchestratorMcpService.layer.pipe(
          Layer.provide(Layer.fresh(Identity.QuoteResolver.layer)),
          Layer.provide(mockedThreads),
          Layer.provide(
            Layer.mergeAll(
              ProviderRegistryMock.layer([readyCodex]),
              ProviderAdapterRegistry.layerFromAdapters([readyCodexAdapter]),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const quoteOnlyNoProvider = yield* service
            .createThreads(makeScope(), {
              threads: [
                {
                  title: "Quote only",
                  quotes: [{ messageId: MessageId.make("any") }],
                },
              ],
            })
            .pipe(Effect.flip);
          expect(quoteOnlyNoProvider.code).toBe("provider_unavailable");
        }).pipe(Effect.provide(layer));
        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const failed = yield* service
            .createThreads(makeScope(), {
              threads: [
                { title: "First valid", prompt: "hello" },
                {
                  title: "Second missing quote",
                  quotes: [{ messageId: MessageId.make("does-not-exist") }],
                },
              ],
            })
            .pipe(Effect.flip);
          expect(failed.code).toBe("capability_denied");
          expect(failed.message).toBe("Cannot quote that message.");
          expect(dispatched.filter((c) => c.type === "thread.create")).toHaveLength(0);
        }).pipe(Effect.provide(layerWithProvider));
      }),
  );

  it.effect(
    "t3_thread_read surfaces standing, signers, and Gate 12 mismatch notes for signed answers, approvals, and approval feedback",
    () =>
      Effect.gen(function* () {
        const roster = yield* Identity.IdentityRoster.IdentityRoster;
        const keypair = yield* Effect.promise(() =>
          generateThrowawayKey("Morgan Reed", "mreed@acme.test", "2026-01-01T00:00:00.000Z"),
        );
        yield* roster.pinFirst({
          person: "Morgan Reed",
          github: ["mreed-acme"],
          publicKey: keypair.publicKey,
        });

        const shell = makeShell({ threadId: parentThreadId, title: "Signed Requests" });
        const projection = makeProjection(shell);
        const qReqId = RuntimeRequestId.make("req-read-q");
        const qMismatchReqId = RuntimeRequestId.make("req-read-q-mismatch");
        const qEditedReqId = RuntimeRequestId.make("req-read-q-edited");
        const aReqId = RuntimeRequestId.make("req-read-a");
        const aMismatchReqId = RuntimeRequestId.make("req-read-a-mismatch");

        const questions = [
          {
            id: "env",
            header: "Target",
            question: "Deploy to staging?",
            options: [{ label: "Yes", description: "Go" }],
          },
        ];
        const approvalOptions = [
          { decision: "accept" as const, label: "Allow" },
          { decision: "decline" as const, label: "Deny" },
        ];
        const makeSig = (
          id: MessageId,
          requestId: RuntimeRequestId,
          kind: "answer" | "approval",
          answerSha256: string,
        ): MessageSignature => ({
          statement: {
            version: 1,
            signers: [Signer.make("github:mreed-acme")],
            to: { environmentId, threadId: parentThreadId },
            id,
            date: IsoDateTime.make("2026-01-05T12:00:00.000Z"),
            kind,
            answers: [{ id: requestId, sha256: answerSha256 }],
            files: [],
          },
          armored: "-----BEGIN PGP SIGNATURE-----\nAAAA\n-----END PGP SIGNATURE-----",
          fingerprint: keypair.fingerprint,
          checkedAt: IsoDateTime.make("2026-01-05T12:00:01.000Z"),
          verdict: { is: "valid" },
        });

        const qSig = makeSig(
          asyncAnswerMessageId(qReqId),
          qReqId,
          "answer",
          userInputRequestAnswerValue(questions).sha256,
        );
        const qMismatchSig = makeSig(
          asyncAnswerMessageId(qMismatchReqId),
          qMismatchReqId,
          "answer",
          canonicalAnswerSha256("a completely different question"),
        );
        const qEditedSig: MessageSignature = {
          statement: {
            version: 1,
            signers: [Signer.make("github:mreed-acme")],
            to: { environmentId, threadId: parentThreadId },
            id: asyncAnswerMessageId(qEditedReqId),
            date: IsoDateTime.make("2026-01-05T12:00:00.000Z"),
            kind: "edit",
            files: [],
          },
          armored: "-----BEGIN PGP SIGNATURE-----\nAAAA\n-----END PGP SIGNATURE-----",
          fingerprint: keypair.fingerprint,
          checkedAt: IsoDateTime.make("2026-01-05T12:00:01.000Z"),
          verdict: { is: "valid" },
        };
        const aSig = makeSig(
          approvalMessageId(aReqId),
          aReqId,
          "approval",
          approvalRequestAnswerValue({
            requestKind: "command",
            title: "Run staging script",
            prompt: "pnpm staging",
            options: approvalOptions,
          }).sha256,
        );
        const aMismatchSig = makeSig(
          approvalMessageId(aMismatchReqId),
          aMismatchReqId,
          "approval",
          canonicalAnswerSha256("a different approval request"),
        );

        const qItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }> = {
          id: TurnItemId.make("item-q-ok"),
          type: "user_input_request",
          threadId: parentThreadId,
          runId: null,
          nodeId: taskId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          requestId: qReqId,
          questions,
          questionAnswer: {
            requestId: qReqId,
            answers: { env: "Yes" },
            attachmentsByQuestionId: {},
          },
        };
        const qMismatchItem: Extract<
          OrchestrationV2TurnItem,
          { readonly type: "user_input_request" }
        > = {
          ...qItem,
          id: TurnItemId.make("item-q-mismatch"),
          ordinal: 2,
          requestId: qMismatchReqId,
        };
        const qEditedItem: Extract<
          OrchestrationV2TurnItem,
          { readonly type: "user_input_request" }
        > = {
          ...qItem,
          id: TurnItemId.make("item-q-edited"),
          ordinal: 6,
          requestId: qEditedReqId,
        };
        const aItem: Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }> = {
          id: TurnItemId.make("item-a-ok"),
          type: "approval_request",
          threadId: parentThreadId,
          runId: null,
          nodeId: taskId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: "Run staging script",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          requestId: aReqId,
          requestKind: "command",
          prompt: "pnpm staging",
          options: approvalOptions,
        };
        const aFeedbackItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-a-feedback"),
          type: "user_message",
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          messageId: approvalFeedbackMessageId(aReqId),
          text: "Staging only",
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          attachments: [],
        };
        const aMismatchItem: Extract<
          OrchestrationV2TurnItem,
          { readonly type: "approval_request" }
        > = {
          ...aItem,
          id: TurnItemId.make("item-a-mismatch"),
          ordinal: 5,
          requestId: aMismatchReqId,
        };

        const rows = [qItem, qMismatchItem, aItem, aFeedbackItem, aMismatchItem, qEditedItem].map(
          (item, position) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: parentThreadId,
            sourceItemId: item.id,
            item,
          }),
        );
        const messages: OrchestrationV2ConversationMessage[] = [
          {
            id: asyncAnswerMessageId(qReqId),
            threadId: parentThreadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Target: Yes",
            attachments: [],
            signature: qSig,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: asyncAnswerMessageId(qMismatchReqId),
            threadId: parentThreadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Target: Yes",
            attachments: [],
            signature: qMismatchSig,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: asyncAnswerMessageId(qEditedReqId),
            threadId: parentThreadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Edited queued text",
            attachments: [],
            signature: qEditedSig,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: approvalFeedbackMessageId(aReqId),
            threadId: parentThreadId,
            runId: null,
            nodeId: null,
            role: "user",
            createdBy: "user",
            creationSource: "web",
            text: "Staging only",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        ];
        const liveCapability = {
          type: "live" as const,
          providerSessionId: ProviderSessionId.make("sess-activity"),
        };
        const runtimeRequests: OrchestrationV2RuntimeRequest[] = [
          {
            id: qReqId,
            nodeId: taskId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "resolved",
            responseCapability: liveCapability,
            answers: { env: "Yes" },
            createdAt: now,
            resolvedAt: now,
          },
          {
            id: qMismatchReqId,
            nodeId: taskId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "resolved",
            responseCapability: liveCapability,
            answers: { env: "Yes" },
            createdAt: now,
            resolvedAt: now,
          },
          {
            id: aReqId,
            nodeId: taskId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "resolved",
            responseCapability: liveCapability,
            decision: "accept",
            feedback: "Staging only",
            signature: aSig,
            createdAt: now,
            resolvedAt: now,
          },
          {
            id: aMismatchReqId,
            nodeId: taskId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "resolved",
            responseCapability: liveCapability,
            decision: "accept",
            signature: aMismatchSig,
            createdAt: now,
            resolvedAt: now,
          },
        ];

        const layer = layerService({
          getThreadShell: () => Effect.succeed(shell),
          getThreadRecords: () =>
            Effect.succeed({
              ...projection,
              messages,
              runtimeRequests,
              turnItems: rows.map((row) => row.item),
            }),
          getProjectThreadRecords: () => Effect.succeed(projection),
          getTimelinePage: () =>
            Effect.succeed({
              items: rows,
              totalItems: rows.length,
              hasMore: false,
              hasEarlier: false,
            }),
          getRunCount: () => Effect.succeed(0),
        });

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const result = yield* service.readThread(makeScope(), {
            threadId: parentThreadId,
            limit: 10,
          });
          const byId = new Map(result.items.map((item) => [item.itemId, item]));
          const qOk = byId.get(qItem.id);
          const qBad = byId.get(qMismatchItem.id);
          const qEdited = byId.get(qEditedItem.id);
          const aOk = byId.get(aItem.id);
          const aFeedback = byId.get(aFeedbackItem.id);
          const aBad = byId.get(aMismatchItem.id);

          expect(qOk?.standing).toBe("person");
          expect(qOk?.signers).toEqual(["github:mreed-acme"]);
          expect(qOk?.text).not.toContain("answered a different text");

          expect(qBad?.standing).toBe("person");
          expect(qBad?.text).toContain("[T3 Code: answered a different text than the one here.]");

          expect(qEdited?.standing).toBe("unsigned");
          expect(qEdited?.signers).toBeUndefined();

          expect(aOk?.standing).toBe("person");
          expect(aOk?.signers).toEqual(["github:mreed-acme"]);
          expect(aOk?.text).not.toContain("answered a different text");

          expect(aFeedback?.standing).toBe("person");
          expect(aFeedback?.signers).toEqual(["github:mreed-acme"]);

          expect(aBad?.standing).toBe("person");
          expect(aBad?.text).toContain("[T3 Code: answered a different text than the one here.]");
        }).pipe(Effect.provide(layer));
      }).pipe(Effect.provide(layerBase)),
  );
});
