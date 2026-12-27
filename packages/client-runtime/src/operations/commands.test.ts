import { quickActionMessageForClick } from "@t3tools/shared/quickActions";
import {
  AuthOrchestrationOperateScope,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  GuestMessageId,
  MailId,
  MailMessageId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  type ChatAttachment,
  type MessageSignature,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2GetThreadProjectionInput,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2SendQuickActionInput,
  type OrchestrationV2SendQuickActionResult,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadProjection,
  type ProjectMutation,
  type ScheduledTaskUpsertInput,
  ComposerContextId,
  type SignedStatement,
  type Signer,
} from "@t3tools/contracts";
import {
  approvalFeedbackMessageId,
  approvalMessageId,
  approvalRequestAnswerValue,
  asyncAnswerMessageId,
  composeUserInputAnswerText,
  computeUserInputAnswerContextSha256,
  formatApprovalSignedText,
  userInputRequestAnswerValue,
} from "@t3tools/shared/questionAnswers";
import { canonicalAnswerSha256, computeContextSha256, sha256Hex } from "@t3tools/shared/signedText";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom } from "effect/reactivity";
import { RpcClientError } from "effect/rpc";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { signMailReplyBatch, type MailReplyToSign } from "./mailSigning.ts";
import * as MessageSigner from "../platform/messageSigner.ts";
import { isLostTransportCause, RpcPermissionGuard } from "../rpc/client.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import { shouldRetryThreadOutboxDelivery } from "../state/threadOutbox.ts";
import {
  MessageSigningFailedError,
  createFireCommands,
  signUserSubmission,
  editQueuedRun,
  forkSideChat,
  interruptThreadTurn,
  isMessageSigningFailedError,
  isQuickActionStale,
  pinThread,
  setThreadPriority,
  promoteQueuedRun,
  resolveGuestMessage,
  respondToThreadApproval,
  respondToThreadUserInput,
  revertThreadCheckpoint,
  resumeThreadQueue,
  signScheduledTaskUpsert,
  signFireInput,
  startThreadTurn,
  stopThreadSession,
} from "./commands.ts";
import {
  captureSignedAnswers,
  computeSignedAnswers,
  isOverridableMessageId,
  resolveMessageSignature,
  resolveQuestionAnswerSignature,
} from "./signedMessageHelpers.ts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";

const layerTestRandom = Layer.merge(
  MessageSigner.unavailableLayer,
  Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => new Uint8Array(size)),
  ),
);

class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "connected",
};

const makeSupervisor = Effect.fn("TestEnvironmentCommands.makeSupervisor")(function* (input: {
  readonly commands: OrchestrationV2Command[];
  readonly projects: ProjectMutation[];
  readonly launches?: OrchestrationV2ThreadLaunchInput[];
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly projectionRequests?: ThreadId[];
  readonly projectionInputs?: OrchestrationV2GetThreadProjectionInput[];
  readonly quickActions?: OrchestrationV2SendQuickActionInput[];
  readonly advertiseThreadStop?: boolean;
  readonly advertiseSignedMessages?: boolean;
  readonly advertiseSignedMailReplies?: boolean;
  readonly recordedOverrides?: Array<Record<string, unknown>>;
}) {
  const client = {
    [WS_METHODS.identityRecordOverride]: (overrideInput: Record<string, unknown>) =>
      Effect.sync(() => {
        input.recordedOverrides?.push(overrideInput);
        return overrideInput;
      }),
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        input.commands.push(command);
        return { sequence: input.commands.length };
      }),
    [ORCHESTRATION_V2_WS_METHODS.sendQuickAction]: (
      quickActionInput: OrchestrationV2SendQuickActionInput,
    ) =>
      Effect.sync((): OrchestrationV2SendQuickActionResult => {
        input.quickActions?.push(quickActionInput);
        return { type: "sent", sequence: 1 };
      }),
    [WS_METHODS.assetsPersistChatAttachments]: (uploadInput: {
      readonly attachments: ReadonlyArray<{
        readonly name: string;
        readonly mimeType: string;
        readonly sizeBytes: number;
      }>;
    }) =>
      Effect.sync(() => ({
        attachments: uploadInput.attachments.map((attachment): ChatAttachment => ({
          type: "file",
          id: `uploaded-${attachment.name}`,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        })),
      })),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (
      requestInput: OrchestrationV2GetThreadProjectionInput,
    ) =>
      Effect.sync(() => {
        input.projectionRequests?.push(requestInput.threadId);
        input.projectionInputs?.push(requestInput);
        return input.projection ?? v2Projection;
      }),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (launchInput: OrchestrationV2ThreadLaunchInput) =>
      Effect.sync(() => {
        input.launches?.push(launchInput);
        return {
          threadId: launchInput.threadId ?? v2ThreadId,
          projection: input.projection ?? v2Projection,
          resumed: false,
        };
      }),
    [WS_METHODS.projectsMutate]: (mutation: ProjectMutation) =>
      Effect.sync(() => {
        input.projects.push(mutation);
        return {
          id: mutation.projectId,
          title: mutation.type === "project.create" ? mutation.title : "Project",
          workspaceRoot:
            mutation.type === "project.create" ? mutation.workspaceRoot : "/workspace/project",
          repositoryIdentity: null,
          faviconPath: null,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-06-06T00:00:00.000Z",
          updatedAt: "2026-06-06T00:00:00.000Z",
          deletedAt: null,
        };
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          repositoryIdentity: true,
          ...(input.advertiseThreadStop === true ? { threadStop: true } : {}),
          ...(input.advertiseSignedMessages === true ? { signedMessages: true } : {}),
          ...(input.advertiseSignedMailReplies ? { mailboxSignedReplies: true } : {}),
        },
      },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(CONNECTED_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
});

describe("V2 environment commands", () => {
  it.effect("distinguishes sending a selected queued message from resuming queue order", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const threadId = ThreadId.make("thread-1");
      yield* resumeThreadQueue({
        commandId: CommandId.make("send-selected"),
        threadId,
        runId: RunId.make("selected"),
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
      yield* resumeThreadQueue({
        commandId: CommandId.make("resume-queue"),
        threadId,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        { type: "queued-run.start", commandId: "send-selected", threadId, runId: "selected" },
        { type: "queue.resume", commandId: "resume-queue", threadId },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each([
    ["no class, which keeps the thread's class", {}],
    ["a plain pin", { pinTags: [] }],
    ["a class", { pinTags: ["focus"] }],
  ] as const)("sends a pin with %s as given", ([, classes]) =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });

      yield* pinThread({
        commandId: CommandId.make("pin-command"),
        threadId: ThreadId.make("thread-1"),
        ...classes,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        { type: "thread.pin", commandId: "pin-command", threadId: "thread-1", ...classes },
      ]);
      expect("pinTags" in commands[0]!).toBe("pinTags" in classes);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["high", "normal", "low", "default"] as const)(
    "sets only the chosen priority, %s",
    (priority) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [] });
        const threadId = ThreadId.make("priority");
        yield* setThreadPriority({ threadId, priority, commandId: CommandId.make("choose") }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        expect(commands).toHaveLength(3);
        for (const tier of ["high", "normal", "low"]) {
          expect(commands).toContainEqual({
            type: "thread.tag.set",
            threadId,
            tag: `priority:${tier}`,
            tagged: tier === priority,
            commandId: `choose:${tier}`,
          });
        }
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("resolves run ordinal zero to the persisted thread-start checkpoint", () =>
    Effect.gen(function* () {
      const scopeId = CheckpointScopeId.make("checkpoint-scope-root");
      const repositoryScopeId = CheckpointScopeId.make("checkpoint-scope-repository");
      const checkpointId = CheckpointId.make("checkpoint-thread-start");
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        checkpoints: [
          {
            id: checkpointId,
            threadId: v2ThreadId,
            scopeId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make("refs/t3/thread-start"),
            status: "ready",
            files: [],
            capturedAt: v2Now,
          },
          // A tracked repository's first baseline, recorded after the thread's own.
          {
            id: CheckpointId.make("checkpoint-repository-start"),
            threadId: v2ThreadId,
            scopeId: repositoryScopeId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentCheckpointId: null,
            ordinalWithinScope: 0,
            appRunOrdinal: null,
            ref: CheckpointRef.make("refs/t3/repository-start"),
            status: "ready",
            files: [],
            capturedAt: v2Now,
          },
        ],
        checkpointScopes: [
          {
            id: repositoryScopeId,
            threadId: v2ThreadId,
            runId: null,
            nodeId: NodeId.make("node-run-1"),
            parentScopeId: scopeId,
            providerThreadId: null,
            kind: "manual",
            ordinalWithinParent: 1,
            advancesAppRunCount: false,
            cwd: "/workspace/api",
            label: "api",
            repositoryPath: "/workspace/api",
            createdAt: v2Now,
          },
        ],
      };
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

      yield* revertThreadCheckpoint({
        commandId: CommandId.make("rollback-thread-start"),
        threadId: v2ThreadId,
        turnCount: 0,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(commands).toEqual([
        {
          type: "checkpoint.rollback",
          commandId: "rollback-thread-start",
          threadId: v2ThreadId,
          scopeId,
          checkpointId,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("preserves an existing worktree and branch during first-message launch", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({ commands: [], projects: [], launches });

      yield* startThreadTurn({
        commandId: CommandId.make("launch-existing-worktree"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-existing-worktree"),
          role: "user",
          text: "Continue here",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        titleSeed: "Continue here",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("project-1"),
            title: "Thread",
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "feature",
            worktreePath: "/workspace/project-worktrees/feature",
            createdAt: "2026-06-20T00:00:00.000Z",
            group: { id: "group-1", name: "Launch" },
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(launches[0]).toMatchObject({
        threadId: v2ThreadId,
        title: "Continue here",
        generateTitle: true,
        // A group draft's thread starts in its group.
        group: { id: "group-1", name: "Launch" },
        workspaceStrategy: {
          type: "existing_worktree",
          worktreePath: "/workspace/project-worktrees/feature",
          branch: "feature",
        },
      });
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("sends title seed and delivery intent without fetching the full projection", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projectionRequests });

      for (const [mode, expectedType] of [
        ["start", "start_immediately"],
        ["queue", "queue_after_active"],
        ["auto", "start_immediately"],
        ["steer", "start_immediately"],
        ["restart", "start_immediately"],
      ] as const) {
        yield* startThreadTurn({
          commandId: CommandId.make(`command-${mode}`),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(`message-${mode}`),
            role: "user",
            text: mode,
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          titleSeed: mode,
          dispatchMode: mode,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(commands.at(-1)).toMatchObject({
          type: "message.dispatch",
          titleSeed: mode,
          dispatchMode: { type: expectedType },
          ...(mode === "queue" || mode === "start" ? {} : { deliveryIntent: mode }),
        });
      }
      expect(projectionRequests).toEqual([]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "sends fallback text only on empty manual continuations for servers without native resume",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [] });
        const resumedRunId = RunId.make("run-interrupted");

        yield* startThreadTurn({
          commandId: CommandId.make("command-resume-empty"),
          threadId: v2ThreadId,
          manualContinuationOfRunId: resumedRunId,
          message: {
            messageId: MessageId.make("message-resume-empty"),
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("command-resume-text"),
          threadId: v2ThreadId,
          manualContinuationOfRunId: resumedRunId,
          message: {
            messageId: MessageId.make("message-resume-text"),
            role: "user",
            text: "Keep going",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("command-start-empty"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("message-start-empty"),
            role: "user",
            text: "",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          dispatchMode: "start",
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(commands).toEqual([
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-resume-empty",
            threadId: v2ThreadId,
            manualContinuationOfRunId: resumedRunId,
            text: "Continue where you left off.",
            dispatchMode: { type: "start_immediately" },
          }),
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-resume-text",
            threadId: v2ThreadId,
            manualContinuationOfRunId: resumedRunId,
            text: "Keep going",
            dispatchMode: { type: "start_immediately" },
          }),
          expect.objectContaining({
            type: "message.dispatch",
            commandId: "command-start-empty",
            threadId: v2ThreadId,
            text: "",
            dispatchMode: { type: "start_immediately" },
          }),
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  // A dead socket reaches the caller as a protocol error, or as an interrupt when
  // the supervisor closes the session before the protocol reports the error.
  it.effect.each([
    [
      "protocol error",
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      }),
    ],
    ["session close", Effect.failCause(Cause.interrupt())],
  ] as const)("retries a message dispatch lost to a %s with the same command id", ([, loss]) =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const firstAttemptLost = yield* Deferred.make<void>();
      const lostClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            yield* Deferred.succeed(firstAttemptLost, undefined);
            return yield* loss;
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: lostClient }),
      );

      const sendFiber = yield* startThreadTurn({
        commandId: CommandId.make("command-lost-ack"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-lost-ack"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttemptLost);
      yield* SubscriptionRef.set(supervisor.session, Option.some(healthySession));
      const exit = yield* Fiber.await(sendFiber);

      expect(commands.map((command) => [command.type, command.commandId])).toEqual([
        ["message.dispatch", "command-lost-ack"],
        ["message.dispatch", "command-lost-ack"],
      ]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("a click whose answer got lost is the same click again, never a plain message", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const clicks: OrchestrationV2SendQuickActionInput[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const firstAttemptLost = yield* Deferred.make<void>();
      const answering = (answer: Effect.Effect<OrchestrationV2SendQuickActionResult>) =>
        Option.some({
          ...healthySession,
          client: {
            ...healthySession.client,
            [ORCHESTRATION_V2_WS_METHODS.sendQuickAction]: (
              click: OrchestrationV2SendQuickActionInput,
            ) => Effect.sync(() => clicks.push(click)).pipe(Effect.andThen(answer)),
          } as unknown as WsRpcProtocolClient,
        });
      yield* SubscriptionRef.set(
        supervisor.session,
        answering(
          SubscriptionRef.set(supervisor.session, Option.none()).pipe(
            Effect.andThen(Deferred.succeed(firstAttemptLost, undefined)),
            Effect.andThen(Effect.failCause(Cause.interrupt())),
          ),
        ),
      );
      const offer = {
        runId: RunId.make("run-offer"),
        actions: [{ id: "merge", label: "Merge it" }],
      };

      const sendFiber = yield* startThreadTurn({
        commandId: CommandId.make("command-click"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-click"),
          role: "user",
          text: "after lunch",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        quickAction: {
          offer,
          actionId: "merge",
          typed: "after lunch",
          clock: "12-hour",
          readAt: "2026-12-25T23:59:59.000Z",
          timeZone: "Europe/Warsaw",
        },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.flip,
        Effect.forkChild,
      );
      yield* Deferred.await(firstAttemptLost);
      yield* SubscriptionRef.set(supervisor.session, answering(Effect.succeed({ type: "stale" })));

      expect(isQuickActionStale(yield* Fiber.join(sendFiber))).toBe(true);
      expect(clicks).toHaveLength(2);
      expect(clicks[1]).toEqual(clicks[0]);
      expect(clicks[0]).toMatchObject({
        commandId: "command-click",
        messageId: "message-click",
        offer,
        actionId: "merge",
        typed: "after lunch",
        clock: "12-hour",
        readAt: "2026-12-25T23:59:59.000Z",
        timeZone: "Europe/Warsaw",
      });
      expect(commands).toEqual([]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("stops resending a message whose dispatch keeps losing the socket", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const dyingClient: WsRpcProtocolClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(
              supervisor.session,
              Option.some({ ...healthySession, client: dyingClient }),
            );
            return yield* new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            });
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: dyingClient }),
      );

      const exit = yield* startThreadTurn({
        commandId: CommandId.make("command-socket-killer"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-socket-killer"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.exit,
      );

      expect(commands.map((command) => command.commandId)).toEqual([
        "command-socket-killer",
        "command-socket-killer",
        "command-socket-killer",
      ]);
      assert(Exit.isFailure(exit));
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "RpcClientError" });
      // Callers keep the command id to resend it later rather than issuing a new command.
      expect(isLostTransportCause(exit.cause)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("fails a message dispatch the host never answers on a live socket", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const silentClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.sync(() => commands.push(command)).pipe(Effect.andThen(Effect.never)),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: silentClient }),
      );

      const sendFiber = yield* startThreadTurn({
        commandId: CommandId.make("command-unanswered"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-unanswered"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 minute");

      expect(sendFiber.pollUnsafe()).toBeDefined();
      expect((yield* Fiber.join(sendFiber))._tag).toBe("EnvironmentRpcUnavailableError");
      expect(commands.map((command) => command.commandId)).toEqual(["command-unanswered"]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("holds a lost message through reconnect backoff until disconnect", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const lostClient = {
        ...healthySession.client,
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
          Effect.gen(function* () {
            commands.push(command);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            return yield* new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "socket closed",
                cause: new Error("socket closed"),
              }),
            });
          }),
      } as unknown as WsRpcProtocolClient;
      const send = (resendAfterSocketLoss: boolean) =>
        Effect.gen(function* () {
          yield* SubscriptionRef.set(
            supervisor.session,
            Option.some({ ...healthySession, client: lostClient }),
          );
          return yield* startThreadTurn({
            commandId: CommandId.make(`command-host-gone-${resendAfterSocketLoss}`),
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make(`message-host-gone-${resendAfterSocketLoss}`),
              role: "user",
              text: "hello",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            resendAfterSocketLoss,
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.flip,
            Effect.forkChild,
          );
        });

      const optedOut = yield* send(false);
      expect((yield* Fiber.join(optedOut))._tag).toBe("RpcClientError");

      const waiting = yield* send(true);
      yield* SubscriptionRef.set(supervisor.state, {
        ...CONNECTED_STATE,
        phase: "backoff" as const,
      });
      yield* TestClock.adjust("2 minutes");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* SubscriptionRef.set(supervisor.state, AVAILABLE_CONNECTION_STATE);
      expect((yield* Fiber.join(waiting))._tag).toBe("RpcClientError");
      expect(commands.map((command) => command.commandId)).toEqual([
        "command-host-gone-false",
        "command-host-gone-true",
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  const turnSends = [
    {
      name: "new thread's first message",
      method: ORCHESTRATION_V2_WS_METHODS.launchThread,
      send: (commandId: CommandId) =>
        startThreadTurn({
          commandId,
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make(commandId),
            role: "user",
            text: "hi",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: ProjectId.make("project-1"),
              title: "Thread",
              modelSelection: v2Projection.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: "2026-06-20T00:00:00.000Z",
            },
          },
        }),
    },
    {
      name: "queued message sent now",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        resumeThreadQueue({ commandId, threadId: v2ThreadId, runId: RunId.make("queued") }),
    },
    {
      name: "side chat fork",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        forkSideChat({
          commandId,
          sourceThreadId: v2ThreadId,
          targetThreadId: ThreadId.make("side-chat"),
        }),
    },
    {
      name: "queued message steered",
      method: ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
      send: (commandId: CommandId) =>
        promoteQueuedRun({
          commandId,
          threadId: v2ThreadId,
          queuedRunId: RunId.make("queued"),
          targetRunId: RunId.make("running"),
        }),
    },
  ] as const;

  const sendFailingFirstAttempt = Effect.fn("TestEnvironmentCommands.sendFailingFirstAttempt")(
    function* (turnSend: (typeof turnSends)[number], failure: Effect.Effect<never, Refused>) {
      const supervisor = yield* makeSupervisor({ commands: [], projects: [], launches: [] });
      const healthySession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const attempts: string[] = [];
      const firstAttemptFailed = yield* Deferred.make<void>();
      const healthyMethod = (
        healthySession.client as unknown as Record<
          string,
          (input: unknown) => Effect.Effect<unknown>
        >
      )[turnSend.method]!;
      const failingClient = {
        ...healthySession.client,
        [turnSend.method]: (input: { readonly commandId: CommandId }) =>
          Effect.gen(function* () {
            attempts.push(input.commandId);
            if (attempts.length > 1) return yield* healthyMethod(input);
            yield* SubscriptionRef.set(supervisor.session, Option.none());
            yield* Deferred.succeed(firstAttemptFailed, undefined);
            return yield* failure;
          }),
      } as unknown as WsRpcProtocolClient;
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: failingClient }),
      );
      const sendFiber = yield* turnSend
        .send(CommandId.make("command-turn-send"))
        .pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkChild,
        );
      yield* Deferred.await(firstAttemptFailed);
      yield* SubscriptionRef.set(
        supervisor.session,
        Option.some({ ...healthySession, client: failingClient }),
      );
      return { exit: yield* Fiber.await(sendFiber), attempts };
    },
  );

  it.effect.each(turnSends)("resends a $name lost to a session close", (turnSend) =>
    Effect.gen(function* () {
      const { exit, attempts } = yield* sendFailingFirstAttempt(
        turnSend,
        Effect.failCause(Cause.interrupt()),
      );

      expect(attempts).toEqual(["command-turn-send", "command-turn-send"]);
      expect(Exit.isSuccess(exit)).toBe(true);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("doesn't resend a new thread's first message the server refused", () =>
    Effect.gen(function* () {
      const { exit, attempts } = yield* sendFailingFirstAttempt(
        turnSends[0],
        Effect.fail(new Refused()),
      );

      expect(attempts).toEqual(["command-turn-send"]);
      assert(Exit.isFailure(exit));
      expect(isLostTransportCause(exit.cause)).toBe(false);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("Stop with no run left ends the thread's pull request watches", () =>
    Effect.gen(function* () {
      const link = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent" as const,
        linkedAt: "2026-10-05T00:00:00.000Z",
        snapshot: null,
        stack: null,
      };
      const watch = {
        startedAt: "2026-10-05T00:00:00.000Z",
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-10-05T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const projection: OrchestrationV2ThreadProjection = {
        ...v2Projection,
        thread: {
          ...v2Projection.thread,
          pullRequests: [
            { ...link, number: 7, watch },
            { ...link, number: 8 },
            { ...link, number: 9, source: "stack-dismissed", watch },
          ],
        },
      };
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

      yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );

      expect(commands).toEqual([
        {
          type: "thread.pull-request.watch",
          commandId: expect.any(String),
          threadId: v2ThreadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 7,
          watching: false,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each(["waiting", "completed", "rolled_back"] as const)(
    "dispatches Stop for %s runs with background commands except rollback",
    (status) =>
      Effect.gen(function* () {
        const waitingRunId = RunId.make("run-waiting");
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          runs: [
            {
              id: waitingRunId,
              threadId: v2ThreadId,
              ordinal: 1,
              providerInstanceId: v2Projection.thread.providerInstanceId,
              modelSelection: v2Projection.thread.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message-waiting"),
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: v2Now,
              startedAt: v2Now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("background-command"),
              threadId: v2ThreadId,
              runId: waitingRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: v2Now,
              completedAt: null,
              updatedAt: v2Now,
              type: "command_execution",
              input: "vp run dev",
            },
          ],
        };
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({ commands, projects: [], projection });

        const result = yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );

        expect(result).toEqual({ sequence: status === "rolled_back" ? 0 : 1 });
        expect(commands).toEqual(
          status === "rolled_back"
            ? []
            : [
                {
                  type: "run.interrupt",
                  commandId: expect.any(String),
                  threadId: v2ThreadId,
                  runId: waitingRunId,
                  holdQueue: true,
                },
              ],
        );
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "a native subagent stop targets its owning run rather than holding the parent queue",
    () =>
      Effect.gen(function* () {
        const subagentId = NodeId.make("native-subagent");
        const runId = RunId.make("settled-owner-run");
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subagentId,
                threadId: v2ThreadId,
                runId,
                parentNodeId: NodeId.make("owner-node"),
                origin: "provider_native",
                createdBy: "agent",
                driver: ProviderDriverKind.make("claudeAgent"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                providerThreadId: null,
                childThreadId: ThreadId.make("native-child-thread"),
                nativeTaskRef: null,
                prompt: "Work",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("native-stop"),
          threadId: v2ThreadId,
          subagentId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(commands).toEqual([
          {
            type: "subagent.stop",
            commandId: "native-stop",
            threadId: v2ThreadId,
            runId,
            subagentId,
          },
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "an app-owned subagent stop asks the parent to clear an orphan, then stops the child",
    () =>
      Effect.gen(function* () {
        const subagentId = NodeId.make("app-owned-subagent");
        const runId = RunId.make("parent-run");
        const childThreadId = ThreadId.make("app-owned-child-thread");
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseThreadStop: true,
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subagentId,
                threadId: v2ThreadId,
                runId,
                parentNodeId: NodeId.make("owner-node"),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId,
                nativeTaskRef: null,
                prompt: "Work",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("lineage-stop"),
          threadId: v2ThreadId,
          subagentId,
          // A parent run must not be interrupted on the child thread.
          runId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        expect(commands).toEqual([
          {
            type: "subagent.stop",
            commandId: expect.any(String),
            threadId: v2ThreadId,
            runId,
            subagentId,
          },
          { type: "thread.stop", commandId: "lineage-stop", threadId: childThreadId },
        ]);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("stops a thread without relying on background work in the history window", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const projectionRequests: ThreadId[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        projectionRequests,
        advertiseThreadStop: true,
      });

      const result = yield* interruptThreadTurn({
        commandId: CommandId.make("stop-outside-history-window"),
        threadId: v2ThreadId,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(result).toEqual({ sequence: 1 });
      expect(projectionRequests).toEqual([]);
      expect(commands).toEqual([
        {
          type: "thread.stop",
          commandId: "stop-outside-history-window",
          threadId: v2ThreadId,
        },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "uses targeted projection field reads for stop, interrupt, revert, and worktree launch",
    () =>
      Effect.gen(function* () {
        const sessionId = ProviderSessionId.make("session-1");
        const subagentId = NodeId.make("subagent-targeted");
        const scopeId = CheckpointScopeId.make("scope-targeted");
        const checkpointId = CheckpointId.make("checkpoint-targeted");
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          providerSessions: [
            {
              id: sessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: v2Projection.thread.providerInstanceId,
              status: "ready",
              cwd: "/workspace/project",
              model: "gpt-5.4",
              capabilities: {
                sessions: {
                  supportsMultipleProviderThreadsPerSession: false,
                  supportsModelSwitchInSession: false,
                  supportsProviderSwitchingViaHandoff: false,
                  supportsRuntimeModeSwitchInSession: false,
                  pendingRequestsSurviveRestart: false,
                },
                threads: {
                  canCreateEmptyThread: false,
                  canReadThreadSnapshot: false,
                  canRollbackThread: false,
                  canForkThread: false,
                  canForkFromTurn: false,
                  canForkFromSubagentThread: false,
                  exposesNativeThreadId: false,
                },
                turns: {
                  exposesNativeTurnId: false,
                  emitsTurnStarted: false,
                  emitsTurnCompleted: false,
                  supportsInterrupt: false,
                  supportsActiveSteering: false,
                  supportsSteeringByInterruptRestart: false,
                  supportsQueuedMessages: false,
                  terminalStatusQuality: "none",
                },
                streaming: {
                  streamsAssistantText: false,
                  streamsReasoning: false,
                  streamsToolOutput: false,
                  streamsPlanText: false,
                  emitsMessageCompleted: false,
                },
                tools: {
                  exposesToolItemIds: false,
                  emitsToolStarted: false,
                  emitsToolCompleted: false,
                  emitsToolOutput: false,
                  supportsMcpTools: false,
                  supportsDynamicToolCallbacks: false,
                },
                approvals: {
                  supportsCommandApproval: false,
                  supportsFileReadApproval: false,
                  supportsFileChangeApproval: false,
                  supportsApplyPatchApproval: false,
                  approvalsHaveNativeRequestIds: false,
                  approvalCallbacksAreLiveOnly: false,
                  approvalsCanOriginateFromSubagents: false,
                },
                planning: {
                  emitsPlanUpdated: false,
                  emitsTodoList: false,
                  emitsProposedPlan: false,
                  supportsStructuredQuestions: false,
                  planDeltasHaveItemIds: false,
                },
                subagents: {
                  supportsSubagents: false,
                  exposesSubagentThreadIds: false,
                  emitsSubagentLifecycle: false,
                  canWaitForSubagents: false,
                  canCloseSubagents: false,
                  canForkSubagentThread: false,
                },
                context: {
                  acceptsSystemContext: false,
                  acceptsDeveloperContext: false,
                  acceptsSyntheticUserContext: false,
                  canGenerateSummaries: false,
                  canConsumeHandoffSummaries: false,
                  supportsDeltaHandoff: false,
                  supportsFullThreadHandoff: false,
                  maxRecommendedHandoffChars: null,
                },
                checkpointing: {
                  appCanCheckpointFilesystem: false,
                  supportsNestedCheckpointScopes: false,
                  providerCanRollbackConversation: false,
                  providerRollbackReturnsSnapshot: false,
                  providerCanReadConversationSnapshot: false,
                },
                identity: {
                  nativeThreadIds: "none",
                  nativeTurnIds: "none",
                  nativeItemIds: "none",
                  nativeRequestIds: "none",
                },
                runtimePolicy: { enforcement: "client-boundary" },
              },
              extensionStatuses: [],
              createdAt: v2Now,
              updatedAt: v2Now,
              lastError: null,
            },
          ],
          subagents: [
            {
              id: subagentId,
              threadId: v2ThreadId,
              runId: RunId.make("subagent-run"),
              parentNodeId: NodeId.make("owner-node"),
              origin: "provider_native",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: "Inspect",
              title: null,
              model: null,
              result: null,
              status: "running",
              startedAt: v2Now,
              completedAt: null,
              updatedAt: v2Now,
            },
          ],
          checkpoints: [
            {
              id: checkpointId,
              threadId: v2ThreadId,
              scopeId,
              runId: null,
              nodeId: NodeId.make("node-run-1"),
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make("refs/t3/start"),
              status: "ready",
              files: [],
              capturedAt: v2Now,
            },
          ],
        };
        const commands: OrchestrationV2Command[] = [];
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const projectionInputs: OrchestrationV2GetThreadProjectionInput[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          launches,
          projection,
          projectionInputs,
        });

        yield* stopThreadSession({
          commandId: CommandId.make("stop-session"),
          threadId: v2ThreadId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* interruptThreadTurn({
          commandId: CommandId.make("stop-subagent"),
          threadId: v2ThreadId,
          subagentId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* interruptThreadTurn({
          commandId: CommandId.make("stop-legacy"),
          threadId: v2ThreadId,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* revertThreadCheckpoint({
          commandId: CommandId.make("revert-ordinal"),
          threadId: v2ThreadId,
          turnCount: 0,
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("launch-worktree-cached"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-cached"),
            role: "user",
            text: "Start in worktree",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            existingThread: {
              projectId: v2Projection.thread.projectId,
              title: v2Projection.thread.title,
            },
            prepareWorktree: {
              projectCwd: "/workspace/project",
              baseBranch: "main",
            },
          },
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        yield* startThreadTurn({
          commandId: CommandId.make("launch-worktree-fallback"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-fallback"),
            role: "user",
            text: "Start in worktree",
            attachments: [],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            prepareWorktree: {
              projectCwd: "/workspace/project",
              baseBranch: "main",
            },
          },
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

        expect(projectionInputs).toEqual(
          [
            { fields: ["providerSessions"] },
            { fields: ["subagents"], subagentId },
            { fields: ["runs", "providerThreads", "turnItems"] },
            { fields: ["checkpoints", "checkpointScopes"], omitCheckpointFiles: true },
            { fields: [] },
          ].map((options) => ({
            threadId: v2ThreadId,
            acceptPrunedOffWindowMessages: true,
            ...options,
          })),
        );
        expect(launches).toHaveLength(2);
        expect(launches[0]?.reuseExistingThread).toBe(true);
        expect(launches[1]?.reuseExistingThread).toBe(true);
      }).pipe(Effect.provide(layerTestRandom)),
  );
});

it("requires thread operation permission for every fire command before connecting", () => {
  const runtime = Atom.runtime(
    Layer.effect(EnvironmentRegistry, Effect.die("Unexpected connection")),
  );
  const { fireSend, fireMove, fireRemind } = createFireCommands(runtime);
  for (const command of [fireSend, fireMove, fireRemind]) {
    expect(command.requiredScopes()).toEqual([AuthOrchestrationOperateScope]);
  }
});

describe("signed messages in client-runtime commands (A4, A5, A6)", () => {
  const FAKE_ARMORED = "-----BEGIN PGP SIGNATURE-----\nAAAA\n=AAAA\n-----END PGP SIGNATURE-----";

  const makeMockSigner = (options?: {
    readonly result?:
      | { readonly is: "signed"; readonly armored: string }
      | { readonly is: "unavailable"; readonly why: "client" | "no_key" }
      | { readonly is: "failed"; readonly message: string };
    readonly signedCalls?: Array<{ readonly statement: SignedStatement; readonly text: string }>;
    readonly resolveCalls?: number[];
    readonly requestedKeys?: Array<MessageSigner.MessageSignOptions | undefined>;
    readonly resolveResult?: MessageSigner.ActiveSigningKey;
  }) =>
    Layer.succeed(
      MessageSigner.MessageSigner,
      MessageSigner.MessageSigner.of({
        resolveKey: (key) =>
          Effect.sync(() => {
            options?.resolveCalls?.push(1);
            options?.requestedKeys?.push(key);
            if (options?.resolveResult) return options.resolveResult;
            if (options?.result?.is === "unavailable") {
              return options.result;
            }
            return {
              is: "available" as const,
              fingerprint: "A".repeat(40),
              signers: ["github:mira-example" as Signer],
            };
          }),
        sign: (statement, text, key) =>
          Effect.sync(() => {
            options?.requestedKeys?.push(key);
            options?.signedCalls?.push({ statement, text });
            return options?.result ?? { is: "signed", armored: FAKE_ARMORED };
          }),
      }),
    );

  it.effect("binds a fired submission to its original date and full view before sending", () =>
    Effect.gen(function* () {
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        advertiseSignedMessages: true,
      });
      const view = {
        version: 1,
        kind: "view",
        contextId: ComposerContextId.make("ctx-view"),
        label: "View",
        payload: { side: null, future: { title: "Review" } },
      } as const;
      const messageId = MessageId.make("fire");
      const firedAt = "2026-06-20T00:00:00.000Z";
      const signed = yield* signUserSubmission({
        kind: "message",
        threadId: v2ThreadId,
        messageId,
        date: firedAt,
        text: "Check this",
        originalAttachments: [],
        persistedAttachments: [],
        context: { version: 1, records: [view] },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provide(makeMockSigner()),
      );
      expect(signed?.statement).toMatchObject({
        to: { threadId: v2ThreadId, environmentId: TARGET.environmentId },
        date: firedAt,
        id: messageId,
        contextSha256: computeContextSha256([view]),
      });
    }),
  );

  it.effect("leaves external mail unsigned without asking a failing signer for a key", () =>
    Effect.gen(function* () {
      const supervisor = yield* makeSupervisor({
        commands: [],
        projects: [],
        advertiseSignedMessages: true,
        advertiseSignedMailReplies: true,
      });
      const resolveCalls: number[] = [];
      const mailId = MailId.make("11111111-1111-4111-8111-111111111111");
      const row = {
        messageId: MailMessageId.make("22222222-2222-4222-8222-222222222222"),
        lastSeen: 1,
        reply: { text: "Thanks", answers: {}, comments: [], files: [] },
      };
      const result = yield* signMailReplyBatch([
        {
          ...row,
          mail: {
            id: mailId,
            originalTitle: "External mail",
            messages: [
              {
                by: "agent",
                body: "Any thoughts?",
                at: "2026-01-01T00:00:00.000Z",
                id: MailMessageId.make("33333333-3333-4333-8333-333333333333"),
                seq: 1,
                files: [],
              },
            ],
            origin: {
              arrivedOver: { via: "this_machine", machine: "Mailbox" },
              claimed: {
                origin: "external",
                environmentId: TARGET.environmentId,
                machine: "External",
              },
            },
          },
        },
      ]).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provide(
          makeMockSigner({ resolveCalls, resolveResult: { is: "failed", message: "Key locked" } }),
        ),
      );
      expect(resolveCalls).toHaveLength(0);
      expect(result).toEqual([{ mailId, ...row }]);
    }),
  );

  it.effect(
    "signs only the recipient's share of each mail after the mailbox advertises support",
    () =>
      Effect.gen(function* () {
        const sender = EnvironmentId.make("remote-sender");
        const policy = ThreadId.make("policy-agent");
        const question = {
          id: "rule",
          header: "Rule",
          question: "Always allow?",
          askedBy: "policy_agent" as const,
          options: [{ label: "Ask next time" }, { label: "Always" }],
        };
        const entry: MailReplyToSign = {
          mail: {
            id: MailId.make("11111111-1111-4111-8111-111111111111"),
            originalTitle: "Deploy",
            origin: {
              arrivedOver: { via: "this_machine", machine: "Mailbox" },
              claimed: {
                origin: "internal",
                environmentId: sender,
                machine: "Sender",
                thread: { threadId: v2ThreadId, title: "Deployment" },
              },
            },
            policyTarget: { questionId: question.id, threadId: policy },
            messages: [
              {
                by: "agent",
                body: "Ship?",
                at: "2026-01-01T00:00:00.000Z",
                id: MailMessageId.make("33333333-3333-4333-8333-333333333333"),
                seq: 1,
                questions: [question],
                files: [],
              },
            ],
          },
          lastSeen: 1,
          messageId: MailMessageId.make("22222222-2222-4222-8222-222222222222"),
          basedOn: "2026-01-01T00:05:00.000Z",
          reply: {
            text: "Deploy now",
            answers: { rule: { picked: ["Ask next time"] } },
            comments: [],
            files: [],
          },
        };
        const signedCalls: Array<{ readonly statement: SignedStatement; readonly text: string }> =
          [];
        const resolveCalls: number[] = [];
        const requestedKeys: Array<MessageSigner.MessageSignOptions | undefined> = [];
        const run = Effect.fnUntraced(function* (
          advertiseSignedMailReplies: boolean,
          input: MailReplyToSign = entry,
        ) {
          const supervisor = yield* makeSupervisor({
            commands: [],
            projects: [],
            advertiseSignedMessages: true,
            advertiseSignedMailReplies,
          });
          return yield* signMailReplyBatch([input]).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provide(makeMockSigner({ signedCalls, resolveCalls, requestedKeys })),
          );
        });
        const [legacy] = yield* run(false);
        expect(legacy).toEqual({
          mailId: entry.mail.id,
          messageId: entry.messageId,
          reply: entry.reply,
          lastSeen: entry.lastSeen,
          basedOn: entry.basedOn,
        });
        expect(resolveCalls).toHaveLength(0);
        const [signed] = yield* run(true);
        expect(signed?.basedOn).toBe(entry.basedOn);
        expect(resolveCalls).toHaveLength(2);
        expect(
          requestedKeys.filter((key) => !key?.fingerprint).map((key) => key?.environmentId),
        ).toEqual([sender, TARGET.environmentId]);
        expect(signed?.signature?.statement).toMatchObject({
          id: `mail-reply:${entry.messageId}`,
          to: { environmentId: sender, threadId: v2ThreadId },
        });
        expect(signed?.policySignature?.statement).toMatchObject({
          id: `mail-reply:policy-agent:${entry.messageId}`,
          to: { environmentId: TARGET.environmentId, threadId: policy },
        });
        expect(signedCalls.map(({ text }) => text)).toEqual([
          "Deploy now",
          "Answer (Always allow?): Ask next time",
        ]);
        expect(signedCalls[0]?.statement.answers).not.toEqual(signedCalls[1]?.statement.answers);
        const beforeBasedOnChange = signedCalls.slice();
        const [withDifferentBasedOn] = yield* run(true, { ...entry, basedOn: null });
        expect(withDifferentBasedOn?.basedOn).toBeNull();
        expect(signedCalls.slice(2)).toEqual(beforeBasedOnChange);
      }),
  );

  it.effect(
    "signs a fired note for its exact destination and remains compatible without a signer",
    () =>
      Effect.gen(function* () {
        const supervisor = yield* makeSupervisor({
          commands: [],
          projects: [],
          advertiseSignedMessages: true,
        });
        const note = {
          commandId: CommandId.make("fire:one"),
          messageId: MessageId.make("fire-message"),
          threadId: v2ThreadId,
          firedAt: "2026-01-01T01:02:03.456Z",
          text: "Follow up on the train",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "view",
                contextId: ComposerContextId.make("fire-view"),
                label: "View",
                payload: { title: "Train" },
              },
            ],
          } as const,
          attachments: [],
        };
        const send = signFireInput(note).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        );
        expect(yield* send).toBe(note);
        expect(yield* send.pipe(Effect.provide(MessageSigner.unavailableLayer))).toBe(note);
        const signedCalls: Array<{ readonly statement: SignedStatement; readonly text: string }> =
          [];
        const signed = yield* send.pipe(Effect.provide(makeMockSigner({ signedCalls })));
        expect(signed.signature?.statement).toMatchObject({
          kind: "message",
          to: { environmentId: TARGET.environmentId, threadId: note.threadId },
          date: note.firedAt,
          contextSha256: computeContextSha256(note.context.records),
          id: note.messageId,
          files: [],
        });
        expect(signedCalls[0]?.text).toBe(note.text);
        expect(
          yield* send.pipe(
            Effect.provide(makeMockSigner({ result: { is: "failed", message: "locked" } })),
            Effect.flip,
          ),
        ).toBeInstanceOf(MessageSigningFailedError);
      }),
  );

  it("does not change the answer when another reply finishes during upload", () => {
    const messages = [{ id: "seen", role: "assistant", text: "original" }];
    const answers = captureSignedAnswers(messages);
    messages.push({ id: "later", role: "assistant", text: "not seen" });
    expect(answers()).toEqual([{ id: "seen", sha256: canonicalAnswerSha256("original") }]);
  });

  it("computes Answers for ordinary messages, swipe/Cite response records, and missing text (A5)", () => {
    const ordinary = computeSignedAnswers({
      messages: [
        { id: "u1", role: "user", text: "hi" },
        { id: "a1", role: "assistant", text: "first answer" },
        { id: "a2", role: "assistant", text: "still streaming", streaming: true },
      ],
    });
    expect(ordinary).toEqual([{ id: "a1", sha256: canonicalAnswerSha256("first answer") }]);

    const cited = computeSignedAnswers({
      messages: [
        { id: "a1", role: "assistant", text: "full text one" },
        { id: "a2", role: "assistant", text: "latest assistant", streaming: true },
      ],
      context: {
        version: 1,
        records: ["a1", "a1", "a2", "a-missing"].map((id, index) => ({
          version: 1,
          contextId: ComposerContextId.make(`ctx-${index}`),
          kind: "response",
          label: "Cite",
          itemId: TurnItemId.make(`item-${index}`),
          citation: {
            version: 1,
            environmentId: TARGET.environmentId,
            threadId: v2ThreadId,
            messageId: MessageId.make(id),
            text: "snippet",
            start: 0,
            end: 7,
            prefix: "",
            suffix: "",
          },
        })),
      },
    });
    expect(cited).toEqual([
      { id: "a1", sha256: canonicalAnswerSha256("full text one") },
      { id: "a2" },
      { id: "a-missing" },
    ]);
  });

  it.effect(
    "signs sends, launches, quick actions, fallback continuations, and queued edits when signedMessages is enabled, leaving older servers and guests untouched (A4, A5)",
    () =>
      Effect.gen(function* () {
        const legacyCommands: OrchestrationV2Command[] = [];
        const legacySignedCalls: Array<{
          readonly statement: SignedStatement;
          readonly text: string;
        }> = [];
        const legacyResolveCalls: number[] = [];
        const legacySupervisor = yield* makeSupervisor({
          commands: legacyCommands,
          projects: [],
          advertiseSignedMessages: false,
        });

        yield* startThreadTurn({
          commandId: CommandId.make("legacy-send"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-legacy"),
            role: "user",
            text: "hello legacy",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, legacySupervisor),
          Effect.provide(
            makeMockSigner({ signedCalls: legacySignedCalls, resolveCalls: legacyResolveCalls }),
          ),
        );

        expect(legacyResolveCalls).toEqual([]);
        expect(legacySignedCalls).toEqual([]);
        expect(legacyCommands).toHaveLength(1);
        expect("signature" in (legacyCommands[0] as Record<string, unknown>)).toBe(false);

        const commands: OrchestrationV2Command[] = [];
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const quickActions: OrchestrationV2SendQuickActionInput[] = [];
        const signedCalls: Array<{ readonly statement: SignedStatement; readonly text: string }> =
          [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          launches,
          quickActions,
          advertiseSignedMessages: true,
        });

        const handoffs: number[] = [];
        const fileBytes = new TextEncoder().encode("hello attachment");
        const fileSha = sha256Hex(fileBytes);
        const fileDataUrl = `data:image/png;base64,${Buffer.from(fileBytes).toString("base64")}`;
        const preUploadedSha = sha256Hex("pre-uploaded bytes");
        const messageContext = {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: ComposerContextId.make("ctx-file"),
              kind: "file" as const,
              label: "notes.txt",
              attachmentId: "pre-1",
              name: "notes.txt",
              mimeType: "text/plain",
              sizeBytes: 18,
            },
          ],
        };

        yield* startThreadTurn({
          commandId: CommandId.make("signed-send"),
          onDispatch: () => {
            handoffs.push(signedCalls.length, commands.length);
          },
          threadId: v2ThreadId,
          projectId: v2Projection.thread.projectId,
          answers: [{ id: "a1", sha256: canonicalAnswerSha256("prev reply") }],
          attachmentHashes: async () => ({ "pre-1": preUploadedSha }),
          message: {
            messageId: MessageId.make("msg-signed"),
            role: "user",
            text: "ship with files",
            attachments: [
              {
                type: "file",
                id: "pre-1",
                name: "notes.txt",
                mimeType: "text/plain",
                sizeBytes: 18,
              },
              {
                type: "image",
                name: "inline.png",
                mimeType: "image/png",
                sizeBytes: fileBytes.byteLength,
                dataUrl: fileDataUrl,
              },
            ],
            context: messageContext,
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        expect(commands).toHaveLength(1);
        const dispatchCmd = commands[0]!;
        assert(dispatchCmd.type === "message.dispatch");
        expect(dispatchCmd.signature).toBeDefined();
        expect(dispatchCmd.signature?.statement.files).toEqual([
          { sha256: preUploadedSha, name: "notes.txt" },
          { sha256: fileSha, name: "inline.png" },
        ]);
        expect(dispatchCmd.signature?.statement.contextSha256).toBe(
          computeContextSha256(messageContext.records, { "pre-1": preUploadedSha }),
        );
        expect(dispatchCmd.signature?.statement.answers).toEqual([
          { id: "a1", sha256: canonicalAnswerSha256("prev reply") },
        ]);
        expect(handoffs).toEqual([1, 0]);
        expect(signedCalls[0]?.text).toBe("ship with files");

        yield* startThreadTurn({
          commandId: CommandId.make("signed-launch"),
          threadId: ThreadId.make("thread-new-signed"),
          message: {
            messageId: MessageId.make("msg-launch"),
            role: "user",
            text: "launch signed thread",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: v2Projection.thread.projectId,
              title: "New thread",
              createdAt: "2026-01-01T00:00:00.000Z",
              modelSelection: v2Projection.thread.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            },
          },
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        expect(launches).toHaveLength(1);
        expect(launches[0]?.threadId).toBe(ThreadId.make("thread-new-signed"));
        expect(launches[0]?.initialMessage?.signature?.statement.to.threadId).toBe(
          ThreadId.make("thread-new-signed"),
        );

        yield* startThreadTurn({
          commandId: CommandId.make("signed-quick-action"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-qa"),
            role: "user",
            text: "1",
            attachments: [],
          },
          quickAction: {
            actionId: "qa-1",
            offer: {
              runId: RunId.make("run-qa"),
              actions: [
                {
                  id: "qa-1",
                  label: "Approve by noon",
                  moment: { at: "2026-01-01T12:00:00.000Z", writtenInLabel: "noon" },
                },
              ],
            },
            typed: "1",
            timeZone: "UTC",
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        expect(quickActions).toHaveLength(1);
        expect(quickActions[0]?.signature?.armored).toBe(FAKE_ARMORED);
        expect(quickActions[0]?.readAt).toBe(signedCalls[2]?.statement.date);
        expect(signedCalls[2]?.text).toContain("12:00");
        expect(signedCalls[2]?.text).toBe(
          quickActionMessageForClick(quickActions[0]!, Date.parse("2026-01-01T23:59:59Z"))?.text,
        );

        yield* startThreadTurn({
          commandId: CommandId.make("signed-continuation"),
          threadId: v2ThreadId,
          dispatchMode: "start",
          message: {
            messageId: MessageId.make("msg-cont"),
            role: "user",
            text: "",
            attachments: [],
          },
          manualContinuationOfRunId: RunId.make("run-prev"),
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        const contCmd = commands[1]!;
        assert(contCmd.type === "message.dispatch");
        expect(contCmd.text).toBe("Continue where you left off.");
        expect(signedCalls[3]?.text).toBe("");

        const editMsgId = MessageId.make("msg-queued-edit");
        yield* editQueuedRun({
          commandId: CommandId.make("signed-edit"),
          threadId: v2ThreadId,
          runId: RunId.make("run-queued"),
          edit: { messageId: editMsgId, attachments: [] },
          text: "edited words",
          createdAt: "2026-12-25T20:00:00.000Z",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        const editCmd = commands.find((c) => c.type === "queued-run.edit");
        assert.isDefined(editCmd);
        if (editCmd?.type === "queued-run.edit") {
          expect(editCmd.signature?.statement.kind).toBe("edit");
          expect(editCmd.signature?.statement.id).toBe(editMsgId);
          expect(editCmd.signature?.statement.date).toBe("2026-12-25T20:00:00.000Z");
        }

        const signedCountBeforeGuest = signedCalls.length;
        yield* resolveGuestMessage({
          commandId: CommandId.make("guest-approve"),
          threadId: v2ThreadId,
          guestMessageId: GuestMessageId.make("guest-1"),
          decision: "send",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(makeMockSigner({ signedCalls })),
        );
        expect(signedCalls.length).toBe(signedCountBeforeGuest);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("pins the selected signing key for both resolution and signature on queued edits", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        advertiseSignedMessages: true,
      });
      const requestedKeys: Array<MessageSigner.MessageSignOptions | undefined> = [];
      const fingerprint = "B".repeat(40);
      const projectId = ProjectId.make("project-edit");
      const edit = {
        threadId: v2ThreadId,
        runId: RunId.make("run-queued"),
        projectId,
        text: "edited",
        signingFingerprint: fingerprint,
      };
      yield* editQueuedRun({
        ...edit,
        edit: { messageId: MessageId.make("pinned-edit"), attachments: [] },
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provide(makeMockSigner({ requestedKeys })),
      );
      const expected = { environmentId: TARGET.environmentId, projectId, fingerprint };
      expect(requestedKeys).toEqual([expected, expected]);
      expect(commands).toMatchObject([
        { type: "queued-run.edit", signature: { armored: FAKE_ARMORED } },
      ]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect("rejects a pinned queued edit missing the message ID needed for signing", () =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        advertiseSignedMessages: true,
      });
      const noMessage = yield* Effect.exit(
        editQueuedRun({
          threadId: v2ThreadId,
          runId: RunId.make("run-queued"),
          text: "edited",
          signingFingerprint: "B".repeat(40),
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner()),
        ),
      );
      assert(Exit.isFailure(noMessage));
      expect(isMessageSigningFailedError(Cause.squash(noMessage.cause))).toBe(true);
      expect(commands).toHaveLength(0);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect.each([
    "unsigned requested",
    "no signer",
    "unsupported server",
    "key unavailable",
    "signer lost key",
    "unresolved quick action",
  ] as const)("never dispatches an unsigned pinned message with %s", (reason) =>
    Effect.gen(function* () {
      const commands: OrchestrationV2Command[] = [];
      const quickActions: OrchestrationV2SendQuickActionInput[] = [];
      const supervisor = yield* makeSupervisor({
        commands,
        projects: [],
        quickActions,
        advertiseSignedMessages: reason !== "unsupported server",
      });
      const signingFingerprint = "C".repeat(40);
      const signer =
        reason === "no signer"
          ? MessageSigner.unavailableLayer
          : makeMockSigner({
              ...(reason === "key unavailable" || reason === "signer lost key"
                ? { result: { is: "unavailable" as const, why: "no_key" as const } }
                : {}),
              ...(reason === "signer lost key"
                ? {
                    resolveResult: {
                      is: "available" as const,
                      fingerprint: signingFingerprint,
                      signers: ["github:test" as Signer],
                    },
                  }
                : {}),
            });
      let released = false;
      const exit = yield* Effect.exit(
        startThreadTurn({
          threadId: v2ThreadId,
          signingFingerprint,
          sendUnsigned: reason === "unsigned requested",
          onDispatch: () => {
            released = true;
          },
          message: {
            messageId: MessageId.make("pinned-message"),
            role: "user",
            text: "preserve this",
            attachments: [],
          },
          ...(reason === "unresolved quick action"
            ? {
                quickAction: {
                  actionId: "absent",
                  offer: {
                    runId: RunId.make("run-qa"),
                    actions: [{ id: "offered", label: "Approve" }],
                  },
                  typed: "1",
                  readAt: "2026-01-01T00:00:00.000Z",
                  timeZone: "UTC",
                },
              }
            : {}),
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
          Effect.provide(signer),
        ),
      );
      assert(Exit.isFailure(exit));
      const error = Cause.squash(exit.cause);
      expect(isMessageSigningFailedError(error)).toBe(true);
      expect(shouldRetryThreadOutboxDelivery(error)).toBe(false);
      expect(released).toBe(false);
      expect(commands).toEqual([]);
      expect(quickActions).toEqual([]);
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "handles unavailable, failed (MessageSigningFailedError), sendUnsigned, and outbox non-retry (A6)",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseSignedMessages: true,
        });

        yield* startThreadTurn({
          commandId: CommandId.make("unavail-send"),
          threadId: v2ThreadId,
          message: {
            messageId: MessageId.make("msg-unavail"),
            role: "user",
            text: "no key yet",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ result: { is: "unavailable", why: "no_key" } })),
        );
        expect(commands).toHaveLength(1);
        expect("signature" in (commands[0] as Record<string, unknown>)).toBe(false);

        const releases: number[] = [];
        const failedExit = yield* Effect.exit(
          startThreadTurn({
            commandId: CommandId.make("failed-send"),
            onDispatch: () => {
              releases.push(1);
            },
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make("msg-failed"),
              role: "user",
              text: "keep me in composer",
              attachments: [],
            },
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provide(
              makeMockSigner({ result: { is: "failed", message: "Keychain locked" } }),
            ),
          ),
        );
        assert(Exit.isFailure(failedExit));
        const failureError = Cause.squash(failedExit.cause);
        assert.isTrue(isMessageSigningFailedError(failureError));
        expect((failureError as MessageSigningFailedError).message).toBe("Keychain locked");
        expect(commands).toHaveLength(1);
        expect(releases).toEqual([]);
        expect(shouldRetryThreadOutboxDelivery(failureError)).toBe(false);

        const signedCalls: Array<{ readonly statement: SignedStatement; readonly text: string }> =
          [];
        yield* startThreadTurn({
          commandId: CommandId.make("send-unsigned"),
          threadId: v2ThreadId,
          sendUnsigned: true,
          message: {
            messageId: MessageId.make("msg-unsigned"),
            role: "user",
            text: "send anyway",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(
            makeMockSigner({
              signedCalls,
              result: { is: "failed", message: "Keychain locked" },
            }),
          ),
        );
        expect(signedCalls).toEqual([]);
        expect(commands).toHaveLength(2);
        expect("signature" in (commands[1] as Record<string, unknown>)).toBe(false);
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it("extracts Answers from serialized swipe and Cite assistant citations in outgoing prompt text (A5)", () => {
    const citationA = serializeAssistantCitation({
      version: 1,
      environmentId: TARGET.environmentId,
      threadId: v2ThreadId,
      messageId: MessageId.make("a1"),
      text: "alpha",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    });
    const citationC = serializeAssistantCitation({
      version: 1,
      environmentId: TARGET.environmentId,
      threadId: v2ThreadId,
      messageId: MessageId.make("a3"),
      text: "gamma",
      start: 0,
      end: 5,
      prefix: "",
      suffix: "",
    });
    const messages = [
      { id: "a1", role: "assistant", text: "alpha reply" },
      { id: "a2", role: "assistant", text: "beta newer reply" },
      { id: "a3", role: "assistant", text: "gamma reply" },
    ];
    const answers = captureSignedAnswers(messages);
    expect(answers(undefined, `${citationA}\nyes`)).toEqual([
      { id: "a1", sha256: canonicalAnswerSha256("alpha reply") },
    ]);
    expect(answers(undefined, `${citationA} and ${citationC}`)).toEqual([
      { id: "a1", sha256: canonicalAnswerSha256("alpha reply") },
      { id: "a3", sha256: canonicalAnswerSha256("gamma reply") },
    ]);
  });

  it.effect(
    "chooses a strictly later Date when editing a queued message whose prior signed Date is not behind the clock (A4)",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseSignedMessages: true,
        });
        const futurePrev = "2099-12-31T23:59:59.000Z";
        yield* editQueuedRun({
          commandId: CommandId.make("monotonic-edit"),
          threadId: v2ThreadId,
          runId: RunId.make("run-monotonic"),
          previousDate: futurePrev as never,
          edit: { messageId: MessageId.make("msg-monotonic"), attachments: [] },
          text: "edited after clock skew",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner()),
        );
        const editCmd = commands.find((c) => c.type === "queued-run.edit");
        assert.isDefined(editCmd);
        if (editCmd?.type === "queued-run.edit") {
          expect(editCmd.signature?.statement.date).toBe("2099-12-31T23:59:59.001Z");
        }
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "signs approvals (with options hash and feedback), question answers (live, message, and attachments), and scheduled task upserts",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseSignedMessages: true,
        });
        const signedCalls: Array<{ readonly statement: SignedStatement; readonly text: string }> =
          [];
        const requestId = RuntimeRequestId.make("req-approval-1");
        const approvalOptions = [
          { decision: "accept" as const, label: "Allow once" },
          { decision: "acceptForSession" as const, label: "Allow for session" },
          { decision: "decline" as const, label: "Deny" },
        ];

        yield* respondToThreadApproval({
          commandId: CommandId.make("cmd-approve-feedback"),
          threadId: v2ThreadId,
          projectId: ProjectId.make("project-1"),
          requestId,
          decision: "accept",
          feedback: "Only touch staging",
          approval: {
            requestKind: "command",
            title: "Run migration",
            prompt: "pnpm migrate:staging",
            options: approvalOptions,
          },
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        const approveCmd = commands[0]!;
        assert(approveCmd.type === "runtime-request.respond");
        expect(approveCmd.signature?.armored).toBe(FAKE_ARMORED);
        expect(approveCmd.signature?.statement.kind).toBe("approval");
        expect(approveCmd.signature?.statement.id).toBe(approvalMessageId(requestId));
        expect(approveCmd.signature?.statement.to).toEqual({
          environmentId: TARGET.environmentId,
          threadId: v2ThreadId,
        });
        const expectedApprovalText = formatApprovalSignedText({
          decision: "accept",
          options: approvalOptions,
          feedback: "Only touch staging",
        });
        expect(signedCalls[0]?.text).toBe(expectedApprovalText);
        expect(approveCmd.signature?.statement.answers).toEqual([
          {
            id: requestId,
            sha256: approvalRequestAnswerValue({
              requestKind: "command",
              title: "Run migration",
              prompt: "pnpm migrate:staging",
              options: approvalOptions,
            }).sha256,
          },
        ]);

        const declineCmdId = CommandId.make("cmd-decline-plain");
        yield* respondToThreadApproval({
          commandId: declineCmdId,
          threadId: v2ThreadId,
          requestId: RuntimeRequestId.make("req-approval-2"),
          decision: "decline",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ signedCalls })),
        );
        const declineCmd = commands[1]!;
        assert(declineCmd.type === "runtime-request.respond");
        expect(declineCmd.signature?.statement.kind).toBe("approval");
        expect(signedCalls[1]?.text).toBe("Decline");

        const failedApproval = yield* Effect.exit(
          respondToThreadApproval({
            commandId: CommandId.make("cmd-approve-fail"),
            threadId: v2ThreadId,
            requestId: RuntimeRequestId.make("req-approval-3"),
            decision: "accept",
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provide(
              makeMockSigner({ result: { is: "failed", message: "Touch ID denied" } }),
            ),
          ),
        );
        assert(Exit.isFailure(failedApproval));
        assert.isTrue(isMessageSigningFailedError(Cause.squash(failedApproval.cause)));

        yield* respondToThreadApproval({
          commandId: CommandId.make("cmd-approve-unsigned"),
          threadId: v2ThreadId,
          requestId: RuntimeRequestId.make("req-approval-3"),
          decision: "accept",
          sendUnsigned: true,
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ result: { is: "failed", message: "Touch ID denied" } })),
        );
        const unsignedApprove = commands[2]!;
        assert(unsignedApprove.type === "runtime-request.respond");
        expect(unsignedApprove.signature).toBeUndefined();

        const questionReqId = RuntimeRequestId.make("req-question-1");
        const questions = [
          {
            id: "env",
            header: "Target",
            question: "Which environment?",
            options: [
              { label: "Staging", description: "Safe" },
              { label: "Production", description: "Live" },
            ],
          },
        ];
        const imageAttachment = {
          type: "image" as const,
          id: "att-1" as ChatAttachment["id"],
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const fileHash = sha256Hex("png-bytes");

        const missingHashExit = yield* Effect.exit(
          respondToThreadUserInput({
            commandId: CommandId.make("cmd-question-missing-hash"),
            threadId: v2ThreadId,
            projectId: ProjectId.make("project-1"),
            requestId: questionReqId,
            answers: { env: "Staging" },
            questions,
            responseMode: "live",
            attachmentsByQuestionId: { env: [imageAttachment] },
            attachmentHashes: () => Promise.resolve({}),
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provide(makeMockSigner({ signedCalls })),
          ),
        );
        assert(Exit.isFailure(missingHashExit));
        const missingHashErr = Cause.squash(missingHashExit.cause);
        assert.isTrue(isMessageSigningFailedError(missingHashErr));
        expect((missingHashErr as { i18nMessage?: unknown }).i18nMessage).toBeDefined();

        yield* respondToThreadUserInput({
          commandId: CommandId.make("cmd-question-live"),
          threadId: v2ThreadId,
          projectId: ProjectId.make("project-1"),
          requestId: questionReqId,
          answers: { env: "Staging" },
          questions,
          responseMode: "live",
          attachmentsByQuestionId: { env: [imageAttachment] },
          attachmentHashes: () => Promise.resolve({ [imageAttachment.id]: fileHash }),
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ signedCalls })),
        );

        const questionCmd = commands[3]!;
        assert(questionCmd.type === "runtime-request.respond");
        expect(questionCmd.signature?.statement.kind).toBe("answer");
        expect(questionCmd.signature?.statement.id).toBe(asyncAnswerMessageId(questionReqId));
        expect(questionCmd.signature?.statement.files).toEqual([
          { name: "shot.png", sha256: fileHash },
        ]);
        expect(questionCmd.signature?.statement.answers).toEqual([
          {
            id: questionReqId,
            sha256: userInputRequestAnswerValue(questions).sha256,
          },
        ]);
        expect(questionCmd.signature?.statement.contextSha256).toBe(
          computeUserInputAnswerContextSha256({
            questions,
            answers: { env: "Staging" },
            attachmentsByQuestionId: { env: [imageAttachment] },
            attachmentHashes: { [imageAttachment.id]: fileHash },
          }),
        );
        const liveComposed = composeUserInputAnswerText({
          answers: { env: "Staging" },
          questions,
          mode: "live",
        });
        assert(liveComposed.ok);
        expect(signedCalls[2]?.text).toBe(liveComposed.text);

        const msgReqId = RuntimeRequestId.make("req-question-msg");
        yield* respondToThreadUserInput({
          commandId: CommandId.make("cmd-question-msg"),
          threadId: v2ThreadId,
          requestId: msgReqId,
          answers: { env: "Staging" },
          questions,
          responseMode: "message",
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ signedCalls })),
        );
        const msgComposed = composeUserInputAnswerText({
          answers: { env: "Staging" },
          questions,
          mode: "message",
        });
        assert(msgComposed.ok);
        expect(signedCalls[3]?.text).toBe(msgComposed.text);

        const scheduleBase: ScheduledTaskUpsertInput = {
          title: "Nightly audit",
          prompt: "Check staging",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project-1"),
          workspaceStrategy: { type: "root" },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        };
        const signedSchedule = yield* signScheduledTaskUpsert(scheduleBase).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ signedCalls })),
        );
        expect(signedSchedule.id).toBeDefined();
        expect(signedSchedule.signature?.statement.kind).toBe("schedule");
        expect(signedSchedule.signature?.statement.id).toBe(MessageId.make(signedSchedule.id!));
        expect(signedSchedule.signature?.statement.to).toEqual({
          environmentId: TARGET.environmentId,
          threadId: ThreadId.make(signedSchedule.id!),
        });
        expect(signedCalls[4]?.text).toBe("Check staging");

        const keptSchedule = yield* signScheduledTaskUpsert({
          ...scheduleBase,
          id: ScheduledTaskId.make("task-existing"),
          keepExistingSignature: true,
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ signedCalls })),
        );
        expect(keptSchedule.signature).toBeUndefined();
        expect(signedCalls).toHaveLength(5);

        const unsignedSchedule = yield* signScheduledTaskUpsert({
          ...scheduleBase,
          id: ScheduledTaskId.make("task-unsigned"),
          sendUnsigned: true,
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(makeMockSigner({ result: { is: "failed", message: "Keychain locked" } })),
        );
        expect(unsignedSchedule.signature).toBeUndefined();
      }).pipe(Effect.provide(layerTestRandom)),
  );

  it("resolves approval and question answer signatures from their single source of truth and blocks overrides on answered requests", () => {
    const reqId = RuntimeRequestId.make("req-helper-1");
    const sig: MessageSignature = {
      statement: {
        version: 1,
        signers: ["github:mreed-acme" as Signer],
        to: { environmentId: TARGET.environmentId, threadId: v2ThreadId },
        id: approvalMessageId(reqId),
        date: "2026-12-25T10:00:00.000Z" as never,
        kind: "approval",
        files: [],
      },
      armored: FAKE_ARMORED,
      fingerprint: "A".repeat(40),
      checkedAt: "2026-12-25T10:00:01.000Z" as never,
      verdict: { is: "valid" },
    };
    const answerSig: MessageSignature = {
      ...sig,
      statement: {
        ...sig.statement,
        id: asyncAnswerMessageId(reqId),
        kind: "answer",
        answers: [{ id: reqId, sha256: "0".repeat(64) }],
      },
    };
    const editedReqId = RuntimeRequestId.make("req-helper-edited");
    const editedAnswerSig: MessageSignature = {
      ...sig,
      statement: {
        ...sig.statement,
        id: asyncAnswerMessageId(editedReqId),
        kind: "edit",
      },
    };
    const runtimeRequest: OrchestrationV2RuntimeRequest = {
      id: reqId,
      nodeId: NodeId.make("node-1"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "command",
      status: "resolved",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("sess-1"),
      },
      signature: sig,
      createdAt: v2Now,
      resolvedAt: v2Now,
    };
    const feedbackMsg: OrchestrationV2ConversationMessage = {
      id: approvalFeedbackMessageId(reqId),
      threadId: v2ThreadId,
      runId: null,
      nodeId: null,
      role: "user",
      createdBy: "user",
      creationSource: "web",
      text: "Only staging",
      attachments: [],
      streaming: false,
      createdAt: v2Now,
      updatedAt: v2Now,
    };
    const answerMsg: OrchestrationV2ConversationMessage = {
      ...feedbackMsg,
      id: asyncAnswerMessageId(reqId),
      text: "Staging",
      signature: answerSig,
    };
    const editedAnswerMsg: OrchestrationV2ConversationMessage = {
      ...feedbackMsg,
      id: asyncAnswerMessageId(editedReqId),
      text: "Edited queued text",
      signature: editedAnswerSig,
    };
    const projection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runtimeRequests: [runtimeRequest],
      messages: [feedbackMsg, answerMsg, editedAnswerMsg],
    };

    expect(resolveMessageSignature(feedbackMsg, projection.runtimeRequests)).toBe(sig);
    expect(resolveMessageSignature(answerMsg, projection.runtimeRequests)).toBe(answerSig);
    expect(resolveQuestionAnswerSignature(reqId, projection.messages)).toBe(answerSig);
    expect(resolveQuestionAnswerSignature(editedReqId, projection.messages)).toBeUndefined();

    expect(isOverridableMessageId(MessageId.make("msg-normal"))).toBe(true);
    expect(isOverridableMessageId(asyncAnswerMessageId(reqId))).toBe(false);
    expect(isOverridableMessageId(approvalMessageId(reqId))).toBe(false);
    expect(isOverridableMessageId(approvalFeedbackMessageId(reqId))).toBe(false);
  });

  it.effect(
    "Item 6: signs replacement overrides with requested fingerprint, relies on server recording (no client identityRecordOverride), and uses translatable signing errors",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const recordedOverrides: Array<Record<string, unknown>> = [];
        const supervisor = yield* makeSupervisor({
          commands,
          projects: [],
          advertiseSignedMessages: true,
          recordedOverrides,
        });
        const targetRef = {
          environmentId: TARGET.environmentId,
          threadId: v2ThreadId,
          messageId: MessageId.make("msg-old"),
        };

        const unsignedExit = yield* Effect.exit(
          startThreadTurn({
            commandId: CommandId.make("replace-unsigned"),
            threadId: v2ThreadId,
            sendUnsigned: true,
            overrides: targetRef,
            message: {
              messageId: MessageId.make("msg-replace-unsigned"),
              role: "user",
              text: "Cannot replace unsigned",
              attachments: [],
            },
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          } as never).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provide(makeMockSigner()),
          ),
        );
        assert(Exit.isFailure(unsignedExit));
        const unsignedErr = Cause.squash(unsignedExit.cause);
        assert.isTrue(isMessageSigningFailedError(unsignedErr));
        expect((unsignedErr as { i18nMessage?: unknown }).i18nMessage).toBeDefined();
        expect(commands).toHaveLength(0);
        expect(recordedOverrides).toHaveLength(0);

        const unavailExit = yield* Effect.exit(
          startThreadTurn({
            commandId: CommandId.make("replace-unavail"),
            threadId: v2ThreadId,
            overrides: targetRef,
            message: {
              messageId: MessageId.make("msg-replace-unavail"),
              role: "user",
              text: "Cannot replace without key",
              attachments: [],
            },
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          } as never).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provide(makeMockSigner({ result: { is: "unavailable", why: "no_key" } })),
          ),
        );
        assert(Exit.isFailure(unavailExit));
        const unavailErr = Cause.squash(unavailExit.cause);
        assert.isTrue(isMessageSigningFailedError(unavailErr));
        expect((unavailErr as { i18nMessage?: unknown }).i18nMessage).toBeDefined();
        expect(commands).toHaveLength(0);

        const signedCalls: Array<{ readonly statement: SignedStatement; readonly text: string }> =
          [];
        const requestedKeys: Array<MessageSigner.MessageSignOptions | undefined> = [];
        const customSigner = Layer.succeed(
          MessageSigner.MessageSigner,
          MessageSigner.MessageSigner.of({
            resolveKey: (options) => {
              requestedKeys.push(options);
              return Effect.succeed({
                is: "available" as const,
                signers: ["github:mara-vance" as never],
                fingerprint: options?.fingerprint ?? "FP-DEFAULT",
              });
            },
            sign: (statement, text, options) => {
              requestedKeys.push(options);
              signedCalls.push({ statement, text });
              return Effect.succeed({
                is: "signed" as const,
                armored: "-----BEGIN PGP SIGNATURE-----",
              });
            },
          }),
        );
        yield* startThreadTurn({
          commandId: CommandId.make("replace-signed"),
          threadId: v2ThreadId,
          overrides: targetRef,
          signingFingerprint: "FP-MATCHING-PERSON",
          message: {
            messageId: MessageId.make("msg-replace-signed"),
            role: "user",
            text: "Use the new threshold instead",
            attachments: [],
          },
          modelSelection: v2Projection.thread.modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        } as never).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(customSigner),
        );
        expect(commands).toHaveLength(1);
        expect(signedCalls).toHaveLength(1);
        expect(signedCalls[0]?.statement.overrides).toEqual(targetRef);
        const requestedKey = {
          environmentId: TARGET.environmentId,
          fingerprint: "FP-MATCHING-PERSON",
        };
        expect(requestedKeys).toEqual([requestedKey, requestedKey]);
        expect(recordedOverrides).toHaveLength(0);
      }).pipe(Effect.provide(layerTestRandom)),
  );
});
