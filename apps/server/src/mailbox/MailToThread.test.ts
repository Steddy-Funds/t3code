import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthSessionId,
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  GuestMessageId,
  MailFileName,
  type ComposerAction,
  type MailDelivery,
  type MailDraft,
  type MailReply,
  type MailUserMessage,
  type MailWait,
  type MessageSignature,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadHandoff,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  type SignatureVerdict,
  ThreadId,
  TurnItemId,
  UNTYPED_MESSAGE_CONTEXT,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { signedBlock } from "@t3tools/shared/signedText";
import { verifyMessageSignature } from "@t3tools/shared/signatureVerify";
import { signRosterEntry } from "@t3tools/shared/signatureVerify.testkit";
import { breakMentions } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeProviderSession, makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  createAttachmentId,
  createPendingAttachmentId,
  createDeterministicAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as QuickActions from "../orchestration-v2/QuickActions.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { key as testSigningKey, signed } from "../identity/signing.testkit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { isUserMessage } from "../threadRecords/userWords.ts";
import { agent, senderMachine } from "./LinkedMachines.testkit.ts";
import {
  at,
  colour,
  envelopeOf,
  key,
  mailId,
  messageIdOf,
  overLink,
  says,
  setTime,
  signedReply,
  untilMailIs,
  words,
} from "./Mailbox.testkit.ts";
import type { MailCaller } from "./MailOutbox.ts";
import { mailScreenedIn } from "./mailScreenerChat.ts";
import { findMailIn } from "./mailSentFromHere.ts";

const layerDatabase = SqlitePersistence.layerMemory;
const { threadId } = agent;
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");

const letItGoOn: ComposerAction = { id: "go-on:125", label: "Let it go on, to $125" };
interface GoOn {
  offered: ComposerAction;
  readonly taken: Array<{ readonly actionId: string; readonly text: string }>;
  findMail: ReturnType<typeof findMailIn>;
}

const makeProvider = Effect.gen(function* () {
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: Array<string> = [];
  const steered: Array<string> = [];
  const provider = {
    events,
    started,
    steered,
    capabilities: CodexProviderCapabilities as OrchestrationV2ProviderCapabilities,
  };
  const adapter = {
    instanceId,
    driver,
    getCapabilities: () => Effect.sync(() => provider.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: Effect.fnUntraced(function* (input) {
      const { providerSessionId } = input;
      const now = yield* DateTime.now;
      const begin: ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"] = ({
        message,
        attemptId,
        providerThread,
        rootNodeId,
        providerTurnOrdinal,
      }) => {
        started.push(message.text);
        return Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: ProviderTurnId.make(`provider-turn:${attemptId}`),
            providerThreadId: providerThread.id,
            nodeId: rootNodeId,
            runAttemptId: attemptId,
            nativeTurnRef: { driver, nativeId: `native:${attemptId}`, strength: "strong" },
            ordinal: providerTurnOrdinal,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        }).pipe(Effect.asVoid);
      };
      return {
        instanceId,
        driver,
        providerSessionId,
        providerSession: makeProviderSession(providerSessionId, now, {
          driver,
          providerInstanceId: instanceId,
          capabilities: provider.capabilities,
        }),
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) =>
          Effect.succeed(
            makeProviderThread(
              threadId,
              ProviderThreadId.make(`provider-thread:${threadId}`),
              now,
              {
                driver,
                providerInstanceId: instanceId,
                providerSessionId,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              },
            ),
          ),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: begin,
        resumeTurn: (input) => begin(ProviderAdapter.resumeTurnInput(input)),
        steerTurn: ({ message }) => Effect.sync(() => void steered.push(message.text)),
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      };
    }),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
  const goOn: GoOn = {
    offered: letItGoOn,
    taken: [],
    findMail: () => Effect.succeed(null),
  };
  const source: QuickActions.QuickActionSource = {
    actionsFor: () =>
      Effect.sync(() => ({ runId: RunId.make("run:stopped"), actions: [goOn.offered] })),
    onClick: (thread, actionId, text) =>
      Effect.sync(() => {
        goOn.taken.push({ actionId, text });
        return thread;
      }),
  };
  const layerThreads = Layer.merge(
    layerDatabase,
    ProviderReplayHarness.layerWithRegistry(
      { name: "mail-to-thread" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(QuickActions.QuickActionSourcesBeforeStored, [source]),
          Layer.succeed(QuickActions.FindMailSentFromHere, (id) =>
            Effect.suspend(() => goOn.findMail(id)),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(NodeCrypto.layer));
  return { provider, goOn, layerThreads };
});

const inADraft = {
  title: "Pick a colour",
  body: "It is for the door.",
  kind: "today",
  questions: [colour],
} as const;
const stopped = {
  title: "Stopped at $100",
  body: "The thread used what it had.",
  kind: "today",
  questions: [],
  actions: [letItGoOn],
} as const;
const goesOn = (text = "") => words(text, { action: letItGoOn });
const blue = (text = "") => words(text, { answers: { colour: { picked: ["Blue"] } } });
const elsewhere = {
  handoffId: "handoff-1",
  environmentId: EnvironmentId.make("environment-attic"),
  label: "Attic",
} as const;
const there = ThreadId.make("thread-there");
const policyThreadId = ThreadId.make("thread-policy");
const doors = ThreadId.make("thread-doors");

type TurnTerminal =
  | { readonly status: "completed" | "interrupted"; readonly failure: null }
  | Pick<
      Extract<ProviderAdapter.ProviderAdapterEvent, { type: "turn.terminal"; status: "failed" }>,
      "status" | "failure" | "failureItemOrdinal"
    >;
type PeerCall = Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0];
type MessageCommand = QuickActions.MessageDispatchCommand;

type Provider = Effect.Success<typeof makeProvider>["provider"];

const linkRefuses = (threadId: ThreadId): MailWait => ({
  reason: "link_access",
  thread: { environmentId: elsewhere.environmentId, threadId },
});

const waitsForSignedOnly = (threadId: ThreadId): MailDelivery => ({
  reached: "not_yet",
  waits: {
    reason: "signed_only",
    signedOnly: { reason: "unsigned" },
    thread: { environmentId: EnvironmentId.make("environment-laptop"), threadId },
  },
});

const refusalWhereItMoved = {
  archived: "thread_not_sendable",
  gone: "thread_not_found",
  "out of reach": "capability_denied",
  silent: "orchestration_error",
} as const;

const makeWorld = Effect.fn("makeWorld")(function* (
  provider: Provider,
  goOn: GoOn,
  options?: {
    readonly generateMailMessage?: TextGeneration.TextGeneration["Service"]["generateMailMessage"];
  },
) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const looks = yield* Queue.unbounded<void>();
  const screeners = yield* Queue.unbounded<ThreadId>();
  const calls: Array<PeerCall> = [];
  const sent: Array<string> = [];
  const clicks: Array<QuickActions.QuickActionClick | undefined> = [];
  const next: {
    is: (command: MessageCommand) => MessageCommand;
    movedIs: keyof typeof refusalWhereItMoved | "open";
  } = { is: (command) => command, movedIs: "open" };
  const receipts = Context.get(
    yield* Layer.build(CommandReceiptStore.layer),
    CommandReceiptStore.CommandReceiptStoreV2,
  );
  const management = Context.get(
    yield* Layer.build(
      ThreadManagementService.layer.pipe(
        Layer.provide(Layer.merge(CommandReceiptStore.layer, ServerSettings.layerTest())),
      ),
    ),
    ThreadManagementService.ThreadManagementService,
  );
  const laptop = yield* senderMachine({
    threads: {
      getMessagesById: orchestrator.getMessagesById,
      getThreadShell: (id) =>
        Effect.tap(orchestrator.getThreadShell(id), () => Queue.offer(looks, undefined)),
      hasReceipt: (commandId) =>
        receipts.getByCommandId(commandId).pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.map(Option.isSome),
        ),
      dispatch: (command) => {
        if (command.type !== "message.dispatch") return orchestrator.dispatch(command);
        if (mailScreenedIn(command.threadId) !== null) {
          return Effect.tap(orchestrator.dispatch(command), () =>
            Queue.offer(screeners, command.threadId),
          );
        }
        sent.push(command.commandId);
        clicks.push("quickActionClick" in command ? command.quickActionClick : undefined);
        const { is } = next;
        next.is = (same) => same;
        return orchestrator.dispatch(is(command));
      },
      getThreadRecords: orchestrator.getThreadRecords,
      streamDomainEvents: orchestrator.streamDomainEvents,
      waitForThread: (input) => TestClock.withLive(management.waitForThread(input)),
    },
    peers: {
      call: (input: PeerCall) =>
        Effect.suspend(() => {
          calls.push(input);
          if (input.arguments.action === "unarchive") {
            next.movedIs = "open";
            return Effect.succeed({ sequence: 1 });
          }
          if (next.movedIs === "open") return Effect.succeed({});
          const code = refusalWhereItMoved[next.movedIs];
          return Effect.fail(new OrchestratorMcpFailure({ code, message: "No." }));
        }),
    } as unknown as PeerMcpClient.PeerMcpClient["Service"],
    receipts,
    ...(options?.generateMailMessage ? { generateMailMessage: options.generateMailMessage } : {}),
  });

  let ids = 0;
  const commandId = () => CommandId.make(`command:test:${++ids}`);
  const createThread = (threadId: ThreadId, title: string) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: commandId(),
      threadId,
      projectId: ProjectId.make("project-1"),
      title,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  yield* createThread(threadId, "Paint the door");
  const command = (
    type: "thread.archive" | "thread.settle" | "thread.stop" | "thread.delete",
    of: ThreadId = threadId,
  ) => orchestrator.dispatch({ type, commandId: commandId(), threadId: of });
  const move = (
    expected: OrchestrationV2ThreadHandoff["state"] | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    of: ThreadId = threadId,
  ) =>
    orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: commandId(),
      threadId: of,
      expected,
      handoff,
    });
  const moveAwayOf = Effect.fnUntraced(function* (of: ThreadId) {
    yield* move(null, { ...elsewhere, state: "pending" }, of);
    yield* move("pending", { ...elsewhere, state: "departing" }, of);
    yield* move("departing", { ...elsewhere, state: "departed", threadId: there }, of);
  });
  const moveAway = moveAwayOf(threadId);

  const userSays = (
    text: string,
    mode: "start_immediately" | "queue_after_active" = "start_immediately",
  ) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId,
      messageId: MessageId.make(`message:test:${++ids}`),
      text,
      attachments: [],
      ...(mode === "start_immediately" ? { deliveryIntent: "auto" as const } : {}),
      dispatchMode: { type: mode },
      createdBy: "user",
      creationSource: "web",
    });

  const startTurn = Effect.fnUntraced(function* (
    turns: Partial<OrchestrationV2ProviderCapabilities["turns"]> = {},
  ) {
    provider.capabilities = {
      ...CodexProviderCapabilities,
      turns: { ...CodexProviderCapabilities.turns, ...turns },
    };
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        ({ type, payload }) => type === "provider-turn.updated" && payload.status === "running",
      ),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* userSays("Paint it");
    yield* worker.drain();
    yield* Fiber.join(running);
  });

  const agentSays = Effect.fnUntraced(function* (text: string) {
    const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
    const run = runs.findLast(({ status }) => status === "running")!;
    const ordinal = Math.max(...turnItems.map((item) => item.ordinal)) + 1;
    const now = yield* DateTime.now;
    const messageId = MessageId.make(`message:test:${++ids}`);
    const said = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(({ type, payload }) => type === "message.updated" && payload.id === messageId),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Queue.offer(provider.events, {
      type: "turn_item.updated",
      driver,
      turnItem: {
        id: TurnItemId.make(`item:${messageId}`),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        type: "assistant_message",
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId,
        text,
        streaming: false,
      },
    });
    yield* Queue.offer(provider.events, {
      type: "message.updated",
      driver,
      message: {
        id: messageId,
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        role: "assistant",
        text,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* Fiber.join(said);
  });

  const handsOn = Effect.fnUntraced(function* (kind: "subagent" | "command") {
    yield* worker.drain();
    const { runs, providerThreads } = yield* orchestrator.getThreadProjection(threadId);
    const { id: runId } = runs.at(-1)!;
    const work = { taskId: "check", runId, kind } as const;
    const withWork = { ...providerThreads[0]!, pendingBackgroundTasks: [work] };
    const isOpen = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(({ type }) => type === "provider-thread.updated"),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Queue.offer(provider.events, {
      type: "provider_thread.updated",
      driver,
      providerThread: withWork,
    });
    yield* Fiber.join(isOpen);
    const withoutWork = { ...withWork, pendingBackgroundTasks: [] };
    const closes = Effect.gen(function* () {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:test:${++ids}`),
            type: "provider-thread.updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: withoutWork,
          },
        ],
      });
    });
    const closesInTheRunningTurn = Effect.gen(function* () {
      const isClosed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(({ type }) => type === "provider-thread.updated"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(provider.events, {
        type: "provider_thread.updated",
        driver,
        providerThread: withoutWork,
      });
      yield* Fiber.join(isClosed);
    });
    const reports = Effect.gen(function* () {
      yield* closes;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: commandId(),
        threadId,
        messageId: MessageId.make(`message:test:${++ids}`),
        text: "The check is done.",
        attachments: [],
        notification: {
          source: { kind: "subagent" },
          sourceRunId: runId,
          outcome: "completed",
          summary: "The check is done.",
        },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
    });
    const reportsIntoTheRunningTurn = Effect.gen(function* () {
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      const running = runs.findLast(({ status }) => status === "running")!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:test:${++ids}`),
            type: "message.updated",
            threadId,
            runId: running.id,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:test:${++ids}`),
              threadId,
              runId: running.id,
              nodeId: running.rootNodeId,
              role: "user",
              text: "The check is done.",
              attachments: [],
              streaming: false,
              delegatedCompletion: {
                parentRunId: runId,
                generation: 1,
                taskIds: [NodeId.make("node:check")],
              },
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* closesInTheRunningTurn;
    });
    return { reports, reportsIntoTheRunningTurn, closes, closesInTheRunningTurn };
  });
  const handsWorkOn = handsOn("subagent");

  const t3Reminds = (reminder: string) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:mail-reminder:${reminder}`),
      threadId,
      messageId: MessageId.make(`mail-reminder:${reminder}`),
      text: "A reminder from T3 Code.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });

  const ended = new Set<string>();
  const first = <Found>(found: (event: OrchestrationV2DomainEvent) => Found | null) =>
    orchestrator.streamDomainEventsFrom(0).pipe(
      Stream.map(found),
      Stream.filter((each) => each !== null),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  const nextTurn = Effect.gen(function* () {
    yield* Stream.runForEach(orchestrator.streamDomainEventsFrom(0), () => worker.drain()).pipe(
      Effect.forkScoped,
    );
    return yield* first(({ type, payload }) =>
      type === "provider-turn.updated" && payload.status === "running" && !ended.has(payload.id)
        ? payload
        : null,
    );
  });
  const endTurnWith = Effect.fnUntraced(function* (says: string | null, end: TurnTerminal) {
    const turn = yield* nextTurn;
    ended.add(turn.id);
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const run = runs.find(({ activeAttemptId }) => activeAttemptId === turn.runAttemptId)!;
    if (says !== null) yield* agentSays(says);
    yield* Queue.offer(provider.events, {
      type: "turn.terminal",
      driver,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.id,
      runOrdinal: run.ordinal,
      threadDisposition: "reusable",
      ...end,
    });
    yield* first(({ type, payload }) =>
      type === "run.updated" && payload.id === run.id && payload.status === end.status ? run : null,
    );
    return run.id;
  });
  const endTurn = (says: string | null, status: "completed" | "interrupted" = "completed") =>
    endTurnWith(says, { status, failure: null });

  const checkpointed = Effect.gen(function* () {
    yield* worker.drain();
    yield* first(({ type, payload }) =>
      type === "turn-item.updated" && payload.type === "checkpoint" ? payload : null,
    );
  });

  const endTurnAtItsLimit = Effect.fnUntraced(function* (resetAt: DateTime.Utc) {
    yield* endTurnWith(null, {
      status: "failed",
      failureItemOrdinal: 1,
      failure: makeProviderFailure({
        message: "The usage limit is reached.",
        class: "usage_limit",
        resetAt: DateTime.formatIso(resetAt),
      }),
    });
  });

  const limitRecovery = Effect.gen(function* () {
    const sweeps: Array<Effect.Effect<void>> = [];
    yield* Layer.build(
      UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
            Layer.succeed(ThreadManagementService.ThreadManagementService, management),
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(_name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.push(work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
        ),
      ),
    );
    return Effect.suspend(() => sweeps[0]!);
  });

  const openRequest = Effect.fnUntraced(function* (
    kind: OrchestrationV2RuntimeRequest["kind"],
    start = true,
  ) {
    if (start) yield* startTurn();
    const { runs, providerSessions } = yield* orchestrator.getThreadProjection(threadId);
    const run = runs.at(-1)!;
    const now = yield* DateTime.now;
    const payload: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request-1"),
      nodeId: NodeId.make("node:runtime-request:request-1"),
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      responseCapability: { type: "live", providerSessionId: providerSessions[0]!.id },
      status: "pending",
      createdAt: now,
      resolvedAt: null,
    };
    const publish = (request: OrchestrationV2RuntimeRequest) =>
      Effect.suspend(() =>
        eventSink.write({
          events: [
            {
              id: EventId.make(`event:test:${++ids}`),
              type: "node.updated",
              threadId,
              runId: run.id,
              nodeId: request.nodeId,
              occurredAt: now,
              payload: {
                id: request.nodeId,
                threadId,
                runId: run.id,
                parentNodeId: run.rootNodeId,
                rootNodeId: run.rootNodeId!,
                kind: kind === "user_input" ? "user_input_request" : "approval_request",
                status: request.status === "pending" ? "waiting" : "completed",
                countsForRun: false,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: request.id,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: request.resolvedAt,
              },
            },
            {
              id: EventId.make(`event:test:${++ids}`),
              type: "runtime-request.updated",
              threadId,
              runId: run.id,
              nodeId: request.nodeId,
              occurredAt: now,
              payload: request,
            },
          ],
        }),
      );
    yield* publish(payload);
    return publish({ ...payload, status: "resolved", resolvedAt: now });
  });

  const userSaysInDoors = Effect.fnUntraced(function* (
    message: Partial<Pick<MessageCommand, "text" | "createdBy" | "dispatchMode">> = {},
  ) {
    const said = MessageId.make(`message:test:${++ids}`);
    if ((yield* orchestrator.getThreadShell(doors)) === null) {
      yield* createThread(doors, "Doors");
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId: doors,
      messageId: said,
      text: "Every door is blue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      ...message,
    });
    return {
      environmentId: EnvironmentId.make("environment-laptop"),
      threadId: doors,
      messageId: said,
    };
  });

  const marked = Effect.fnUntraced(function* (
    { messageId }: { readonly messageId: MessageId },
    marks: Partial<OrchestrationV2ConversationMessage>,
  ) {
    const message = (yield* orchestrator.getMessagesById(doors, [messageId])).get(messageId)!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:test:${++ids}`),
          type: "message.updated",
          threadId: doors,
          runId: message.runId!,
          occurredAt: yield* DateTime.now,
          payload: { ...message, ...marks },
        },
      ],
    });
  });

  const signedBy = Effect.fnUntraced(function* (
    role: "person" | "agent" | "nobody we know",
    verdict: SignatureVerdict = { is: "valid" },
  ) {
    const person = yield* testSigningKey("jordan");
    const signer = role === "person" ? person : yield* testSigningKey("helper");
    yield* laptop.roster.pinFirst(person);
    const now = DateTime.formatIso(yield* DateTime.now);
    if (role === "agent") {
      const { person: name, github, publicKey } = signer;
      const added = {
        kind: "key-add",
        person: name,
        github,
        role,
        publicKey,
        createdAt: now,
        signedBy: person.fingerprint,
      } as const;
      yield* laptop.roster.append(
        yield* Effect.promise(() => signRosterEntry(added, person.privateKey, now)),
      );
    }
    const signature: MessageSignature = {
      ...(yield* signed(signer)),
      fingerprint: signer.fingerprint,
      checkedAt: now,
      verdict,
    };
    return { signature };
  });

  const cameWithDoors = Effect.fnUntraced(function* (text: string) {
    yield* createThread(doors, "Doors");
    const createdAt = DateTime.formatIso(yield* DateTime.now);
    const events = importedMessageEvents({
      prefix: "test",
      threadId: doors,
      index: 0,
      message: { role: "user", text, createdAt },
    });
    yield* eventSink.write({ events });
    return MessageId.make(`${doors}:000000`);
  });

  const messagesOf = Effect.fnUntraced(function* (prefix: string, of: ThreadId = threadId) {
    const { messages, runs, turnItems } = yield* orchestrator.getThreadProjection(of);
    return messages.flatMap((message) => {
      if (!message.id.startsWith(prefix)) return [];
      const run = runs.find((each) => each.userMessageId === message.id);
      const item = turnItems.find(
        (each) => each.type === "user_message" && each.messageId === message.id,
      );
      return [
        {
          by: message.createdBy,
          source: message.creationSource,
          text: message.text,
          took: message.context?.quickAction,
          attachments: message.attachments,
          went:
            run?.status === "queued"
              ? "queued"
              : item?.type === "user_message"
                ? item.inputIntent
                : run?.status,
        },
      ];
    });
  });
  const inThread = messagesOf("mail-reply:");
  const inPolicyThread = messagesOf("mail-reply:", policyThreadId);
  const toldReturned = messagesOf("mail-returned:");
  const reminded = messagesOf("mail-reminder:");
  const resumedAfterItsLimit = messagesOf("limit-resume:");

  const start = Effect.gen(function* () {
    const services = yield* laptop.start;
    const { outbox, arrivals, mailbox, screening, store, until, fromT3 } = services;
    goOn.findMail = findMailIn(store);
    const send = Effect.fnUntraced(function* (
      caller: MailCaller = agent,
      draft: MailDraft = inADraft,
    ) {
      const { id } = yield* outbox.send({ caller, draft });
      yield* until(outbox.read({ caller, mailId: id }), ({ status }) => status.state === "open");
      yield* untilMailIs(mailbox, "open", id);
      return id;
    });
    const sendFromT3 = Effect.gen(function* () {
      const { id } = yield* fromT3.send({ threadId, key: "budget-1:stop:1", draft: stopped });
      yield* untilMailIs(mailbox, "open", id);
      return id;
    });
    type Sent = Effect.Success<ReturnType<typeof send>>;
    const saidIn = (id: Sent) => store.said(id).pipe(store.read("test"));
    const reply = Effect.fnUntraced(function* (id: Sent, name: string, said: MailReply) {
      yield* mailbox.reply(says(name, said, 1, id));
      yield* Queue.clear(looks);
      yield* TestClock.adjust("10 seconds");
    });
    const hears = Effect.fnUntraced(function* (
      id: Sent,
      name: string,
      seq: number,
      said: MailReply,
      claim: object = {},
    ) {
      const { mailbox } = (yield* store.mail(id).pipe(store.read("test")))!;
      const now = DateTime.formatIso(yield* DateTime.now);
      const message: MailUserMessage = {
        id: messageIdOf(name),
        by: "user",
        seq,
        at: now,
        lastSeen: 1,
        surface: "web",
        reply: said,
        ...claim,
      };
      yield* store
        .takeNews(mailbox, [{ mailId: id, messages: [message], closing: null }], now)
        .pipe(store.change("test"));
    });
    const needsScreening = { ...inADraft, kind: "decision" } as const;
    const toScreen = Effect.fnUntraced(function* <E, R>(bring: Effect.Effect<Sent, E, R>) {
      yield* createThread(policyThreadId, "User policy");
      yield* laptop.settings.updateSettings({ mailbox: { screenerThreadId: policyThreadId } });
      const id = yield* bring;
      const by = yield* Queue.take(screeners);
      const giveBack = Effect.fnUntraced(function* (text = "Every door is blue.") {
        yield* Queue.clear(looks);
        const saidIn = yield* userSaysInDoors({ text });
        const verdict = { action: "return", userWords: "Every door is blue.", saidIn } as const;
        yield* screening.decide({ by, mailId: id, verdict });
      });
      const letInWithQuestion = Effect.gen(function* () {
        const question = {
          header: "Risk",
          question: "How much risk do you take in paint?",
          options: [{ label: "None" }, { label: "Some" }],
        };
        yield* screening.decide({ by, mailId: id, verdict: { action: "admit", question } });
        const { questions } = yield* mailbox.get({ mailId: id });
        return { [questions.at(-1)!.id]: { picked: ["Some"] } };
      });
      return { id, by, giveBack, letInWithQuestion };
    });
    const sendToScreen = toScreen(
      Effect.map(outbox.send({ caller: agent, draft: needsScreening }), ({ id }) => id),
    );
    const bringToScreen = toScreen(
      arrivals
        .deliver({ envelope: envelopeOf(mailId, needsScreening), key, arrivedOver: overLink })
        .pipe(Effect.as(mailId)),
    );
    const deliveries = (
      id: Sent,
      are: (delivery: MailDelivery) => boolean,
      count = 1,
      of: "delivery" | "policyAnswer" = "delivery",
    ) =>
      mailbox.changes.pipe(
        Stream.mapEffect(() => mailbox.get({ mailId: id })),
        Stream.map(({ messages }) =>
          messages.flatMap((said) => {
            const delivery = said.by === "user" ? said[of] : undefined;
            return delivery !== undefined && are(delivery) ? [delivery] : [];
          }),
        ),
        Stream.filter((found) => found.length >= count),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    const answeredPolicyAgent = (id: Sent, count = 1) =>
      deliveries(id, ({ reached }) => reached !== "not_yet", count);
    const heldBack = (id: Sent) => deliveries(id, (delivery) => "waits" in delivery);
    const policyAnswer = (id: Sent, are: (delivery: MailDelivery) => boolean) =>
      deliveries(id, are, 1, "policyAnswer");
    const isTold = (id: Sent) =>
      until(
        Effect.all([store.mail(id), store.returnToTell(id)]).pipe(store.read("test")),
        ([mail, untold]) => mail?.closing?.outcome === "returned" && untold === null,
      );
    const arrived = Effect.fnUntraced(function* (id: Sent, count = 1) {
      const said = yield* until(
        saidIn(id),
        (all) => all.filter((each) => each.by === "user" && each.arrival !== null).length >= count,
      );
      return said.flatMap((each) => (each.by === "user" ? [each.arrival] : []));
    });
    const isHeld = Effect.gen(function* () {
      yield* Queue.take(looks);
      yield* TestClock.adjust("5 seconds");
      yield* Queue.take(looks);
      assert.deepStrictEqual(yield* inThread, []);
    });
    const turns = laptop.sql<{ readonly news: number; readonly looked: number }>`
      SELECT news, looked = news AS "looked" FROM mailbox_outbox_turn ORDER BY rowid
    `;
    const settled = () => until(turns, (all) => all.length === 0);
    const answers = (id: Sent) =>
      Effect.map(saidIn(id), (all) =>
        all.flatMap((each) => (each.by === "agent" ? [each.message.body] : [])).slice(1),
      );
    return {
      ...services,
      turns,
      settled,
      answers,
      send,
      sendFromT3,
      reply,
      hears,
      sendToScreen,
      bringToScreen,
      answeredPolicyAgent,
      deliveries,
      heldBack,
      policyAnswer,
      isTold,
      arrived,
      isHeld,
    };
  });

  return {
    laptop,
    looks,
    orchestrator,
    start,
    createThread,
    command,
    move,
    moveAway,
    moveAwayOf,
    userSays,
    startTurn,
    agentSays,
    handsOn,
    handsWorkOn,
    nextTurn,
    endTurn,
    endTurnWith,
    checkpointed,
    endTurnAtItsLimit,
    limitRecovery,
    openRequest,
    busyTerminals: laptop.busyTerminals,
    cameWithDoors,
    userSaysInDoors,
    marked,
    signedBy,
    inThread,
    inPolicyThread,
    toldReturned,
    reminded,
    resumedAfterItsLimit,
    t3Reminds,
    next,
    calls,
    sent,
    clicks,
    goOn,
    provider,
    worker,
  };
});

type World = Effect.Success<ReturnType<typeof makeWorld>>;
type Marks = (
  world: World,
) => Effect.Effect<
  Partial<OrchestrationV2ConversationMessage>,
  Effect.Error<ReturnType<World["signedBy"]>>
>;

const inAWorld = <A, E, R>(
  body: (world: World) => Effect.Effect<A, E, R>,
  options?: Parameters<typeof makeWorld>[2],
) => {
  const running = Effect.gen(function* () {
    const { provider, goOn, layerThreads } = yield* makeProvider;
    return yield* makeWorld(provider, goOn, options).pipe(
      Effect.flatMap(body),
      Effect.scoped,
      Effect.provide(layerThreads),
    );
  });
  return Effect.andThen(setTime("10:00:00"), running);
};

const sayingBlue = (world: Effect.Success<ReturnType<typeof makeWorld>>) =>
  Effect.gen(function* () {
    const { send, reply, arrived } = yield* world.start;
    const id = yield* send();
    yield* reply(id, "answer", blue("Not too dark."));
    return yield* arrived(id);
  });

describe("the user's message in the thread that sent the mail", () => {
  it.effect("starts a turn in an idle thread, as the user's own message", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const [arrival] = yield* sayingBlue(world);
        assert.strictEqual(arrival?.reached, "thread");
        const [message, ...more] = yield* world.inThread;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(message, { by: "user", source: "web", went: "turn_start" });
        assert.include(message!.text, '- "Which colour?": "Blue"');
        assert.isTrue(message!.text.endsWith("They say:\n\nNot too dark."));
      }),
    ),
  );

  it.effect("wakes a settled thread", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.command("thread.settle");
        yield* sayingBlue(world);
        assert.isNull((yield* world.orchestrator.getThreadShell(threadId))!.settledAt);
        assert.strictEqual((yield* world.inThread)[0]?.went, "turn_start");
      }),
    ),
  );

  it.effect("brings an archived thread back", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.command("thread.archive");
        yield* sayingBlue(world);
        assert.isNull((yield* world.orchestrator.getThreadShell(threadId))!.archivedAt);
        assert.strictEqual((yield* world.inThread)[0]?.went, "turn_start");
      }),
    ),
  );

  it.effect(
    "shows a waiting reply on the user's clock in their next message and its reminder",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const { send, outbox, reply, arrived, settled } = yield* world.start;
          const id = yield* send();
          yield* outbox.reply({
            caller: agent,
            mailId: id,
            said: { body: "Two colours are available.", deliverAt: at("14:00:00") },
            waitForMailbox: true,
          });
          yield* reply(id, "answer", words("What are the choices?"));
          yield* arrived(id);
          const [answer] = yield* world.inThread;
          yield* world.endTurn("Navy and sky.");
          yield* settled();
          const [reminder] = yield* world.reminded;
          for (const message of [answer, reminder]) {
            assert.include(message!.text, "Two colours are available.");
            assert.include(message!.text, "08:00:00.000-06:00[America/Chicago]");
            assert.include(message!.text, "Any new reply replaces it.");
          }
        }),
      ),
  );

  it.effect("steers a running turn", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        yield* sayingBlue(world);
        yield* world.worker.drain();
        assert.strictEqual((yield* world.inThread)[0]?.went, "steer");
        const [steered, ...more] = world.provider.steered;
        assert.deepStrictEqual(more, []);
        assert.include(steered!, "08:00 on their clock (America/Chicago)");
        assert.isTrue(steered!.endsWith("They say:\n\nNot too dark."));
      }),
    ),
  );

  it.effect("takes the thread's quick actions away, and is no click of one", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        const { getThreadProjection } = world.orchestrator;
        const { runs } = yield* getThreadProjection(threadId);
        yield* world.orchestrator.dispatch({
          type: "thread.quick-actions.set",
          commandId: CommandId.make("command:test:offer"),
          threadId,
          runId: runs.at(-1)!.id,
          actions: [{ id: "blue", label: "Blue" }],
        });
        assert.isNotNull((yield* getThreadProjection(threadId)).thread.quickActions);
        yield* sayingBlue(world);
        const { thread, messages } = yield* getThreadProjection(threadId);
        assert.isNull(thread.quickActions);
        const answer = messages.find(({ id }) => id.startsWith("mail-reply:"));
        assert.isDefined(answer?.context);
        assert.isUndefined(answer?.context?.quickAction);
      }),
    ),
  );

  it.effect("waits behind a running turn that takes no steering", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn({ supportsActiveSteering: false });
        yield* sayingBlue(world);
        assert.strictEqual((yield* world.inThread)[0]?.went, "queued");
      }),
    ),
  );

  it.effect.each(["user_input", "command"] as const)(
    "waits while the thread has a question of its own open: %s",
    (kind) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const resolve = yield* world.openRequest(kind);
          const { send, reply, isHeld, arrived } = yield* world.start;
          const id = yield* send();
          yield* reply(id, "answer", blue());
          yield* isHeld;
          yield* resolve;
          yield* TestClock.adjust("5 seconds");
          yield* arrived(id);
          assert.strictEqual((yield* world.inThread).length, 1);
        }),
      ),
  );

  it.effect("tells the mailbox when the thread is deleted", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, mailbox } = yield* world.start;
        const id = yield* send();
        yield* world.command("thread.delete");
        yield* reply(id, "answer", blue());
        assert.deepInclude((yield* arrived(id))[0], {
          reached: "nobody",
          reason: "thread_deleted",
        });
        yield* untilMailIs(mailbox, "open", id);
        assert.deepStrictEqual(world.sent, []);
      }),
    ),
  );

  it.effect("keeps a reply to threadless T3 mail for the originating device", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { fromT3, mailbox, reply, arrived, turns } = yield* world.start;
        const { id } = yield* fromT3.send({ threadId: null, key: "device", draft: inADraft });
        yield* untilMailIs(mailbox, "open", id);
        yield* reply(id, "answer", blue());
        assert.deepInclude((yield* arrived(id))[0], {
          reached: "nobody",
          reason: "outside_client",
        });
        assert.deepStrictEqual(world.sent, []);
        assert.deepStrictEqual(yield* turns, []);
        assert.deepStrictEqual(yield* fromT3.open, []);
      }),
    ),
  );

  it.effect("stays in the outbox of a client outside T3 Code, which reads it itself", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, outbox, turns } = yield* world.start;
        const caller = {
          origin: "external",
          client: "Terminal",
          sessionId: AuthSessionId.make("session-terminal"),
        } as const;
        const id = yield* send(caller);
        yield* reply(id, "answer", blue("Hello"));
        assert.deepInclude((yield* arrived(id))[0], {
          reached: "nobody",
          reason: "outside_client",
        });
        assert.deepStrictEqual(world.sent, []);
        const { messages } = yield* outbox.read({ caller, mailId: id });
        assert.deepInclude(messages.at(-1), { by: "user", reply: blue("Hello") });
        assert.deepStrictEqual(yield* turns, []);
      }),
    ),
  );

  it.effect("follows a thread to another machine, once it has left", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, outbox, reply, arrived, isHeld } = yield* world.start;
        const id = yield* send();
        yield* outbox.reply({
          caller: agent,
          mailId: id,
          said: { body: "Choose a shade.", deliverAt: at("14:00:00") },
          waitForMailbox: true,
        });
        yield* world.move(null, { ...elsewhere, state: "pending" });
        yield* world.move("pending", { ...elsewhere, state: "departing" });
        yield* reply(id, "answer", blue("Not too dark."));
        yield* isHeld;
        yield* world.move("departing", { ...elsewhere, state: "departed", threadId: there });
        yield* TestClock.adjust("5 seconds");
        assert.deepInclude((yield* arrived(id))[0], {
          reached: "moved_thread",
          thread: { environmentId: elsewhere.environmentId, threadId: there },
        });
        assert.deepStrictEqual(world.sent, []);
        const [call, ...more] = world.calls;
        assert.deepStrictEqual(more, []);
        assert.strictEqual(call!.environmentId, elsewhere.environmentId);
        assert.strictEqual(call!.tool, "t3_thread_send");
        const { message, ...sent } = call!.arguments;
        assert.deepStrictEqual(sent, {
          threadId: there,
          mode: "auto",
          clientRequestId: `mail-reply:${says("answer", blue()).mails[0].messageId}`,
        });
        assert.include(String(message), "> Not too dark.");
        assert.include(String(message), "08:00:00.000-06:00[America/Chicago]");
      }),
    ),
  );

  it.effect("brings a thread back that is archived where it moved to", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.moveAway;
        world.next.movedIs = "archived";
        assert.strictEqual((yield* sayingBlue(world))[0]?.reached, "moved_thread");
        const [first, unarchive, again, ...more] = world.calls;
        assert.deepStrictEqual(more, []);
        assert.strictEqual(unarchive?.tool, "t3_thread_organize");
        assert.deepStrictEqual(unarchive?.arguments, { threadId: there, action: "unarchive" });
        assert.deepStrictEqual(again?.arguments, first?.arguments);
      }),
    ),
  );

  it.effect("says in the mail that the other machine's link refuses it, until it may go", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, heldBack, outbox, answeredPolicyAgent } = yield* world.start;
        const id = yield* send();
        yield* world.moveAway;
        world.next.movedIs = "out of reach";
        yield* reply(id, "answer", blue("Not too dark."));
        const waiting: MailDelivery = { reached: "not_yet", waits: linkRefuses(there) };
        assert.deepStrictEqual(yield* heldBack(id), [waiting]);
        const { messages } = yield* outbox.read({ caller: agent, mailId: id });
        assert.deepInclude(messages.at(-1), { delivery: waiting });

        world.next.movedIs = "open";
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* arrived(id))[0]?.reached, "moved_thread");
        assert.strictEqual((yield* answeredPolicyAgent(id))[0]?.reached, "moved_thread");
        assert.deepStrictEqual(
          yield* world.laptop.sql`
            SELECT message_id FROM mailbox_outbox_wait
            UNION ALL SELECT message_id FROM mailbox_message_wait
          `,
          [],
        );
      }),
    ),
  );

  it.effect("no longer names the link once its thread is back, and waits for its question", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, deliveries, heldBack } = yield* world.start;
        const id = yield* send();
        yield* world.moveAway;
        world.next.movedIs = "out of reach";
        yield* reply(id, "answer", blue("Not too dark."));
        assert.deepStrictEqual(yield* heldBack(id), [
          { reached: "not_yet", waits: linkRefuses(there) },
        ]);

        yield* world.move("departed", null);
        const resolve = yield* world.openRequest("user_input");
        yield* TestClock.adjust("5 minutes");
        const plainly = (delivery: MailDelivery) =>
          delivery.reached === "not_yet" && delivery.waits === undefined;
        assert.deepStrictEqual(yield* deliveries(id, plainly), [{ reached: "not_yet" }]);

        yield* resolve;
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual((yield* arrived(id))[0]?.reached, "thread");
      }),
    ),
  );

  it.effect("reaches nobody when the thread is deleted where it moved to", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.moveAway;
        world.next.movedIs = "gone";
        assert.deepInclude((yield* sayingBlue(world))[0], {
          reached: "nobody",
          reason: "thread_deleted",
        });
      }),
    ),
  );
});

describe("a mail its agent withdrew", () => {
  it.effect("still takes what the user writes in it to its thread, once and as theirs", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const id = yield* first.send();
        yield* first.outbox.withdraw({ caller: agent, mailId: id });
        yield* first.mailbox.changes.pipe(
          Stream.mapEffect(() => first.mailbox.get({ mailId: id })),
          Stream.filter(({ closing }) => closing?.outcome === "withdrawn"),
          Stream.runHead,
        );
        yield* first.reply(id, "all the same", words("Paint it blue all the same."));
        yield* first.arrived(id);
        yield* first.stop;

        const { sql } = world.laptop;
        yield* sql`UPDATE mailbox_outbox_message SET arrival_json = NULL, arrival_reported_at = NULL`;
        const second = yield* world.start;
        yield* second.arrived(id);
        const [message, ...more] = yield* world.inThread;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(message, { by: "user" });
        assert.include(message!.text, "Paint it blue all the same.");
        assert.include(message!.text, "send a new mail with `t3_mail_send`");
        assert.notInclude(message!.text, "action `reply`");
        const { closing } = yield* second.mailbox.get({ mailId: id });
        assert.strictEqual(closing?.outcome, "withdrawn");
      }),
    ),
  );
});

describe("a mail the policy agent returned", () => {
  const returning = (world: Effect.Success<ReturnType<typeof makeWorld>>) =>
    Effect.gen(function* () {
      const running = yield* world.start;
      const { id, giveBack } = yield* running.sendToScreen;
      yield* giveBack();
      return { ...running, id };
    });

  it.effect("is read by a side chat of the policy thread, which starts at once", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendToScreen } = yield* world.start;
        yield* sendToScreen;
        yield* world.worker.drain();
        const [asked, ...more] = world.provider.started;
        assert.deepStrictEqual(more, []);
        assert.include(asked, "> It is for the door.");
      }),
    ),
  );

  it.effect("wakes its thread once, also over a restart, and never as the user", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, isTold, stop } = yield* returning(world);
        yield* isTold(id);
        yield* stop;
        const [message, ...more] = yield* world.toldReturned;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(message, { by: "agent", source: "server", went: "starting" });
        assert.include(message!.text, "  > > Every door is blue.");
        assert.include(message!.text, "The user hasn't seen the mail");
        assert.include(message!.text, "Only if they leave something open, send a new mail");
        assert.match(message!.text, /the user wrote in "Doors" \(thread "thread-doors"/);

        yield* world.laptop.sql`UPDATE mailbox_outbox_return SET told_at = NULL`;
        const second = yield* world.start;
        yield* second.isTold(id);
        assert.strictEqual(world.sent.length, 1);
      }),
    ),
  );

  it.effect("brings the user's whole message, also what they took back at its end", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendToScreen, isTold } = yield* world.start;
        const { id, giveBack } = yield* sendToScreen;
        const plan = "The plan says more about hinges.\n".repeat(60);
        yield* giveBack(`Every door is blue.\n${plan}No, don't do any of this.`);
        yield* isTold(id);
        const [message] = yield* world.toldReturned;
        assert.include(message!.text, "  > > No, don't do any of this.");
      }),
    ),
  );

  it.effect("still takes what the user writes in it to its thread, once and as theirs", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, isTold, reply, arrived, stop } = yield* returning(world);
        yield* isTold(id);
        yield* reply(id, "back door", words("But not the back door."));
        yield* arrived(id);
        yield* stop;

        const { sql } = world.laptop;
        yield* sql`UPDATE mailbox_outbox_message SET arrival_json = NULL, arrival_reported_at = NULL`;
        const second = yield* world.start;
        yield* second.arrived(id);
        const [message, ...more] = yield* world.inThread;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(message, { by: "user" });
        assert.include(message!.text, "But not the back door.");
        assert.include(message!.text, "send a new mail with `t3_mail_send`");
        assert.notInclude(message!.text, "action `reply`");
        assert.strictEqual((yield* world.toldReturned).length, 1);
        assert.deepStrictEqual(yield* world.inPolicyThread, []);
        const { closing, returnedWith } = yield* second.mailbox.get({ mailId: id });
        assert.strictEqual(closing?.outcome, "returned");
        assert.strictEqual(returnedWith?.userWords, "Every door is blue.");
      }),
    ),
  );

  it.effect("waits behind a running turn", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        const { id, isTold } = yield* returning(world);
        yield* isTold(id);
        assert.strictEqual((yield* world.toldReturned)[0]?.went, "queued");
      }),
    ),
  );

  it.effect("brings an archived thread back", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.command("thread.archive");
        const { id, isTold } = yield* returning(world);
        yield* isTold(id);
        assert.isNull((yield* world.orchestrator.getThreadShell(threadId))!.archivedAt);
        assert.strictEqual((yield* world.toldReturned).length, 1);
      }),
    ),
  );

  it.effect("waits while the thread has a question of its own open", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const resolve = yield* world.openRequest("user_input");
        const { id, isTold, isHeld } = yield* returning(world);
        yield* isHeld;
        assert.deepStrictEqual(yield* world.toldReturned, []);
        yield* resolve;
        yield* TestClock.adjust("5 seconds");
        yield* isTold(id);
        assert.strictEqual((yield* world.toldReturned).length, 1);
      }),
    ),
  );

  it.effect("goes again under a new id after the thread refused it", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        world.next.is = (command) => ({ ...command, text: "x".repeat(200_000) });
        const { id, isTold } = yield* returning(world);
        for (const pause of ["1 second", "2 seconds", "4 seconds"] as const) {
          yield* TestClock.adjust(pause);
        }
        yield* isTold(id);
        assert.strictEqual((yield* world.toldReturned).length, 1);
        assert.strictEqual(new Set(world.sent).size, 2);
      }),
    ),
  );

  it.effect("follows its thread to another machine", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.moveAway;
        const { id, isTold } = yield* returning(world);
        yield* isTold(id);
        assert.deepStrictEqual(world.sent, []);
        const [call, ...more] = world.calls;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(call?.arguments, {
          threadId: there,
          clientRequestId: `mail-returned:${id}`,
        });
        assert.include(String(call?.arguments.message), "before this thread moved here");
      }),
    ),
  );

  it.effect.each<
    [
      string,
      {
        readonly said?: Partial<Pick<MessageCommand, "text" | "createdBy" | "dispatchMode">>;
        readonly named?: object;
      },
      string,
    ]
  >([
    ["an agent's words", { said: { createdBy: "agent" } }, "didn't write that message"],
    ["words the user quoted", { said: { text: "> Every door is blue.\n\nNo!" } }, "own text"],
    [
      "a message too long to give whole",
      { said: { text: `Every door is blue.\n${"And so on. ".repeat(400)}` } },
      "longer than 4000 characters",
    ],
    ["words the user never wrote", { said: { text: "Every door is red." } }, "own text"],
    [
      "words that wait unsent",
      { said: { dispatchMode: { type: "queue_after_active" } } },
      "no such message",
    ],
    ["a message of another thread", { named: { threadId } }, "no such message"],
    [
      "a machine that isn't linked",
      { named: { environmentId: elsewhere.environmentId } },
      "machine",
    ],
  ])("isn't returned on %s, and gets in", ([, { said, named }, problem]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { screening, mailbox, sendToScreen } = yield* world.start;
        const { id, by } = yield* sendToScreen;
        if (said?.dispatchMode !== undefined) {
          yield* world.userSaysInDoors({ text: "Paint them." });
        }
        const saidIn = { ...(yield* world.userSaysInDoors(said)), ...named };
        const refused = yield* screening
          .decide({
            by,
            mailId: id,
            verdict: { action: "return", userWords: "Every door is blue.", saidIn },
          })
          .pipe(Effect.flip);
        assert.strictEqual(refused._tag, "MailNotToReturnError");
        assert.include(refused.message, problem);
        yield* screening.decide({ by, mailId: id, verdict: { action: "admit" } });
        yield* untilMailIs(mailbox, "open", id);
        assert.deepStrictEqual(yield* world.toldReturned, []);
      }),
    ),
  );

  const context = { version: 1, records: [] } as const;
  const sentBy = (world: World, marks: Marks) =>
    Effect.gen(function* () {
      const { screening, sendToScreen } = yield* world.start;
      const { id, by } = yield* sendToScreen;
      const saidIn = yield* world.userSaysInDoors();
      yield* world.marked(saidIn, yield* marks(world));
      const verdict = { action: "return", userWords: "Every door is blue.", saidIn } as const;
      return yield* screening.decide({ by, mailId: id, verdict }).pipe(Effect.result);
    });

  it.effect.each<[string, Marks, string]>([
    [
      "an agent edited",
      () => Effect.succeed({ context: { ...context, typedLength: 0, editedByAgent: true } }),
      "didn't write that message",
    ],
    [
      "an agent edited, and the user after it",
      () => Effect.succeed({ context: { ...context, editedByAgent: true } }),
      "didn't write that message",
    ],
    [
      "came with a bad signature",
      ({ signedBy }) => signedBy("person", { is: "bad", why: "mismatch" }),
      "didn't write that message",
    ],
    ["an agent signed", ({ signedBy }) => signedBy("agent"), "didn't write that message"],
    [
      "a schedule sent",
      () => Effect.succeed({ scheduledTaskId: ScheduledTaskId.make("scheduled-task:doors") }),
      "didn't write that message",
    ],
    [
      "a guest wrote",
      () =>
        Effect.succeed({
          context: {
            ...context,
            guest: {
              guestMessageId: GuestMessageId.make("guest-message-1"),
              name: "Sam",
              text: "Every door is blue.",
            },
          },
        }),
      "didn't write that message",
    ],
    [
      "came for another thread",
      () => Effect.succeed({ senderThreadId: threadId }),
      "didn't write that message",
    ],
    [
      "holds a plan of the agent's",
      () => Effect.succeed({ text: "PLEASE IMPLEMENT THIS PLAN:\nEvery door is blue." }),
      "didn't write that message",
    ],
    [
      "the user only approved",
      () => Effect.succeed({ context: UNTYPED_MESSAGE_CONTEXT }),
      "own text",
    ],
    [
      "holds the words before what the user typed",
      () =>
        Effect.succeed({
          text: "Every door is blue.\n\nGo on.",
          context: { ...context, typedLength: "Go on.".length },
        }),
      "own text",
    ],
  ])("isn't returned on a message that %s", ([, marks, problem]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const refused = yield* Effect.flip(Effect.fromResult(yield* sentBy(world, marks)));
        assert.strictEqual(refused._tag, "MailNotToReturnError");
        assert.include(refused.message, problem);
      }),
    ),
  );

  it.effect.each<[string, Marks]>([
    ["the user signed", ({ signedBy }) => signedBy("person")],
    [
      "a key signed that nobody here knows",
      ({ signedBy }) => signedBy("nobody we know", { is: "unknown_key" }),
    ],
    [
      "the user typed after a label",
      () =>
        Effect.succeed({
          text: "Go on.\n\nEvery door is blue.",
          context: { ...context, typedLength: "Every door is blue.".length },
        }),
    ],
    [
      "the user typed, with a length past its end",
      () =>
        Effect.succeed({ context: { ...context, typedLength: "Every door is blue.".length + 8 } }),
    ],
  ])("is returned on a message that %s", ([, marks]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        assert.isTrue(Result.isSuccess(yield* sentBy(world, marks)));
      }),
    ),
  );

  it.effect.each<[string, string, ReadonlyArray<string>, boolean]>([
    ["the option the user picked in a mail", "Blue", ["Blue"], true],
    ["T3's words for picking none in a mail", "none of these", [], false],
  ])("takes for the user's words %s: %s", ([, userWords, picked, isTheirs]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { screening, send, reply, arrived, sendToScreen } = yield* world.start;
        const questions = inADraft.questions.map((each) => ({ ...each, multiSelect: true }));
        const answered = yield* send(agent, { ...inADraft, questions });
        yield* reply(answered, "answer", words("", { answers: { colour: { picked } } }));
        yield* arrived(answered);
        const { id, by } = yield* sendToScreen;
        const saidIn = {
          environmentId: EnvironmentId.make("environment-laptop"),
          threadId,
          messageId: MessageId.make(`mail-reply:${messageIdOf("answer")}`),
        };
        const verdict = { action: "return", userWords, saidIn } as const;
        const decided = yield* screening.decide({ by, mailId: id, verdict }).pipe(Effect.result);
        assert.strictEqual(Result.isSuccess(decided), isTheirs);
      }),
    ),
  );

  it.effect("isn't returned on a message that moved here with its thread", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { screening, sendToScreen } = yield* world.start;
        const { id, by } = yield* sendToScreen;
        const saidIn = {
          environmentId: EnvironmentId.make("environment-laptop"),
          threadId: doors,
          messageId: yield* world.cameWithDoors("Every door is blue."),
        };
        const verdict = { action: "return", userWords: "Every door is blue.", saidIn } as const;
        const refused = yield* screening.decide({ by, mailId: id, verdict }).pipe(Effect.flip);
        assert.include(refused.message, "moved or imported thread");
        assert.deepStrictEqual(yield* world.toldReturned, []);
      }),
    ),
  );

  it.effect("is told to nobody when the thread is deleted", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendToScreen, isTold } = yield* world.start;
        const { id, giveBack } = yield* sendToScreen;
        yield* world.command("thread.delete");
        yield* giveBack();
        yield* isTold(id);
        assert.deepStrictEqual(world.sent, []);
      }),
    ),
  );
});

describe("the user's answer to the policy agent's own question", () => {
  const asking = (world: Effect.Success<ReturnType<typeof makeWorld>>) =>
    Effect.gen(function* () {
      const running = yield* world.start;
      const { id, letInWithQuestion } = yield* running.sendToScreen;
      const some = yield* letInWithQuestion;
      return { ...running, id, some };
    });

  it.effect("goes to the policy thread as their own words, the rest to the sender's", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, reply, arrived } = yield* asking(world);
        const answers = { colour: { picked: ["Blue"] }, ...some };
        yield* reply(id, "both", words("Not too dark.", { answers }));
        yield* arrived(id);
        const [toSender, ...moreToSender] = yield* world.inThread;
        assert.deepStrictEqual(moreToSender, []);
        assert.include(toSender!.text, '- "Which colour?": "Blue"');
        assert.include(toSender!.text, "Not too dark.");
        assert.notInclude(toSender!.text, "risk");

        const [toPolicy, ...moreToPolicy] = yield* world.inPolicyThread;
        assert.deepStrictEqual(moreToPolicy, []);
        assert.deepInclude(toPolicy, { by: "user", source: "web" });
        assert.include(toPolicy!.text, '- "How much risk do you take in paint?": "Some"');
        assert.notInclude(toPolicy!.text, "Which colour?");
        assert.notInclude(toPolicy!.text, "Not too dark.");
      }),
    ),
  );

  it.effect("is known there when they say more about the question later", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, mailbox, reply, answeredPolicyAgent } = yield* asking(world);
        yield* reply(id, "own", words("", { answers: some }));
        yield* answeredPolicyAgent(id);
        const [question] = Object.keys(some);
        const on = { what: "question", question: question! } as const;
        const comments = [{ id: "more", text: "Less in winter.", seq: 1, on }];
        yield* mailbox.reply(says("more", words("", { comments }), 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* answeredPolicyAgent(id, 2);
        const [, more] = yield* world.inPolicyThread;
        assert.include(more!.text, "Their comments:");
        assert.notInclude(more!.text, "Not answered yet:");
      }),
    ),
  );

  it.effect("shows in the mail when it reached nobody, though the sender has the rest", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, mailbox, reply, arrived } = yield* asking(world);
        yield* world.laptop.settings.updateSettings({ mailbox: { screenerThreadId: null } });
        yield* world.command("thread.delete", policyThreadId);
        yield* reply(id, "both", words("Not too dark.", { answers: some }));
        yield* arrived(id);
        const said = yield* mailbox.changes.pipe(
          Stream.mapEffect(() => mailbox.get({ mailId: id })),
          Stream.map(({ messages }) => messages.find(({ by }) => by === "user")),
          Stream.filter(
            (each) =>
              each?.by === "user" &&
              each.delivery.reached === "thread" &&
              each.policyAnswer?.reached === "nobody",
          ),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(said));
      }),
    ),
  );

  it.effect("goes there once, also over a restart, and alone tells the sender nothing", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, reply, answeredPolicyAgent, stop } = yield* asking(world);
        yield* reply(id, "own", words("", { answers: some }));
        assert.strictEqual((yield* answeredPolicyAgent(id))[0]?.reached, "thread");
        yield* stop;

        yield* world.laptop.sql`UPDATE mailbox_policy_reply SET arrival_json = NULL`;
        yield* world.laptop.sql`UPDATE mailbox_message SET arrival_json = NULL`;
        const second = yield* world.start;
        yield* second.answeredPolicyAgent(id);
        assert.strictEqual((yield* world.inPolicyThread).length, 1);
        assert.strictEqual(world.sent.length, 1);
        assert.deepStrictEqual(yield* world.inThread, []);
      }),
    ),
  );

  it.effect("says in the mail that the policy thread's new machine refuses it", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, reply, heldBack } = yield* asking(world);
        yield* world.moveAwayOf(policyThreadId);
        world.next.movedIs = "out of reach";
        yield* reply(id, "own", words("", { answers: some }));
        assert.deepStrictEqual(yield* heldBack(id), [
          { reached: "not_yet", waits: linkRefuses(there) },
        ]);
      }),
    ),
  );

  it.effect("goes to the policy agent's thread of now when the link refuses the earlier one", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, reply, answeredPolicyAgent } = yield* asking(world);
        const now = ThreadId.make("thread-policy-now");
        yield* world.createThread(now, "User policy");
        yield* world.laptop.settings.updateSettings({ mailbox: { screenerThreadId: now } });
        yield* world.moveAwayOf(policyThreadId);
        world.next.movedIs = "out of reach";
        yield* reply(id, "own", words("", { answers: some }));
        assert.strictEqual((yield* answeredPolicyAgent(id))[0]?.reached, "thread");
        const { messages } = yield* world.orchestrator.getThreadProjection(now);
        assert.strictEqual(messages.length, 1);
      }),
    ),
  );

  it.effect("waits out a stop of the server before its 10 seconds are over", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, mailbox, stop } = yield* asking(world);
        yield* mailbox.reply(says("own", words("", { answers: some }), 1, id));
        yield* stop;
        const { answeredPolicyAgent } = yield* world.start;
        assert.deepStrictEqual(yield* world.inPolicyThread, []);
        yield* TestClock.adjust("10 seconds");
        yield* answeredPolicyAgent(id);
        assert.strictEqual((yield* world.inPolicyThread).length, 1);
      }),
    ),
  );

  it.effect("goes nowhere when the user takes it back, and can be given again", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, some, mailbox, reply, answeredPolicyAgent } = yield* asking(world);
        yield* mailbox.reply(says("own", words("", { answers: some }), 1, id));
        yield* mailbox.undo({ mails: [{ mailId: id, messageId: messageIdOf("own") }] });
        yield* reply(id, "again", words("", { answers: some }));
        yield* answeredPolicyAgent(id);
        assert.strictEqual((yield* world.inPolicyThread).length, 1);
        assert.strictEqual(world.sent.length, 1);
      }),
    ),
  );

  it.effect(
    "goes to the thread that is the policy agent's now when the one that asked is gone",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const { id, some, reply, answeredPolicyAgent } = yield* asking(world);
          const now = ThreadId.make("thread-policy-now");
          yield* world.createThread(now, "User policy");
          yield* world.laptop.settings.updateSettings({ mailbox: { screenerThreadId: now } });
          yield* world.command("thread.delete", policyThreadId);
          yield* reply(id, "own", words("", { answers: some }));
          yield* answeredPolicyAgent(id);
          const { messages } = yield* world.orchestrator.getThreadProjection(now);
          assert.strictEqual(messages.length, 1);
        }),
      ),
  );
});

describe("each message once and in order", () => {
  it.effect("over a stop before its record, though the thread is deleted by then", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const id = yield* first.send();
        yield* first.reply(id, "answer", blue());
        yield* first.arrived(id);
        yield* first.stop;
        const { sql } = world.laptop;
        yield* sql`UPDATE mailbox_outbox_message SET arrival_json = NULL, arrival_reported_at = NULL`;
        yield* world.command("thread.delete");

        const second = yield* world.start;
        assert.strictEqual((yield* second.arrived(id))[0]?.reached, "thread");
        assert.strictEqual(world.sent.length, 1);
      }),
    ),
  );

  it.effect("over a stop before the send and one between the send and its record", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const resolve = yield* world.openRequest("command");
        const first = yield* world.start;
        const id = yield* first.send();
        yield* first.reply(id, "answer", blue("one"));
        yield* first.isHeld;
        yield* first.reply(id, "more", words("two"));
        yield* first.isHeld;
        yield* first.stop;
        yield* resolve;

        const second = yield* world.start;
        yield* second.arrived(id, 2);
        yield* second.stop;
        const inOrder = (yield* world.inThread).map(({ text }) => text.split("\n").at(-1));
        assert.deepStrictEqual(inOrder, ["one", "two"]);

        const { sql } = world.laptop;
        yield* sql`UPDATE mailbox_outbox_message SET arrival_json = NULL, arrival_reported_at = NULL`;
        const third = yield* world.start;
        yield* third.arrived(id, 2);
        assert.strictEqual(world.sent.length, 2);
        assert.strictEqual((yield* world.inThread).length, 2);
      }),
    ),
  );

  it.effect("goes again under a new id after the thread refused it", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived } = yield* world.start;
        const id = yield* send();
        world.next.is = (command) => ({ ...command, text: "x".repeat(200_000) });
        yield* reply(id, "answer", blue());
        for (const pause of ["1 second", "2 seconds", "4 seconds"] as const) {
          yield* TestClock.adjust(pause);
        }
        yield* arrived(id);
        assert.strictEqual((yield* world.inThread).length, 1);
        assert.strictEqual(new Set(world.sent).size, 2);
      }),
    ),
  );

  it.effect("with the user's file as the thread's own attachment", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, mailbox } = yield* world.start;
        const { attachmentsDir, fileSystem } = world.laptop;
        const id = yield* send();
        const attachmentId = createPendingAttachmentId("txt");
        yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
        yield* fileSystem.writeFileString(`${attachmentsDir}/${attachmentId}.txt`, "a note");
        const name = MailFileName.make("notes.txt");
        const file = yield* mailbox.addFile({ mailId: id, attachmentId, name });
        yield* reply(id, "answer", words("See this.", { files: [file] }));
        yield* arrived(id);
        const [message] = yield* world.inThread;
        const [attachment, ...more] = message!.attachments;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(attachment, { type: "file", name: "notes.txt", sizeBytes: 6 });
        const path = resolveAttachmentPath({ attachmentsDir, attachment: attachment! });
        assert.strictEqual(yield* fileSystem.readFileString(path!), "a note");
        const opened = resolveAttachmentPathById({ attachmentsDir, attachmentId: attachment!.id });
        assert.strictEqual(opened, path);
      }),
    ),
  );

  it.effect("tells the thread when a comment quotes T3's summary of message 1", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, mailbox } = yield* world.start;
        const id = yield* send();
        const detail = yield* mailbox.get({ mailId: id });
        assert.strictEqual(detail.written?.message, "Choose a paint shade for the front door.");
        yield* reply(
          id,
          "summary-comment",
          words("Actually keep the primer.", {
            comments: [
              {
                id: "c1",
                text: "Not the front door, the shed door",
                seq: 1,
                on: {
                  what: "text",
                  file: null,
                  quote: "front door",
                  start: 28,
                  end: 38,
                  prefix: "for the ",
                  suffix: ".",
                },
              },
            ],
          }),
        );
        yield* arrived(id);
        const [message] = yield* world.inThread;
        assert.include(message!.text, "on a passage from T3's summary of your message");
      }),
      {
        generateMailMessage: (input) =>
          Effect.succeed({
            title: "Door paint colour",
            message: "Choose a paint shade for the front door.",
            modelSelection: input.modelSelection,
          }),
      },
    ),
  );

  it.effect(
    "reads mail replies as unsigned when a key is pinned, holds and logs refusals under Signed only, and delivers once off",
    () =>
      Effect.gen(function* () {
        const logged: Array<{ readonly message: unknown; readonly logLevel: string }> = [];
        const captureLogger = Logger.make((options) => {
          const message = Array.isArray(options.message)
            ? options.message.join(" ")
            : options.message;
          logged.push({
            message,
            logLevel: String(options.logLevel),
          });
        });
        yield* inAWorld(
          Effect.fnUntraced(function* (world) {
            const signer = yield* testSigningKey("jordan");
            yield* world.laptop.roster.pinFirst(signer);
            const rosterSnapshot = yield* world.laptop.roster.current;

            const { send, reply, arrived, store } = yield* world.start;

            const idUnsigned = yield* send();
            yield* reply(idUnsigned, "answer-unsigned", blue("Unsigned reply arrives."));
            yield* arrived(idUnsigned);
            const [firstMessage] = yield* world.inThread;
            assert.isDefined(firstMessage);
            const promptWithPinnedKey = withMessageSenderNote(
              {
                createdBy: firstMessage!.by,
                creationSource: firstMessage!.source,
              },
              firstMessage!.text,
              { keys: rosterSnapshot.keys, overrides: [] },
            );
            assert.include(
              promptWithPinnedKey,
              "[T3 Code: unsigned, from a signed-in client of this environment.]",
            );

            yield* world.laptop.settings.updateSettings({ signedMessagesOnly: true });
            const idHeld = yield* send();
            yield* reply(idHeld, "answer-held", blue("Hold until signed-only is off."));

            for (const pause of [
              "1 second",
              "2 seconds",
              "4 seconds",
              "8 seconds",
              "16 seconds",
              "32 seconds",
              "64 seconds",
              "128 seconds",
              "256 seconds",
              "5 minutes",
              "5 minutes",
            ] as const) {
              yield* TestClock.adjust(pause);
            }

            assert.strictEqual((yield* world.inThread).length, 1);
            assert.strictEqual(world.sent.length, 1);
            const heldSaid = yield* store.said(idHeld).pipe(store.read("test"));
            const heldUser = heldSaid.filter((each) => each.by === "user");
            assert.strictEqual(heldUser.length, 1);
            assert.isNull(heldUser[0]!.arrival);
            assert.isTrue(
              logged.some(
                (entry) =>
                  typeof entry.message === "string" && entry.message.includes("Signed only"),
              ),
              `expected explicit Signed only refusal log, got: ${JSON.stringify(logged.map((e) => e.message))}`,
            );

            yield* world.laptop.settings.updateSettings({ signedMessagesOnly: false });
            yield* TestClock.adjust("5 minutes");
            const deliveries = yield* arrived(idHeld);
            assert.strictEqual(deliveries[0]?.reached, "thread");
            const messagesInThread = yield* world.inThread;
            assert.strictEqual(messagesInThread.length, 2);
            assert.include(messagesInThread[1]!.text, "Hold until signed-only is off.");
          }),
        ).pipe(Effect.provide(Logger.layer([captureLogger])));
      }),
  );
});

describe("signed mailbox replies", () => {
  it.effect(
    "admits both slices under Signed only, binds each address and keeps policy words private",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const signer = yield* testSigningKey("jordan");
          yield* world.laptop.roster.pinFirst(signer);
          const { sendToScreen, mailbox, arrived, policyAnswer, store } = yield* world.start;
          const { id, letInWithQuestion } = yield* sendToScreen;
          const some = yield* letInWithQuestion;
          const detail = yield* mailbox.get({ mailId: id });
          assert.equal(detail.policyTarget?.threadId, policyThreadId);
          const reply = words("Not too dark.  ", {
            answers: { colour: { picked: ["Blue"] }, ...some },
            comments: [
              { seq: 1, text: "Matte", id: "sender", on: { what: "question", question: "colour" } },
              {
                seq: 1,
                text: "Private",
                id: "policy",
                on: { what: "question", question: detail.policyTarget!.questionId },
              },
            ],
          });
          const kind = { is: "chat", by: "user" } as const;
          const row = yield* signedReply(signer, detail, reply, "signed", kind);
          yield* world.laptop.settings.updateSettings({ signedMessagesOnly: true });
          yield* mailbox.reply({ surface: "desktop", mails: [row] });
          yield* TestClock.adjust("10 seconds");
          yield* arrived(id);
          yield* policyAnswer(id, (delivery) => delivery.reached === "thread");
          const sender = (yield* world.orchestrator.getThreadProjection(threadId)).messages.at(-1)!;
          const policy = (yield* world.orchestrator.getThreadProjection(
            policyThreadId,
          )).messages.at(-1)!;
          assert.equal(sender.signature?.verdict.is, "valid");
          assert.equal(policy.signature?.verdict.is, "valid");
          assert.include(sender.signature!.signedText!, "Kind: chat");
          assert.include(policy.signature!.signedText!, "Kind: chat");
          assert.equal(sender.signature?.statement.id, `mail-reply:${row.messageId}`);
          assert.equal(policy.signature?.statement.id, `mail-reply:policy-agent:${row.messageId}`);
          assert.include(sender.signature!.signedText!, "Matte");
          assert.include(sender.signature!.signedText!, "Not too dark.  ");
          assert.notInclude(sender.signature!.signedText!, "Private");
          assert.include(policy.signature!.signedText!, "Private");
          assert.notInclude(policy.signature!.signedText!, "Not too dark.");
          assert.notInclude(sender.signature!.signedText!, "Always answer");
          const delivered = (yield* store.said(id).pipe(store.read("test"))).find(
            (message) => message.by === "user",
          )!;
          assert.isUndefined(delivered.message.policySignature);
          assert.deepStrictEqual(delivered.message.kind, kind);
          assert.notInclude(JSON.stringify(delivered.message.reply), "Private");
          const roster = yield* world.laptop.roster.current;
          const prompt = withMessageSenderNote(sender, sender.text, {
            keys: roster.keys,
            overrides: [],
          });
          assert.include(prompt, "[T3 Code: signed by jordan");
          assert.include(prompt, "surrounding instructions");
          for (const [own, other] of [
            [sender, policy],
            [policy, sender],
          ] as const) {
            const checked = yield* Effect.promise(() =>
              verifyMessageSignature(own.signature!, own.signature!.signedText!, roster, {
                expectedTo: other.signature!.statement.to,
              }),
            );
            assert.deepStrictEqual(checked.verdict, { is: "bad", why: "wrong_address" });
          }
        }),
      ),
  );

  it.effect("rechecks a held click after a restart without claiming or unarchiving it early", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const signer = yield* testSigningKey("jordan");
        const first = yield* world.start;
        const id = yield* first.sendFromT3;
        const row = yield* signedReply(signer, yield* first.mailbox.get({ mailId: id }), goesOn());
        yield* world.command("thread.archive");
        yield* world.laptop.settings.updateSettings({ signedMessagesOnly: true });
        yield* first.mailbox.reply({ surface: "desktop", mails: [row] });
        yield* TestClock.adjust("10 seconds");
        const [wait] = yield* first.heldBack(id);
        assert.deepInclude(wait, {
          waits: {
            reason: "signed_only",
            signedOnly: { reason: "unknown_key" },
            thread: { environmentId: EnvironmentId.make("environment-laptop"), threadId },
          },
        });
        assert.deepStrictEqual(yield* world.laptop.sql`SELECT * FROM mailbox_outbox_click`, []);
        assert.isNotNull((yield* world.orchestrator.getThreadShell(threadId))!.archivedAt);
        yield* first.stop;
        yield* world.laptop.roster.pinFirst(signer);
        const second = yield* world.start;
        yield* second.arrived(id);
        assert.isNull((yield* world.orchestrator.getThreadShell(threadId))!.archivedAt);
        assert.equal(world.goOn.taken.length, 1);
        const signed = (yield* world.orchestrator.getThreadProjection(threadId)).messages.at(
          -1,
        )!.signature;
        assert.equal(signed?.verdict.is, "valid");
        assert.equal(signed?.signedText, `Action: ${letItGoOn.label}`);
        yield* second.stop;
        yield* world.start;
        yield* TestClock.adjust("5 minutes");
        assert.equal(world.goOn.taken.length, 1);
      }),
    ),
  );

  it.effect("verifies every signed image even when the provider can take only 80 MiB", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const signer = yield* testSigningKey("jordan");
        yield* world.laptop.roster.pinFirst(signer);
        yield* world.laptop.settings.updateSettings({ signedMessagesOnly: true });
        const { send, mailbox, heldBack, arrived } = yield* world.start;
        const { attachmentsDir, fileSystem } = world.laptop;
        const id = yield* send();
        yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
        const bytes = new Uint8Array(9 * 1024 * 1024);
        bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        const files = [];
        for (let i = 0; i < 9; i++) {
          bytes[8] = i;
          const attachmentId = createPendingAttachmentId("png");
          const name = MailFileName.make(`photo-${i}.png`);
          yield* fileSystem.writeFile(`${attachmentsDir}/${attachmentId}.png`, bytes);
          files.push(yield* mailbox.addFile({ mailId: id, attachmentId, name }));
        }
        const row = yield* signedReply(
          signer,
          yield* mailbox.get({ mailId: id }),
          words("Photos", { files }),
        );
        yield* mailbox.reply({ surface: "desktop", mails: [row] });
        yield* TestClock.adjust("10 seconds");
        const [delivery] = yield* Effect.race(arrived(id), heldBack(id));
        assert.equal(delivery?.reached, "thread");
        const message = (yield* world.orchestrator.getThreadProjection(threadId)).messages.at(-1)!;
        assert.equal(message.signature?.verdict.is, "valid");
        assert.lengthOf(message.signature!.statement.files!, 9);
        assert.deepStrictEqual(
          message.attachments.map(({ name }) => name),
          files.slice(0, 8).map(({ name }) => name),
        );
      }),
    ),
  );

  it.effect("admits a signed follow-up while an earlier unsigned reply stays held", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const signer = yield* testSigningKey("jordan");
        yield* world.laptop.roster.pinFirst(signer);
        yield* world.laptop.settings.updateSettings({ signedMessagesOnly: true });
        const { send, reply, mailbox, heldBack, hears, store, arrived } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "unsigned", blue("First reply"));
        assert.deepStrictEqual(yield* heldBack(id), [waitsForSignedOnly(threadId)]);
        const row = yield* signedReply(
          signer,
          yield* mailbox.get({ mailId: id }),
          words("Second reply"),
        );
        yield* hears(id, "signed", 3, row.reply, { signature: row.signature });
        yield* TestClock.adjust("5 minutes");
        const entries = (yield* store.said(id).pipe(store.read("test"))).filter(
          (each) => each.by === "user",
        );
        assert.equal(entries[0]?.wait?.reason, "signed_only");
        assert.isNull(entries[0]?.arrival);
        assert.isNull(entries[1]?.wait);
        assert.equal(entries[1]?.arrival?.reached, "thread");
        const { messages } = yield* world.orchestrator.getThreadProjection(threadId);
        assert.lengthOf(messages, 1);
        assert.equal(messages[0]?.signature?.verdict.is, "valid");
        assert.equal(messages[0]?.signature?.signedText, "Second reply");
        yield* world.laptop.settings.updateSettings({ signedMessagesOnly: false });
        yield* TestClock.adjust("5 minutes");
        yield* arrived(id, 2);
        assert.lengthOf(yield* world.inThread, 2);
      }),
    ),
  );

  it.effect(
    "re-hashes a cached file before admitting its reply and reports the blocked signature",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const signer = yield* testSigningKey("jordan");
          yield* world.laptop.roster.pinFirst(signer);
          yield* world.laptop.settings.updateSettings({ signedMessagesOnly: true });
          const { send, mailbox, heldBack, arrived } = yield* world.start;
          const { attachmentsDir, fileSystem } = world.laptop;
          const id = yield* send();
          const attachmentId = createPendingAttachmentId("txt");
          yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
          yield* fileSystem.writeFileString(`${attachmentsDir}/${attachmentId}.txt`, "a note");
          const name = MailFileName.make("notes.txt");
          const file = yield* mailbox.addFile({ mailId: id, attachmentId, name });
          const row = yield* signedReply(
            signer,
            yield* mailbox.get({ mailId: id }),
            words("Read this", { files: [file] }),
          );
          const cached = createDeterministicAttachmentId(
            threadId,
            `mail-reply:${row.messageId}:${name}`,
            "txt",
          )!;
          const path = `${attachmentsDir}/${cached}.txt`;
          yield* fileSystem.writeFileString(path, "a fake");
          yield* mailbox.reply({ surface: "desktop", mails: [row] });
          yield* TestClock.adjust("10 seconds");
          const [wait] = yield* heldBack(id);
          assert.deepStrictEqual(wait?.reached === "not_yet" && wait.waits?.signedOnly, {
            reason: "bad_signature",
            problem: "file_changed",
          });
          assert.deepStrictEqual(yield* world.inThread, []);
          yield* fileSystem.writeFileString(path, "a note");
          yield* TestClock.adjust("5 minutes");
          yield* arrived(id);
          const message = (yield* world.orchestrator.getThreadProjection(threadId)).messages.at(
            -1,
          )!;
          assert.equal(message.signature?.verdict.is, "valid");
          assert.deepStrictEqual(message.signature?.statement.files, [
            { name, sha256: file.sha256 },
          ]);
        }),
      ),
  );

  it.effect("labels altered text, altered user kind, and a replay at another message id", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const signer = yield* testSigningKey("jordan");
        yield* world.laptop.roster.pinFirst(signer);
        const { send, mailbox, hears, arrived } = yield* world.start;
        const id = yield* send();
        const detail = yield* mailbox.get({ mailId: id });
        const row = yield* signedReply(signer, detail, blue("Keep.  "));
        const flipped = yield* signedReply(signer, detail, blue("Keep."), "flipped", {
          is: "chat",
          by: "user",
        });
        yield* hears(id, "signed", 2, blue("Keep."), { signature: row.signature });
        yield* hears(id, "replay", 3, row.reply, { signature: row.signature });
        yield* hears(id, "flipped", 4, flipped.reply, {
          kind: { is: "answer", by: "user" },
          signature: flipped.signature,
        });
        yield* arrived(id, 3);
        const { messages } = yield* world.orchestrator.getThreadProjection(threadId);
        assert.deepStrictEqual(
          messages.map((message) => message.signature?.verdict),
          [
            { is: "bad", why: "context_changed" },
            { is: "bad", why: "wrong_address" },
            { is: "bad", why: "mismatch" },
          ],
        );
      }),
    ),
  );

  it.effect("relays the signed original to a moved thread without executing a remote action", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const signer = yield* testSigningKey("jordan");
        yield* world.laptop.roster.pinFirst(signer);
        const { sendFromT3, mailbox, arrived } = yield* world.start;
        const id = yield* sendFromT3;
        const row = yield* signedReply(
          signer,
          yield* mailbox.get({ mailId: id }),
          goesOn("Continue"),
        );
        yield* world.moveAway;
        yield* mailbox.reply({ surface: "desktop", mails: [row] });
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* arrived(id))[0]?.reached, "moved_thread");
        const quotes = world.calls[0]!.arguments.quotes as Array<{ carried: string }>;
        const proof = signedBlock.parse(quotes[0]!.carried)!;
        const roster = yield* world.laptop.roster.current;
        const result = yield* Effect.promise(() =>
          verifyMessageSignature(proof, proof.words, roster),
        );
        assert.equal(result.verdict.is, "valid");
        assert.equal(proof.statement.to.threadId, threadId);
        assert.equal(world.calls[0]!.arguments.threadId, there);
        assert.deepStrictEqual(world.goOn.taken, []);
      }),
    ),
  );
});

describe("an answer while the environment takes only signed messages", () => {
  type Running = Effect.Success<World["start"]>;
  const onlySigned = (world: World, signedMessagesOnly: boolean) =>
    world.laptop.settings.updateSettings({ signedMessagesOnly });
  const noWaitsLeft = Effect.fnUntraced(function* ({ laptop }: World) {
    const left = yield* laptop.sql`
      SELECT message_id FROM mailbox_outbox_wait
      UNION ALL SELECT message_id FROM mailbox_message_wait
      UNION ALL SELECT message_id FROM mailbox_policy_reply_wait
    `;
    assert.deepStrictEqual(left, []);
  });
  const isIn = ({ reached }: MailDelivery) => reached === "thread";
  const waits = (delivery: MailDelivery) => "waits" in delivery;

  const plain = Effect.fnUntraced(function* (_world: World, { send, mailbox }: Running) {
    const id = yield* send();
    return { ids: [id], answer: mailbox.reply(says("answer", blue("Not too dark."), 1, id)) };
  });
  const inABundle = Effect.fnUntraced(function* (world: World, { send, mailbox }: Running) {
    const ids = [yield* send(), yield* send()] as const;
    yield* world.laptop.sql`
      UPDATE mailbox_mail
      SET summary_json = json_set(summary_json, '$.bundle', json('{"id":"doors","title":"Doors"}'))
    `;
    const [first, second] = ids.map(
      (id, row) => says(`answer ${row}`, blue(`Door ${row}.`), 1, id).mails[0],
    );
    return { ids, answer: mailbox.reply({ surface: "web", mails: [first!, second!] }) };
  });
  const clicked = Effect.fnUntraced(function* (_world: World, { sendFromT3, mailbox }: Running) {
    const id = yield* sendFromT3;
    return { ids: [id], answer: mailbox.reply(says("click", goesOn(), 1, id)) };
  });

  it.effect("counts a chat waiting for a signature until the agent can receive it", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { mailbox, send, heldBack, arrived } = yield* world.start;
        const id = yield* send();
        yield* onlySigned(world, true);
        const [row] = says("chat", words("Can I see it?"), 1, id).mails;
        yield* mailbox.reply({
          surface: "web",
          mails: [{ ...row, kind: { is: "chat", by: "user" } }],
        });
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(yield* heldBack(id), [waitsForSignedOnly(threadId)]);
        assert.deepStrictEqual((yield* mailbox.get({ mailId: id })).status, { state: "open" });
        const held = yield* untilMailIs(mailbox, "open", id);
        assert.strictEqual(held.counts.open, 1);
        assert.deepStrictEqual(held.mails[0]?.status, { state: "open" });
        yield* onlySigned(world, false);
        yield* TestClock.adjust("5 minutes");
        yield* arrived(id);
        const received = yield* mailbox.get({ mailId: id });
        assert.deepStrictEqual(received.status, {
          state: "open",
          waitingOnAgent: received.messages[1]!.at,
        });
        assert.strictEqual((yield* untilMailIs(mailbox, "open", id)).counts.open, 0);
      }),
    ),
  );

  it.effect.each<[string, typeof plain | typeof inABundle | typeof clicked]>([
    ["a plain mail", plain],
    ["each mail of a bundle", inABundle],
    ["a click in T3's own mail", clicked],
  ])("says so and goes in once it may, over a restart: %s", ([, prepare]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const { ids, answer } = yield* prepare(world, first);
        yield* onlySigned(world, true);
        yield* answer;
        yield* TestClock.adjust("10 seconds");
        const waiting = waitsForSignedOnly(threadId);
        for (const id of ids) {
          assert.deepStrictEqual(yield* first.heldBack(id), [waiting]);
        }
        yield* first.stop;

        yield* Queue.clear(world.looks);
        const second = yield* world.start;
        yield* Queue.take(world.looks);
        yield* TestClock.adjust("5 minutes");
        yield* Queue.take(world.looks);
        assert.deepStrictEqual(world.sent, []);

        yield* onlySigned(world, false);
        yield* TestClock.adjust("5 minutes");
        for (const id of ids) {
          assert.strictEqual((yield* second.answeredPolicyAgent(id))[0]?.reached, "thread");
        }
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual(world.sent.length, ids.length);
        assert.strictEqual((yield* world.inThread).length, ids.length);
        assert.strictEqual(world.goOn.taken.length, prepare === clicked ? 1 : 0);
        yield* noWaitsLeft(world);
      }),
    ),
  );

  it.effect.each<[string, "sendToScreen" | "bringToScreen"]>([
    ["of this machine", "sendToScreen"],
    ["from a linked machine", "bringToScreen"],
  ])("holds the policy agent's answer in a mail %s, over a restart", ([, bring]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const { id, letInWithQuestion } = yield* first[bring];
        const some = yield* letInWithQuestion;
        yield* onlySigned(world, true);
        const answers = { colour: { picked: ["Blue"] }, ...some };
        yield* first.reply(id, "both", words("Not too dark.", { answers }));
        const waiting = waitsForSignedOnly(policyThreadId);
        assert.deepStrictEqual(yield* first.policyAnswer(id, waits), [waiting]);
        yield* first.stop;

        yield* onlySigned(world, false);
        const second = yield* world.start;
        yield* second.policyAnswer(id, isIn);
        if (bring === "sendToScreen") yield* second.arrived(id);
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* world.inPolicyThread).length, 1);
        assert.strictEqual((yield* world.inThread).length, bring === "sendToScreen" ? 1 : 0);
        yield* noWaitsLeft(world);
      }),
    ),
  );

  it.effect("tells each half of an answer what it waits for", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendToScreen, reply, heldBack, policyAnswer, answeredPolicyAgent } =
          yield* world.start;
        const { id, letInWithQuestion } = yield* sendToScreen;
        const some = yield* letInWithQuestion;
        yield* world.moveAway;
        world.next.movedIs = "out of reach";
        yield* onlySigned(world, true);
        yield* reply(id, "both", words("Not too dark.", { answers: some }));
        assert.deepStrictEqual(yield* heldBack(id), [
          { reached: "not_yet", waits: linkRefuses(there) },
        ]);
        assert.deepStrictEqual(yield* policyAnswer(id, waits), [
          waitsForSignedOnly(policyThreadId),
        ]);

        world.next.movedIs = "open";
        yield* onlySigned(world, false);
        yield* TestClock.adjust("5 minutes");
        yield* policyAnswer(id, isIn);
        assert.strictEqual((yield* answeredPolicyAgent(id))[0]?.reached, "moved_thread");
        yield* noWaitsLeft(world);
      }),
    ),
  );

  it.effect("names the refused link when both keep the policy agent's answer", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendToScreen, reply, heldBack } = yield* world.start;
        const { id, letInWithQuestion } = yield* sendToScreen;
        const some = yield* letInWithQuestion;
        const now = ThreadId.make("thread-policy-now");
        yield* world.createThread(now, "User policy");
        yield* world.laptop.settings.updateSettings({ mailbox: { screenerThreadId: now } });
        yield* world.moveAwayOf(policyThreadId);
        world.next.movedIs = "out of reach";
        yield* onlySigned(world, true);
        yield* reply(id, "own", words("", { answers: some }));
        const waiting: MailDelivery = { reached: "not_yet", waits: linkRefuses(there) };
        assert.deepStrictEqual(yield* heldBack(id), [waiting]);
        yield* TestClock.adjust("5 minutes");
        assert.deepStrictEqual(yield* heldBack(id), [waiting]);
        assert.deepStrictEqual(world.sent, []);
      }),
    ),
  );

  it.effect("no longer says so once its thread moved to a machine that doesn't answer", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendToScreen, reply, heldBack, policyAnswer, answeredPolicyAgent } =
          yield* world.start;
        const { id, letInWithQuestion } = yield* sendToScreen;
        const some = yield* letInWithQuestion;
        yield* onlySigned(world, true);
        yield* reply(id, "own", words("", { answers: some }));
        assert.deepStrictEqual(yield* heldBack(id), [waitsForSignedOnly(policyThreadId)]);

        yield* world.moveAwayOf(policyThreadId);
        world.next.movedIs = "silent";
        yield* TestClock.adjust("5 minutes");
        const plainly = (delivery: MailDelivery) => !isIn(delivery) && !waits(delivery);
        assert.deepStrictEqual(yield* policyAnswer(id, plainly), [{ reached: "not_yet" }]);
        yield* noWaitsLeft(world);

        world.next.movedIs = "open";
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* answeredPolicyAgent(id))[0]?.reached, "moved_thread");
      }),
    ),
  );

  it.effect("goes nowhere when the user takes it back in time, and in when it's too late", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, mailbox, heldBack, answeredPolicyAgent } = yield* world.start;
        yield* onlySigned(world, true);
        const id = yield* send();
        const undoOf = (name: string) =>
          mailbox.undo({ mails: [{ mailId: id, messageId: messageIdOf(name) }] });
        yield* mailbox.reply(says("back", blue("one"), 1, id));
        yield* TestClock.adjust("9 seconds");
        yield* undoOf("back");
        yield* mailbox.reply(says("stays", blue("two"), 1, id));
        yield* TestClock.adjust("10 seconds");
        yield* heldBack(id);
        const tooLate = yield* Effect.flip(undoOf("stays"));
        assert.strictEqual(tooLate._tag, "MailUndoTooLateError");

        yield* onlySigned(world, false);
        yield* TestClock.adjust("5 minutes");
        yield* answeredPolicyAgent(id);
        const said = (yield* world.inThread).map(({ text }) => text.split("\n").at(-1));
        assert.deepStrictEqual(said, ["two"]);
      }),
    ),
  );

  it.effect("goes in once though the agent tries to withdraw the answered mail", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, outbox, heldBack, arrived } = yield* world.start;
        const id = yield* send();
        yield* onlySigned(world, true);
        yield* reply(id, "answer", blue("Not too dark."));
        yield* heldBack(id);
        const refused = yield* Effect.flip(outbox.withdraw({ caller: agent, mailId: id }));
        assert.strictEqual(refused._tag, "MailAlreadyClosedError");
        yield* onlySigned(world, false);
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* arrived(id))[0]?.reached, "thread");
        assert.strictEqual((yield* world.inThread).length, 1);
        assert.strictEqual(world.sent.length, 1);
      }),
    ),
  );

  it.effect("leaves an archived thread archived until it goes in, with its file", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, mailbox, heldBack, arrived } = yield* world.start;
        const { attachmentsDir, fileSystem } = world.laptop;
        const id = yield* send();
        const attachmentId = createPendingAttachmentId("txt");
        yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
        yield* fileSystem.writeFileString(`${attachmentsDir}/${attachmentId}.txt`, "a note");
        const name = MailFileName.make("notes.txt");
        const file = yield* mailbox.addFile({ mailId: id, attachmentId, name });
        yield* world.command("thread.archive");
        yield* onlySigned(world, true);
        yield* reply(id, "answer", words("See this.", { files: [file] }));
        yield* heldBack(id);
        assert.isNotNull((yield* world.orchestrator.getThreadShell(threadId))!.archivedAt);

        yield* onlySigned(world, false);
        yield* TestClock.adjust("5 minutes");
        yield* arrived(id);
        assert.isNull((yield* world.orchestrator.getThreadShell(threadId))!.archivedAt);
        const [message] = yield* world.inThread;
        const [attachment] = message!.attachments;
        const path = resolveAttachmentPath({ attachmentsDir, attachment: attachment! });
        assert.strictEqual(yield* fileSystem.readFileString(path!), "a note");
      }),
    ),
  );
});

describe("a click in T3's own mail", () => {
  it.effect("takes the action the thread is offered, with what the user typed beside it", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived } = yield* world.start;
        const id = yield* sendFromT3;
        yield* reply(id, "click", goesOn("Finish the lid too."));
        assert.strictEqual((yield* arrived(id))[0]?.reached, "thread");
        assert.deepStrictEqual(world.goOn.taken, [
          { actionId: letItGoOn.id, text: "Finish the lid too." },
        ]);
        const [message] = yield* world.inThread;
        assert.deepInclude(message, { by: "user", took: { ...letItGoOn, mailId: id } });
        assert.include(message!.text, "T3 Code wrote that mail, not you");
        assert.isTrue(
          message!.text.endsWith(`${breakMentions(letItGoOn.label)}\n\nFinish the lid too.`),
        );
      }),
    ),
  );

  it.effect("moves nothing when the user takes it back within its 10 seconds", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived, mailbox } = yield* world.start;
        const id = yield* sendFromT3;
        const click = says("click", goesOn(), 1, id);
        yield* mailbox.reply(click);
        yield* TestClock.adjust("9 seconds");
        const { mailId, messageId } = click.mails[0];
        yield* mailbox.undo({ mails: [{ mailId, messageId }] });
        yield* reply(id, "words", words("Leave it."));
        yield* arrived(id);
        assert.deepStrictEqual(world.clicks, [undefined]);
        assert.deepStrictEqual(world.goOn.taken, []);
      }),
    ),
  );

  it.effect("goes in as a plain message once the offer is another one", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived } = yield* world.start;
        const id = yield* sendFromT3;
        world.goOn.offered = { ...letItGoOn, label: "Let it go on, to $150" };
        yield* reply(id, "click", goesOn());
        yield* arrived(id);
        assert.deepStrictEqual(world.goOn.taken, []);
        const [message] = yield* world.inThread;
        assert.isUndefined(message!.took);
        assert.isTrue(message!.text.endsWith(breakMentions(letItGoOn.label)));
      }),
    ),
  );

  it.effect("counts once a mail, though its mailbox lets a second one through", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived, hears } = yield* world.start;
        const id = yield* sendFromT3;
        yield* reply(id, "first", goesOn());
        yield* arrived(id);
        yield* hears(id, "second", 3, goesOn());
        yield* arrived(id, 2);
        assert.deepStrictEqual(
          world.clicks.map((click) => click?.actionId),
          [letItGoOn.id, undefined],
        );
        assert.strictEqual(world.goOn.taken.length, 1);
      }),
    ),
  );

  it.effect("counts once when a stop came between the send and its record", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const id = yield* first.sendFromT3;
        yield* first.reply(id, "click", goesOn());
        yield* first.arrived(id);
        yield* first.stop;
        const { sql } = world.laptop;
        yield* sql`UPDATE mailbox_outbox_message SET arrival_json = NULL, arrival_reported_at = NULL`;

        const second = yield* world.start;
        assert.strictEqual((yield* second.arrived(id))[0]?.reached, "thread");
        assert.strictEqual(world.goOn.taken.length, 1);
        assert.deepStrictEqual(
          (yield* world.inThread).map(({ took }) => took?.id),
          [letItGoOn.id],
        );
      }),
    ),
  );

  it.effect("isn't used up by plain words before it", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived, hears } = yield* world.start;
        const id = yield* sendFromT3;
        yield* reply(id, "words", words("Thanks, one moment."));
        yield* arrived(id);
        yield* hears(id, "click", 3, goesOn());
        yield* arrived(id, 2);
        assert.strictEqual(world.goOn.taken.length, 1);
      }),
    ),
  );

  it.effect("is still the first when the thread refused it and it goes again", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived } = yield* world.start;
        const id = yield* sendFromT3;
        world.next.is = (command) => ({ ...command, text: "x".repeat(200_000) });
        yield* reply(id, "click", goesOn());
        for (const pause of ["1 second", "2 seconds", "4 seconds"] as const) {
          yield* TestClock.adjust(pause);
        }
        yield* arrived(id);
        assert.strictEqual(new Set(world.sent).size, 2);
        assert.deepStrictEqual(
          (yield* world.inThread).map(({ took }) => took?.id),
          [letItGoOn.id],
        );
      }),
    ),
  );

  it.effect("is nothing an agent's mail can hold, whatever the reply to it claims", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { outbox, hears, mailbox, arrived } = yield* world.start;
        const { id } = yield* outbox.send({ caller: agent, draft: stopped });
        yield* untilMailIs(mailbox, "open", id);
        const claim = { origin: "t3", from: { origin: "t3", thread: { threadId } } };
        yield* hears(id, "click", 2, goesOn(), claim);
        yield* arrived(id);
        assert.deepStrictEqual(world.clicks, [undefined]);
        assert.deepStrictEqual(world.goOn.taken, []);
        assert.strictEqual((yield* world.goOn.findMail(id))?.origin, "agent");
        assert.isNull(yield* world.goOn.findMail("no mail's id"));
      }),
    ),
  );

  it.effect("stays plain words for a thread that moved to another machine", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, reply, arrived } = yield* world.start;
        const id = yield* sendFromT3;
        yield* world.moveAway;
        yield* reply(id, "click", goesOn());
        assert.strictEqual((yield* arrived(id))[0]?.reached, "moved_thread");
        const message = String(world.calls[0]?.arguments.message);
        assert.include(message, "a mail that T3 Code sent about this thread");
        assert.notInclude(message, "wrote that mail, not you");
        assert.deepStrictEqual(world.goOn.taken, []);
      }),
    ),
  );
});

describe("an answer the agent gave only in its thread", () => {
  it.effect.each([true, false])(
    "stays there and prompts one reminder, including when the server was off at turn end: %s",
    (offline) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const first = yield* world.start;
          const id = yield* first.send();
          yield* first.reply(id, "question", words("Which blue do you have?"));
          yield* first.arrived(id);
          if (offline) yield* first.stop;
          yield* world.endTurn("Navy and sky.");
          const next = offline ? yield* world.start : first;
          yield* next.settled();
          assert.deepStrictEqual(yield* next.answers(id), []);
          const [reminder, ...more] = yield* world.reminded;
          assert.deepStrictEqual(more, []);
          assert.include(reminder!.text, "Which blue do you have?");
          assert.notInclude(reminder!.text, "Navy and sky.");
          yield* world.endTurn("I already answered.");
          yield* next.stop;
          const restarted = yield* world.start;
          yield* restarted.settled();
          assert.deepStrictEqual(yield* restarted.answers(id), []);
          assert.strictEqual((yield* world.reminded).length, 1);
        }),
      ),
  );

  it.effect("stays there when the agent answered the mail itself in that turn", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { outbox, send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Which blue do you have?"));
        yield* arrived(id);
        yield* outbox.reply({ caller: agent, mailId: id, said: { body: "Navy and sky." } });
        yield* world.endTurn("I answered your mail.");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), ["Navy and sky."]);
        assert.strictEqual((yield* world.reminded).length, 0);
      }),
    ),
  );

  it.effect("leaves one reminder for two messages that got a turn of their own", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn({ supportsActiveSteering: false });
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "first", words("Which blue do you have?"));
        yield* reply(id, "second", words("And which red?"));
        yield* arrived(id, 2);
        yield* world.endTurn("The door is painted.");
        yield* TestClock.adjust("1 second");
        yield* world.endTurn("Navy and sky.");
        yield* world.endTurn("Brick.");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), []);
        const [reminder, ...more] = yield* world.reminded;
        assert.deepStrictEqual(more, []);
        assert.include(reminder!.text, "Which blue do you have?");
        assert.include(reminder!.text, "And which red?");
      }),
    ),
  );

  it.effect("stays there when the agent answers the mail itself after its last words", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { outbox, send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Which blue do you have?"));
        yield* arrived(id);
        yield* world.worker.drain();
        yield* world.agentSays("Let me look.");
        yield* outbox.reply({ caller: agent, mailId: id, said: { body: "Navy and sky." } });
        yield* world.endTurn(null);
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), ["Navy and sky."]);
        assert.strictEqual((yield* world.reminded).length, 0);
      }),
    ),
  );

  it.effect("stays there when the reply came into a turn that was running", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        const work = yield* world.handsWorkOn;
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Which blue do you have?"));
        yield* arrived(id);
        yield* world.endTurn("Navy and sky.");
        yield* TestClock.adjust("1 second");
        yield* work.reports;
        yield* world.endTurn("The tests pass.");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("stays there when its turn read a second reply too", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const door = yield* send();
        const gate = yield* send();
        yield* reply(door, "door", words("Which blue do you have?"));
        yield* arrived(door);
        yield* world.worker.drain();
        yield* world.agentSays("Navy and sky.");
        yield* reply(gate, "gate", words("Which red do you have?"));
        yield* arrived(gate);
        yield* world.endTurn("Brick.");
        yield* settled();
        assert.deepStrictEqual(yield* answers(door), []);
        assert.deepStrictEqual(yield* answers(gate), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("stays there when the user wrote in the chat during its turn", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Which blue do you have?"));
        yield* arrived(id);
        yield* world.worker.drain();
        yield* world.agentSays("Navy and sky.");
        yield* world.userSays("How is the garden?");
        yield* world.endTurn("The garden is done.");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("stays there when its turn was cut off, also once that goes on", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Which blue do you have?"));
        yield* arrived(id);
        const cutOff = yield* world.endTurn("Let me look", "interrupted");
        yield* settled();
        yield* world.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:test:go-on"),
          threadId,
          messageId: MessageId.make("message:test:go-on"),
          text: "Go on",
          attachments: [],
          manualContinuationOfRunId: cutOff,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* world.endTurn("Brick.");
        yield* TestClock.adjust("10 seconds");
        assert.deepStrictEqual(yield* answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 0);
      }),
    ),
  );

  it.effect("stays there when its turn handed work on that is still open", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Which blue do you have?"));
        yield* arrived(id);
        const work = yield* world.handsWorkOn;
        yield* world.endTurn("I look and will report.");
        yield* TestClock.adjust("10 seconds");
        yield* work.reports;
        yield* world.endTurn("Navy and sky.");
        yield* TestClock.adjust("10 seconds");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("stays there when its turn's work reported into another one with the server off", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const id = yield* first.send();
        yield* first.reply(id, "question", words("Which blue do you have?"));
        yield* first.arrived(id);
        yield* first.stop;
        const work = yield* world.handsWorkOn;
        yield* world.endTurn("I look and will report.");
        yield* world.startTurn();
        yield* work.reportsIntoTheRunningTurn;
        yield* world.endTurn("Navy and sky.");

        const second = yield* world.start;
        yield* second.settled();
        assert.deepStrictEqual(yield* second.answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("stays there while a command its turn started still runs, also once that ends", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Do the tests pass?"));
        yield* arrived(id);
        const command = yield* world.handsOn("command");
        yield* world.endTurn("They are running, I'll report back.");
        yield* TestClock.adjust("10 seconds");
        yield* command.closes;
        yield* TestClock.adjust("10 minutes");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("isn't waited for when the user only picked, or T3 wrote the mail", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { sendFromT3, send, reply, arrived, turns } = yield* world.start;
        const picked = yield* send();
        yield* reply(picked, "answer", blue());
        yield* arrived(picked);
        const fromT3 = yield* sendFromT3;
        yield* reply(fromT3, "words", words("Why so much?"));
        yield* arrived(fromT3);
        assert.deepStrictEqual(yield* turns, []);
      }),
    ),
  );
});

describe("the reminder of a reply that the agent didn't answer in its mail", () => {
  it.effect.each(["waiting", "on its way", "cancelled", "refused"] as const)(
    "counts an agent reply by position when it is %s and has no delivery number",
    (state) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.startTurn();
          const { send, mailbox, arrived, store, outbox, settled } = yield* world.start;
          const id = yield* send();
          const ref = { caller: agent, mailId: id };
          const question = "How long does the paint last?";
          const write = Effect.fnUntraced(function* (
            name: string,
            reply: MailReply,
            count: number,
          ) {
            const [entry] = says(name, reply, 1, id).mails;
            const kind = { is: count === 1 ? "chat" : "answer", by: "user" } as const;
            yield* mailbox.reply({ surface: "web", mails: [{ ...entry, kind }] });
            yield* TestClock.adjust("10 seconds");
            yield* arrived(id, count);
          });
          yield* write("chat", words(question), 1);
          const timed = state === "waiting" || state === "cancelled";
          const followUp = Effect.gen(function* () {
            yield* outbox.reply({
              ...ref,
              said: { body: "Ten years.", ...(timed ? { deliverAt: at("17:00:00") } : {}) },
              waitForMailbox: timed,
            });
            const agentReply = (yield* store.said(id).pipe(store.read("test"))).at(-1)!;
            assert.isTrue(agentReply.by === "agent" && agentReply.seq === null);
            yield* write("pick", blue(), 2);
            const picked = (yield* world.inThread).at(-1)!.text;
            assert.notInclude(picked, "You still owe them an answer");
            assert.notInclude(picked, question);
            if (timed) assert.include(picked, "Any new reply replaces it.");
            const turns = yield* store.awaitedTurns(threadId).pipe(store.read("test"));
            assert.isFalse(turns.some(({ messageId }) => messageId === messageIdOf("pick")));

            if (state === "cancelled") {
              assert.strictEqual((yield* outbox.withdraw(ref)).cancelledReplyId, agentReply.id);
            }
            if (state === "refused") {
              const now = DateTime.formatIso(yield* DateTime.now);
              yield* store.refused(agentReply.id, now).pipe(store.change("test"));
            }
            yield* write("thanks", words("Thanks"), 3);
            const latest = (yield* world.inThread).at(-1)!;
            yield* world.endTurn("I have the answer.");
            yield* settled();
            const [reminder, ...more] = yield* world.reminded;
            assert.deepStrictEqual(more, []);
            const owed = state === "cancelled" || state === "refused";
            for (const { text } of [latest, reminder!]) {
              assert.strictEqual(text.includes("You still owe them an answer"), owed, text);
              assert.strictEqual(text.includes(question), owed, text);
            }
          });
          yield* timed ? followUp : store.alone(id, followUp);
        }),
      ),
  );

  it.effect.each(["a pick", "thanks"])(
    "keeps an earlier question in the next turn and its reminder after %s",
    (followUp) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.startTurn();
          const { send, mailbox, arrived, settled, outbox, until } = yield* world.start;
          const mailId = yield* send();
          const question = "How long does the paint last?";
          const [first] = says("chat", words(question), 1, mailId).mails;
          const [second] = says(
            "answer",
            followUp === "thanks" ? words("Thanks") : blue(),
            1,
            mailId,
          ).mails;
          yield* mailbox.reply({
            surface: "web",
            mails: [{ ...first, kind: { is: "chat", by: "user" } }],
          });
          yield* mailbox.reply({
            surface: "web",
            mails: [{ ...second, kind: { is: "answer", by: "t3" } }],
          });
          yield* TestClock.adjust("10 seconds");
          yield* arrived(mailId, 2);
          const latest = (yield* world.inThread).at(-1)!;
          assert.include(latest.text, "T3 reads this as an answer.");
          assert.include(
            latest.text,
            "You still owe them an answer to what they wrote before this if it left an open question or concern on this topic",
          );
          assert.include(latest.text, question);
          assert.strictEqual((yield* mailbox.get({ mailId })).status.state, "closed");
          yield* world.endTurn("I have the answer.");
          yield* settled();
          const [reminder, ...more] = yield* world.reminded;
          assert.deepStrictEqual(more, []);
          assert.include(
            reminder!.text,
            "You still owe them an answer to what they wrote before this if it left an open question or concern on this topic",
          );
          assert.strictEqual(reminder!.text.split(question).length, 2);
          yield* outbox.reply({ caller: agent, mailId, said: { body: "At least ten years." } });
          yield* until(mailbox.get({ mailId }), ({ status }) => status.state === "open");
          assert.strictEqual((yield* untilMailIs(mailbox, "open", mailId)).counts.open, 1);
        }),
      ),
  );

  it.effect.each(["user", "t3"] as const)(
    "keeps the source of a chat from %s in the turn and reminder",
    (by) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.startTurn();
          const { send, mailbox, arrived, settled } = yield* world.start;
          const id = yield* send();
          const [mail] = says("chat", words("I worry the blue will fade."), 1, id).mails;
          yield* mailbox.reply({ surface: "web", mails: [{ ...mail, kind: { is: "chat", by } }] });
          yield* TestClock.adjust("10 seconds");
          yield* arrived(id);
          const { messages } = yield* world.orchestrator.getThreadProjection(threadId);
          const source =
            by === "user" ? "The user chose to keep this mail open." : "T3 reads this as chat.";
          const delivered = messages.find(({ id }) => id.startsWith("mail-reply:"))!;
          assert.include(delivered.text, source);
          assert.include(
            delivered.text,
            "Answer open questions or concerns on this topic in this mail",
          );
          assert.include(delivered.text, "`done`");
          assert.notInclude(delivered.text, "The user answered");
          yield* world.endTurn("The dye is lightfast.");
          yield* settled();
          const [reminder, ...more] = yield* world.reminded;
          assert.deepStrictEqual(more, []);
          assert.include(reminder!.text, source);
          assert.include(
            reminder!.text,
            "Answer any open question or concern on this topic in this mail",
          );
          assert.include(reminder!.text, "`done`");
          assert.notInclude(reminder!.text, "Carry out a change or decision silently");
        }),
      ),
  );

  const steeredIn = Effect.fnUntraced(function* (world: World) {
    yield* world.startTurn();
    const services = yield* world.start;
    const id = yield* services.send();
    yield* services.reply(id, "question", words("Which blue do you have?"));
    yield* services.arrived(id);
    return { ...services, id };
  });

  it.effect("goes to its thread once, from T3 and never as the user", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, settled, answers, turns } = yield* steeredIn(world);
        yield* world.endTurn("Navy and sky.");
        yield* settled();
        const [reminder, ...more] = yield* world.reminded;
        assert.deepStrictEqual(more, []);
        assert.deepInclude(reminder, { by: "agent", source: "server" });
        assert.include(reminder!.text, "not a message from the user");
        assert.include(reminder!.text, `(\`${id}\`)\nThey wrote:\n  > Which blue do you have?`);
        const { messages } = yield* world.orchestrator.getThreadProjection(threadId);
        const kept = messages.find((each) => each.id.startsWith("mail-reminder:"))!;
        assert.isFalse(isUserMessage(kept));
        assert.notInclude(kept.text, "Navy and sky.");

        yield* world.endTurn("They know it already.");
        yield* TestClock.adjust("1 hour");
        assert.deepStrictEqual(yield* turns, []);
        assert.strictEqual((yield* world.reminded).length, 1);
        assert.deepStrictEqual(yield* answers(id), []);
      }),
    ),
  );

  it.effect.each([
    ["isn't sent again when the server stopped right after it", true],
    ["still goes when the server stopped right before it", false],
  ] as const)("%s", ([, wasSent]) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* steeredIn(world);
        yield* first.stop;
        const claim = wasSent ? "sent" : "claimed";
        yield* world.laptop.sql`UPDATE mailbox_outbox_turn SET reminder = ${claim}`;
        yield* world.endTurn("Navy and sky.");
        if (wasSent) yield* world.t3Reminds("sent");

        const second = yield* world.start;
        yield* second.settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("names every mail of the thread that waits, in one message", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        const { send, reply, arrived, settled } = yield* world.start;
        const door = yield* send();
        const gate = yield* send();
        yield* reply(door, "door", words("Which blue do you have?"));
        yield* reply(door, "more", words("And how much?"));
        yield* reply(gate, "gate", words("Which red do you have?"));
        yield* arrived(door, 2);
        yield* arrived(gate);
        yield* world.endTurn("Navy, and brick.");
        yield* settled();
        const [reminder, ...more] = yield* world.reminded;
        assert.deepStrictEqual(more, []);
        assert.include(reminder!.text, "2 mails of yours");
        for (const said of [door, gate, "blue do you have?", "And how much?", "red do you have?"]) {
          assert.strictEqual(reminder!.text.split(said).length, 2, said);
        }
      }),
    ),
  );

  it.effect("still reminds the agent about a question after a timed answer is taken back", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, outbox, settled } = yield* steeredIn(world);
        const ref = { caller: agent, mailId: id };
        const waiting = yield* outbox.reply({
          ...ref,
          said: { body: "Navy and sky.", deliverAt: at("14:00:00") },
          waitForMailbox: true,
        });
        assert.strictEqual(waiting.status.state, "waiting");
        assert.strictEqual(
          (yield* outbox.withdraw(ref)).cancelledReplyId,
          waiting.waitingReply!.id,
        );
        yield* world.endTurn("I took it back.");
        yield* settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("isn't sent once the agent answered with its tool", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, outbox, settled } = yield* steeredIn(world);
        yield* outbox.reply({ caller: agent, mailId: id, said: { body: "Navy and sky." } });
        yield* world.endTurn("I answered your mail.");
        yield* settled();
        assert.deepStrictEqual(yield* world.reminded, []);
      }),
    ),
  );

  it.effect(
    "isn't sent once the agent closed the chat with done, and a later chat doesn't repeat the closed one",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.startTurn();
          const { send, mailbox, outbox, arrived, settled } = yield* world.start;
          const id = yield* send();
          yield* mailbox.reply({
            surface: "web",
            mails: [
              {
                mailId: id,
                messageId: messageIdOf("go-ahead"),
                lastSeen: 1,
                reply: words("Go ahead, start the migration."),
                kind: { is: "chat", by: "user" },
              },
            ],
          });
          yield* TestClock.adjust("10 seconds");
          yield* arrived(id);
          yield* outbox.done({ caller: agent, mailId: id });
          yield* world.endTurn("Started the migration.");
          yield* settled();
          assert.deepStrictEqual(yield* world.reminded, []);

          yield* world.startTurn();
          yield* mailbox.reply({
            surface: "web",
            mails: [
              {
                mailId: id,
                messageId: messageIdOf("later-question"),
                lastSeen: 1,
                reply: words("Which backup snapshot did you take?"),
                kind: { is: "chat", by: "user" },
              },
            ],
          });
          yield* TestClock.adjust("10 seconds");
          yield* arrived(id, 2);
          yield* world.endTurn("Checked the backup.");
          yield* settled();
          const [reminder, ...more] = yield* world.reminded;
          assert.deepStrictEqual(more, []);
          assert.include(reminder!.text, "Which backup snapshot did you take?");
          assert.notInclude(reminder!.text, "Go ahead, start the migration.");
        }),
      ),
  );

  it.effect("still reminds when a queued offline done is later refused by the mailbox", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        const { send, mailbox, store, turns, until, arrived, settled } = yield* world.start;
        const id = yield* send();
        yield* mailbox.reply({
          surface: "web",
          mails: [
            {
              mailId: id,
              messageId: messageIdOf("go-ahead-offline"),
              lastSeen: 1,
              reply: words("Go ahead, start the migration."),
              kind: { is: "chat", by: "user" },
            },
          ],
        });
        yield* TestClock.adjust("10 seconds");
        yield* arrived(id);
        yield* mailbox.saveDraft({ mailId: id, newest: 2, reply: words("Wait one second") });

        yield* store.alone(
          id,
          Effect.gen(function* () {
            const now = DateTime.formatIso(yield* DateTime.now);
            yield* store.queueAgentDone(id, 2, now).pipe(store.change("test.queueDone"));
            yield* world.endTurn("Started the migration.");
            yield* until(turns, (all) => all.length === 1 && all[0]!.looked === 1);
            assert.deepStrictEqual(yield* world.reminded, []);
          }),
        );

        yield* settled();
        const [reminder, ...more] = yield* world.reminded;
        assert.deepStrictEqual(more, []);
        assert.include(reminder!.text, "Go ahead, start the migration.");
        assert.isNull((yield* store.mail(id).pipe(store.read("test")))!.agentDone);
      }),
    ),
  );

  it.effect.each(["done", "withdrawn"] as const)("isn't sent for a mail that is %s", (outcome) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { mailbox, outbox, store, until, send, hears, arrived, settled } = yield* world.start;
        const id = yield* send(agent, { ...inADraft, questions: [] });
        yield* hears(id, "question", 2, words("Which blue do you have?"));
        yield* arrived(id);
        if (outcome === "done") {
          const { messages } = yield* mailbox.get({ mailId: id });
          const lastSeen = messages.at(-1)!.seq;
          yield* mailbox.done({ surface: "web", mails: [{ mailId: id, lastSeen }] });
        } else {
          yield* outbox.withdraw({ caller: agent, mailId: id });
        }
        yield* TestClock.adjust("1 minute");
        yield* until(
          store.mail(id).pipe(store.read("test")),
          (mail) => mail?.closing?.outcome === outcome,
        );
        yield* world.endTurn(null);
        yield* settled();
        assert.deepStrictEqual(yield* world.reminded, []);
      }),
    ),
  );

  it.effect("isn't sent when the turn was cut off", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { settled } = yield* steeredIn(world);
        yield* world.endTurn("Navy and", "interrupted");
        yield* settled();
        assert.deepStrictEqual(yield* world.reminded, []);
      }),
    ),
  );

  it.effect("waits until the work that the turn handed on is over", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { settled } = yield* steeredIn(world);
        const work = yield* world.handsWorkOn;
        yield* world.endTurn("I look and will report.");
        yield* TestClock.adjust("2 hours");
        assert.deepStrictEqual(yield* world.reminded, []);
        yield* work.reports;
        yield* world.endTurn("Navy and sky.");
        yield* TestClock.adjust("10 seconds");
        yield* settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("waits ten minutes at most for a command that doesn't end", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { settled, turns } = yield* steeredIn(world);
        yield* world.handsOn("command");
        yield* world.endTurn("The site is up.");
        yield* TestClock.adjust("9 minutes");
        assert.deepStrictEqual(yield* world.reminded, []);
        assert.strictEqual((yield* turns).length, 1);
        yield* TestClock.adjust("1 minute");
        yield* settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect.each([true, false])(
    "waits for a turn that runs after it, however long, and the agent answers there: %s",
    (answersThere) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const { id, outbox, settled } = yield* steeredIn(world);
          yield* world.userSays("And the window?", "queue_after_active");
          yield* world.endTurn("Navy and sky.");
          yield* world.nextTurn;
          yield* TestClock.adjust("90 minutes");
          assert.deepStrictEqual(yield* world.reminded, []);
          if (answersThere) {
            yield* outbox.reply({ caller: agent, mailId: id, said: { body: "Navy and sky." } });
          }
          yield* world.endTurn("The window is done.");
          yield* settled();
          assert.strictEqual((yield* world.reminded).length, answersThere ? 0 : 1);
        }),
      ),
  );

  it.effect("goes, and not the agent's last words, when a turn ran after open work", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, settled, answers } = yield* world.start;
        const id = yield* send();
        yield* reply(id, "question", words("Do the tests pass?"));
        yield* arrived(id);
        const command = yield* world.handsOn("command");
        yield* world.userSays("And the window?", "queue_after_active");
        yield* world.endTurn("They are running, I'll report back.");
        yield* world.nextTurn;
        yield* TestClock.adjust("11 minutes");
        yield* command.closesInTheRunningTurn;
        yield* world.endTurn("The window is done.");
        yield* settled();
        assert.deepStrictEqual(yield* answers(id), []);
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect.each([
    "answered",
    "restarted",
    "interrupted",
    "steered",
    "approval",
    "user_input",
    "link",
    "machine",
    "actions",
    "panel",
    "terminal",
  ] as const)("restores the previous settlement only after an uneventful reminder (%s)", (after) =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* world.start;
        const id = yield* first.send();
        yield* first.reply(id, "question", words("Which blue do you have?"));
        yield* first.arrived(id);
        if (after === "answered") {
          yield* world.nextTurn;
          const resolve = yield* world.openRequest("command", false);
          yield* resolve;
        }
        yield* first.stop;
        yield* world.endTurn("Navy and sky.");
        yield* world.checkpointed;
        yield* world.command("thread.settle");
        const shell = world.orchestrator.getThreadShell(threadId);
        const before = (yield* shell)!.settledAt;
        assert.isNotNull(before);
        yield* TestClock.adjust("2 minutes");
        const second = yield* world.start;
        yield* world.nextTurn;
        assert.strictEqual((yield* world.reminded).length, 1);
        assert.isNull((yield* shell)!.settledAt);
        if (after === "terminal") world.busyTerminals.add(threadId);
        if (after === "actions" || after === "panel" || after === "link" || after === "machine") {
          const { runs } = yield* world.orchestrator.getThreadProjection(threadId);
          const run = runs.at(-1)!;
          const offer = {
            commandId: CommandId.make("command:test:offer"),
            threadId,
            runId: run.id,
          };
          const card = {
            ...offer,
            nodeId: run.rootNodeId!,
            turnItemId: TurnItemId.make("item:offer"),
          };
          switch (after) {
            case "actions":
              yield* world.orchestrator.dispatch({
                ...offer,
                type: "thread.quick-actions.set",
                actions: [letItGoOn],
              });
              break;
            case "panel":
              yield* world.orchestrator.dispatch({
                ...offer,
                type: "thread.composer-panel.set",
                panel: {
                  title: "Pick a shade",
                  height: 200,
                  page: {
                    attachmentId: ChatAttachmentId.make(createAttachmentId(threadId, "html")!),
                  },
                },
              });
              break;
            case "link":
              yield* world.orchestrator.dispatch({
                ...card,
                type: "link_request.record",
                reason: "Find the palette",
                linkStatus: "pending",
              });
              break;
            case "machine":
              yield* world.orchestrator.dispatch({
                ...card,
                type: "machine_request.record",
                machineStatus: "pending",
                request: {
                  environmentId: elsewhere.environmentId,
                  machineName: "Attic",
                  reason: "Find the palette",
                  access: "read",
                  folders: ["/work"],
                  durationMs: 60_000,
                },
              });
          }
        }
        if (after === "approval" || after === "user_input") {
          const resolve = yield* world.openRequest(after === "approval" ? "command" : after, false);
          assert.isNull((yield* shell)!.settledAt);
          assert.isNotNull((yield* shell)!.pendingRuntimeRequest);
          yield* resolve;
        }
        if (after === "link" || after === "machine") {
          assert.strictEqual((yield* shell)!.pendingRuntimeRequest?.userOnly, true);
        }
        if (after === "steered") yield* world.userSays("And the window?");
        yield* second.outbox.reply({
          caller: agent,
          mailId: id,
          said: { body: "Navy and sky." },
        });
        if (after === "restarted") yield* second.stop;
        yield* world.endTurn(
          "I sent the answer.",
          after === "interrupted" ? "interrupted" : "completed",
        );
        const finished = after === "restarted" ? yield* world.start : second;
        yield* finished.settled();
        assert.deepStrictEqual(yield* finished.answers(id), ["Navy and sky."]);
        assert.strictEqual((yield* world.reminded).length, 1);
        const current = (yield* shell)!.settledAt;
        if (after === "answered" || after === "restarted") {
          assert.isNotNull(current);
          assert.strictEqual(DateTime.formatIso(current!), DateTime.formatIso(before!));
        } else assert.isNull(current);
      }),
    ),
  );

  it.effect("keeps the question when its own background work wakes a turn that fails", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { settled, turns } = yield* steeredIn(world);
        const work = yield* world.handsWorkOn;
        yield* world.endTurn("I look and will report.");
        yield* TestClock.adjust("1 minute");
        yield* work.reports;
        yield* world.endTurnWith(null, {
          status: "failed",
          failureItemOrdinal: 1,
          failure: makeProviderFailure({ message: "No answer." }),
        });
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(yield* world.reminded, []);
        assert.strictEqual((yield* turns).length, 1);
        yield* world.userSays("Try again.");
        yield* world.endTurn("Navy and sky.");
        yield* settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect("passes a reminder to the new machine if the thread moved at turn end", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const first = yield* steeredIn(world);
        yield* first.stop;
        yield* world.endTurn("Navy and sky.");
        yield* world.checkpointed;
        yield* world.moveAway;
        const next = yield* world.start;
        yield* next.settled();
        const [sent, ...others] = world.calls;
        assert.deepStrictEqual(others, []);
        assert.strictEqual(sent?.tool, "t3_thread_send");
        assert.strictEqual(sent?.arguments.threadId, there);
        assert.include(String(sent?.arguments.message), "Which blue do you have?");
        assert.include(String(sent?.arguments.message), "t3_mail_send");
        assert.notInclude(String(sent?.arguments.message), "Navy and sky.");
        assert.deepStrictEqual(yield* world.reminded, []);
        yield* next.stop;
        const restarted = yield* world.start;
        yield* restarted.settled();
        assert.strictEqual(world.calls.length, 1);
      }),
    ),
  );

  it.effect("does not count a pre-upgrade copy as the agent answering a later question", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { id, outbox, settled } = yield* steeredIn(world);
        yield* outbox.reply({ caller: agent, mailId: id, said: { body: "The earlier answer." } });
        yield* world.laptop.sql`
          UPDATE mailbox_outbox_message SET request_id = 'mail-turn:old'
          WHERE mail_id = ${id} AND author = 'agent' AND message_id <> mail_id
        `;
        yield* world.endTurn("Navy.");
        yield* settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );

  it.effect.each(["interrupted", "failed"] as const)(
    "keeps the first question until the next success when the queued turn is %s",
    (status) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const { settled, turns } = yield* steeredIn(world);
          yield* world.userSays("And the window?", "queue_after_active");
          yield* world.endTurn("Navy and sky.");
          yield* world.nextTurn;
          if (status === "interrupted") {
            yield* world.command("thread.stop");
            yield* world.endTurn(null, "interrupted");
          } else {
            yield* world.endTurnWith(null, {
              status,
              failureItemOrdinal: 1,
              failure: makeProviderFailure({ message: "No answer." }),
            });
          }
          yield* TestClock.adjust("10 minutes");
          assert.deepStrictEqual(yield* world.reminded, []);
          assert.strictEqual((yield* turns).length, 1);
          yield* world.userSays("Try the window again.");
          yield* world.endTurn("The window is ready.");
          yield* settled();
          const [reminder, ...more] = yield* world.reminded;
          assert.deepStrictEqual(more, []);
          assert.include(reminder!.text, "Which blue do you have?");
        }),
      ),
  );

  it.effect.each(["thread.stop", "thread.archive", "thread.settle"] as const)(
    "isn't sent after a %s while the turn's command still runs",
    (type) =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const { settled } = yield* steeredIn(world);
          yield* world.handsOn("command");
          yield* world.endTurn("The site is up.");
          yield* world.checkpointed;
          yield* TestClock.adjust("1 minute");
          yield* world.command(type);
          const left = yield* world.orchestrator.getThreadShell(threadId);
          yield* TestClock.adjust("10 minutes");
          yield* settled();
          assert.deepStrictEqual(yield* world.reminded, []);
          const { archivedAt, settledAt, latestRunId } =
            (yield* world.orchestrator.getThreadShell(threadId))!;
          assert.deepStrictEqual(
            { archivedAt, settledAt, latestRunId },
            {
              archivedAt: left!.archivedAt,
              settledAt: left!.settledAt,
              latestRunId: left!.latestRunId,
            },
          );
        }),
      ),
  );

  it.effect("leaves a thread at its usage limit to its own resume", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { settled, turns } = yield* steeredIn(world);
        const recovers = yield* world.limitRecovery;
        yield* world.userSays("And the window?", "queue_after_active");
        yield* world.endTurn("Navy and sky.");
        yield* world.endTurnAtItsLimit(DateTime.add(yield* DateTime.now, { hours: 1 }));
        yield* recovers;
        yield* TestClock.adjust("10 minutes");
        assert.strictEqual((yield* turns).length, 1);
        assert.deepStrictEqual(yield* world.reminded, []);
        yield* TestClock.adjust("1 hour");
        yield* recovers;
        assert.strictEqual((yield* world.resumedAfterItsLimit).length, 1);
        yield* world.endTurn("The window is ready.");
        yield* settled();
        assert.strictEqual((yield* world.reminded).length, 1);
      }),
    ),
  );
});
