import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MailDraft,
  MessageId,
  NodeId,
  OrchestratorMcpClientRequestId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeProviderSession, makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { agent, senderMachine } from "./LinkedMachines.testkit.ts";
import { at, setTime } from "./Mailbox.testkit.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as MailSelfSettle from "./MailSelfSettle.ts";
import * as OutboxStore from "./OutboxStore.ts";

const layerDatabase = SqlitePersistence.layerMemory;
const { threadId } = agent;
const environmentId = EnvironmentId.make("environment-laptop");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");

const makeProvider = (settings?: Parameters<typeof ServerSettings.layerTest>[0]) =>
  Effect.sync(() => {
    const queueByProviderThread = new Map<
      ProviderThreadId,
      Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
    >();
    const started: Array<{
      readonly text: string;
      readonly attemptId: string;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly rootNodeId: NodeId;
      readonly runOrdinal: number;
    }> = [];
    const emit = (
      providerThreadId: ProviderThreadId,
      event: ProviderAdapter.ProviderAdapterEvent,
    ) => {
      const targetQueue = queueByProviderThread.get(providerThreadId);
      if (targetQueue === undefined) {
        return Effect.die(`No session queue for ${providerThreadId}`);
      }
      return Queue.offer(targetQueue, event).pipe(Effect.asVoid);
    };
    const provider = {
      emit,
      started,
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
        const sessionEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId,
          providerSession: makeProviderSession(providerSessionId, now, {
            driver,
            providerInstanceId: instanceId,
            capabilities: provider.capabilities,
          }),
          events: Stream.fromQueue(sessionEvents),
          ensureThread: ({ threadId: id }) => {
            const providerThreadId = ProviderThreadId.make(`provider-thread:${id}`);
            queueByProviderThread.set(providerThreadId, sessionEvents);
            return Effect.succeed(
              makeProviderThread(id, providerThreadId, now, {
                driver,
                providerInstanceId: instanceId,
                providerSessionId,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              }),
            );
          },
          resumeThread: ({ providerThread }) => {
            queueByProviderThread.set(providerThread.id, sessionEvents);
            return Effect.succeed(providerThread);
          },
          startTurn: ({
            message,
            attemptId,
            providerThread,
            rootNodeId,
            providerTurnOrdinal,
            runOrdinal,
          }) => {
            queueByProviderThread.set(providerThread.id, sessionEvents);
            const providerTurnId = ProviderTurnId.make(`provider-turn:${attemptId}`);
            started.push({
              text: message.text,
              attemptId,
              providerThreadId: providerThread.id,
              providerTurnId,
              rootNodeId,
              runOrdinal,
            });
            return Queue.offer(sessionEvents, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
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
          },
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
    } satisfies ProviderAdapter.ProviderAdapter["Service"];
    const layerThreads = Layer.mergeAll(
      layerDatabase,
      ServerSettings.layerTest(settings ?? {}),
      ProviderReplayHarness.layerWithRegistry(
        { name: "mail-self-settle" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          ...(settings === undefined ? {} : { settings }),
        },
      ),
    ).pipe(Layer.provide(NodeCrypto.layer));
    return { provider, layerThreads };
  });

type Provider = Effect.Success<ReturnType<typeof makeProvider>>["provider"];

const makeWorld = Effect.fn("makeWorld")(function* (
  provider: Provider,
  options?: {
    readonly autoStartSelfSettle?: boolean;
    readonly failOutboxSend?: boolean;
    readonly failFirstSettle?: boolean;
  },
) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const settings = yield* ServerSettings.ServerSettingsService;
  const receipts = Context.get(
    yield* Layer.build(CommandReceiptStore.layer),
    CommandReceiptStore.CommandReceiptStoreV2,
  );
  const laptop = yield* senderMachine({
    threads: {
      getThreadShell: (id) => orchestrator.getThreadShell(id),
      dispatch: (command) => orchestrator.dispatch(command),
    },
    receipts,
  });
  const mailServices = yield* laptop.start;
  const outboxService: MailOutbox.MailOutbox["Service"] = options?.failOutboxSend
    ? {
        ...mailServices.outbox,
        send: () =>
          Effect.fail(
            new MailOutbox.MailRequestReusedError({
              clientRequestId: OrchestratorMcpClientRequestId.make("mail-and-settle:fail"),
            }),
          ),
      }
    : mailServices.outbox;

  const getThreadRecordsCalls: Array<ThreadId> = [];
  const spiedProjections: ProjectionStore.ProjectionStoreV2Shape = {
    ...projections,
    getThreadRecords: ((
      ...args: Parameters<ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"]>
    ) => {
      getThreadRecordsCalls.push(args[0]);
      return projections.getThreadRecords(...args);
    }) as ProjectionStore.ProjectionStoreV2Shape["getThreadRecords"],
  };

  const settleCommandIds: Array<CommandId> = [];
  const rejectedSettleCommandIds = new Set<CommandId>();
  let failedFirstSettle = false;
  const wrappedOrchestrator: Orchestrator.OrchestratorV2Shape = {
    ...orchestrator,
    dispatch: (command) => {
      if (command.type === "thread.settle") {
        settleCommandIds.push(command.commandId);
        if (options?.failFirstSettle && !failedFirstSettle) {
          failedFirstSettle = true;
          rejectedSettleCommandIds.add(command.commandId);
          return Effect.fail(
            new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Transient settle rejection",
            }),
          );
        }
        if (rejectedSettleCommandIds.has(command.commandId)) {
          return Effect.fail(
            new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
              commandId: command.commandId,
              commandType: command.type,
              detail: "Transient settle rejection",
            }),
          );
        }
      }
      return orchestrator.dispatch(command);
    },
  };

  const selfSettleLayer = MailSelfSettle.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Orchestrator.OrchestratorV2, wrappedOrchestrator),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, spiedProjections),
        Layer.succeed(MailOutbox.MailOutbox, outboxService),
        Layer.succeed(OutboxStore.OutboxStore, mailServices.store),
        Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          continuationRequests,
        ),
        Layer.succeed(ServerSettings.ServerSettingsService, settings),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("unused"),
        } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
      ),
    ),
  );
  const selfSettle = Context.get(
    yield* Layer.build(selfSettleLayer),
    MailSelfSettle.MailSelfSettle,
  );
  if (options?.autoStartSelfSettle !== false) {
    yield* selfSettle.start();
  }

  let ids = 0;
  const commandId = () => CommandId.make(`command:self-settle:${++ids}`);
  const createThread = (
    id: ThreadId = threadId,
    extra?: {
      readonly title?: string;
      readonly initialMessage?: {
        readonly text: string;
        readonly mailAndSettle?: boolean;
      };
    },
  ) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: commandId(),
      threadId: id,
      projectId: ProjectId.make("project-1"),
      title: extra?.title ?? "Check release blockers",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      ...(extra?.initialMessage === undefined
        ? {}
        : {
            initialMessage: {
              messageId: MessageId.make(`message:init:${++ids}`),
              text: extra.initialMessage.text,
              attachments: [],
              ...(extra.initialMessage.mailAndSettle === undefined
                ? {}
                : { mailAndSettle: extra.initialMessage.mailAndSettle }),
            },
          }),
    });

  const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );

  const startTurn = Effect.fnUntraced(function* (input: {
    readonly threadId?: ThreadId;
    readonly text: string;
    readonly mailAndSettle?: boolean;
    readonly notification?: boolean;
  }) {
    const targetThreadId = input.threadId ?? threadId;
    const started = yield* awaitEvent(
      (event) =>
        event.type === "provider-turn.updated" &&
        event.threadId === targetThreadId &&
        event.payload.status === "running",
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId: targetThreadId,
      messageId: MessageId.make(`message:self-settle:${++ids}`),
      text: input.text,
      attachments: [],
      dispatchMode: input.notification
        ? { type: "queue_after_active" }
        : { type: "start_immediately" },
      createdBy: input.notification ? "agent" : "user",
      creationSource: input.notification ? "server" : "web",
      ...(input.notification
        ? {
            notification: {
              source: { kind: "monitor" as const },
              outcome: "updated" as const,
              summary: "Scout completed",
            },
          }
        : {}),
      ...(input.mailAndSettle === undefined ? {} : { mailAndSettle: input.mailAndSettle }),
    });
    yield* worker.drain();
    yield* Fiber.join(started);
    const { runs } = yield* orchestrator.getThreadProjection(targetThreadId);
    const run = runs.at(-1)!;
    const startedTurn = provider.started.at(-1)!;
    return { run, startedTurn };
  });

  const emitAssistantMessage = Effect.fnUntraced(function* (input: {
    readonly threadId?: ThreadId;
    readonly run: { readonly id: RunId };
    readonly startedTurn: {
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly rootNodeId: NodeId;
    };
    readonly text: string;
    readonly ordinal: number;
    readonly phase?: "commentary" | "final_answer";
  }) {
    const now = yield* DateTime.now;
    const targetThreadId = input.threadId ?? threadId;
    const turnItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`turn-item:${++ids}`),
      threadId: targetThreadId,
      runId: input.run.id,
      nodeId: input.startedTurn.rootNodeId,
      providerThreadId: input.startedTurn.providerThreadId,
      providerTurnId: input.startedTurn.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      ...(input.phase === undefined ? {} : { phase: input.phase }),
      messageId: MessageId.make(`assistant-msg:${++ids}`),
      text: input.text,
      streaming: false,
    };
    const recorded = yield* awaitEvent(
      (event) =>
        event.type === "turn-item.updated" &&
        event.threadId === targetThreadId &&
        event.payload.id === turnItem.id,
    );
    yield* provider.emit(input.startedTurn.providerThreadId, {
      type: "turn_item.updated",
      driver,
      turnItem,
    });
    yield* Fiber.join(recorded);
  });

  const finishTurn = Effect.fnUntraced(function* (input: {
    readonly threadId?: ThreadId;
    readonly startedTurn: {
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly runOrdinal: number;
    };
    readonly status: "completed" | "interrupted" | "failed";
    readonly drainWorker?: boolean;
    readonly failure?: {
      readonly class: "provider_error" | "usage_limit";
      readonly message: string;
      readonly resetAt?: string;
    };
  }) {
    const targetThreadId = input.threadId ?? threadId;
    const ended = yield* awaitEvent(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === targetThreadId &&
        event.payload.status === input.status,
    );
    if (input.status === "failed") {
      yield* provider.emit(input.startedTurn.providerThreadId, {
        type: "turn.terminal",
        driver,
        providerThreadId: input.startedTurn.providerThreadId,
        providerTurnId: input.startedTurn.providerTurnId,
        runOrdinal: input.startedTurn.runOrdinal,
        failureItemOrdinal: 99,
        status: "failed",
        failure: {
          class: input.failure?.class ?? "provider_error",
          message: input.failure?.message ?? "Provider crashed",
          code: null,
          retryable: input.failure?.class === "usage_limit",
          ...(input.failure?.resetAt === undefined ? {} : { resetAt: input.failure.resetAt }),
        },
        threadDisposition: "reusable",
      });
    } else {
      yield* provider.emit(input.startedTurn.providerThreadId, {
        type: "turn.terminal",
        driver,
        providerThreadId: input.startedTurn.providerThreadId,
        providerTurnId: input.startedTurn.providerTurnId,
        runOrdinal: input.startedTurn.runOrdinal,
        status: input.status,
        failure: null,
        threadDisposition: "reusable",
      });
    }
    yield* Fiber.join(ended);
    if (input.drainWorker !== false) {
      yield* worker.drain();
    }
    yield* selfSettle.drain;
  });

  const emitCommandExecution = Effect.fnUntraced(function* (input: {
    readonly threadId?: ThreadId;
    readonly run: { readonly id: RunId };
    readonly startedTurn: {
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly rootNodeId: NodeId;
    };
    readonly id?: TurnItemId;
    readonly ordinal: number;
    readonly status: "running" | "completed";
    readonly command: string;
  }) {
    const now = yield* DateTime.now;
    const targetThreadId = input.threadId ?? threadId;
    const itemId = input.id ?? TurnItemId.make(`cmd-item:${++ids}`);
    const turnItem: OrchestrationV2TurnItem = {
      id: itemId,
      threadId: targetThreadId,
      runId: input.run.id,
      nodeId: input.startedTurn.rootNodeId,
      providerThreadId: input.startedTurn.providerThreadId,
      providerTurnId: input.startedTurn.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      status: input.status,
      title: input.command,
      startedAt: now,
      completedAt: input.status === "completed" ? now : null,
      updatedAt: now,
      type: "command_execution",
      input: input.command,
      completionWake: "always",
      ...(input.status === "completed" ? { exitCode: 0 } : {}),
    };
    const recorded = yield* awaitEvent(
      (event) =>
        event.type === "turn-item.updated" &&
        event.threadId === targetThreadId &&
        event.payload.id === itemId &&
        event.payload.status === input.status,
    );
    yield* provider.emit(input.startedTurn.providerThreadId, {
      type: "turn_item.updated",
      driver,
      turnItem,
    });
    yield* Fiber.join(recorded);
    return itemId;
  });

  const publishSubagent = Effect.fnUntraced(function* (subagent: OrchestrationV2Subagent) {
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:subagent:${++ids}`),
          type: "subagent.updated",
          threadId: subagent.threadId,
          ...(subagent.runId === null ? {} : { runId: subagent.runId }),
          occurredAt: now,
          payload: subagent,
        },
      ],
    });
    yield* selfSettle.drain;
  });

  const publishPendingRequest = Effect.fnUntraced(function* (input: {
    readonly threadId?: ThreadId;
    readonly run: { readonly id: RunId; readonly rootNodeId: NodeId | null };
    readonly requestId?: RuntimeRequestId;
    readonly status?: "pending" | "resolved";
  }) {
    const targetThreadId = input.threadId ?? threadId;
    const now = yield* DateTime.now;
    const { providerSessions } = yield* orchestrator.getThreadProjection(targetThreadId);
    const id = input.requestId ?? RuntimeRequestId.make(`request:${++ids}`);
    const status = input.status ?? "pending";
    const request: OrchestrationV2RuntimeRequest = {
      id,
      nodeId: NodeId.make(input.run.rootNodeId!),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      responseCapability: { type: "live", providerSessionId: providerSessions[0]!.id },
      status,
      createdAt: now,
      resolvedAt: status === "resolved" ? now : null,
    };
    const recorded = yield* awaitEvent(
      (event) =>
        event.type === "runtime-request.updated" &&
        event.threadId === targetThreadId &&
        event.payload.id === id &&
        event.payload.status === status,
    );
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:request:${++ids}`),
          type: "runtime-request.updated",
          threadId: targetThreadId,
          runId: input.run.id,
          occurredAt: now,
          payload: request,
        },
      ],
    });
    yield* Fiber.join(recorded);
    yield* selfSettle.drain;
    return id;
  });

  return {
    orchestrator,
    projections,
    eventSink,
    effectOutbox,
    continuationRequests,
    settings,
    worker,
    provider,
    mailServices,
    selfSettle,
    getThreadRecordsCalls,
    settleCommandIds,
    createThread,
    startTurn,
    emitAssistantMessage,
    emitCommandExecution,
    finishTurn,
    publishSubagent,
    publishPendingRequest,
    awaitEvent,
    commandId,
  };
});

const inAWorld = <A, E, R>(
  body: (world: Effect.Success<ReturnType<typeof makeWorld>>) => Effect.Effect<A, E, R>,
  options?: {
    readonly autoStartSelfSettle?: boolean;
    readonly failOutboxSend?: boolean;
    readonly failFirstSettle?: boolean;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  },
) =>
  Effect.andThen(
    setTime("10:00:00"),
    Effect.gen(function* () {
      const { provider, layerThreads } = yield* makeProvider(options?.settings);
      return yield* makeWorld(provider, options).pipe(
        Effect.flatMap(body),
        Effect.scoped,
        Effect.provide(layerThreads),
      );
    }),
  );

describe("extractFinalAssistantText", () => {
  const runId = RunId.make("run:extract");
  const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
  const item = (
    ordinal: number,
    text: string,
    phase?: "commentary" | "final_answer",
  ): OrchestrationV2TurnItem => ({
    id: TurnItemId.make(`item:${ordinal}`),
    threadId,
    runId,
    nodeId: NodeId.make("node:1"),
    providerThreadId: ProviderThreadId.make("pt:1"),
    providerTurnId: ProviderTurnId.make("turn:1"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "assistant_message",
    ...(phase === undefined ? {} : { phase }),
    messageId: MessageId.make(`msg:${ordinal}`),
    text,
    streaming: false,
  });

  it("prefers final_answer over commentary and falls back cleanly", () => {
    assert.strictEqual(
      MailSelfSettle.extractFinalAssistantText({
        runId,
        turnItems: [
          item(1, "Checking release logs...", "commentary"),
          item(2, "Only migration 042 is holding the release.", "final_answer"),
        ],
        messages: [],
      }),
      "Only migration 042 is holding the release.",
    );

    assert.strictEqual(
      MailSelfSettle.extractFinalAssistantText({
        runId,
        turnItems: [item(1, "Checking...", "commentary"), item(2, "Plain assistant answer.")],
        messages: [],
      }),
      "Plain assistant answer.",
    );

    assert.strictEqual(
      MailSelfSettle.extractFinalAssistantText({
        runId,
        turnItems: [item(1, "First note", "commentary"), item(2, "Latest note", "commentary")],
        messages: [],
      }),
      "Latest note",
    );

    assert.strictEqual(
      MailSelfSettle.extractFinalAssistantText({
        runId,
        turnItems: [],
        messages: [
          {
            id: MessageId.make("m1"),
            threadId,
            runId,
            nodeId: null,
            role: "assistant",
            text: "Fallback from conversation message.",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: "agent",
            creationSource: "provider",
          },
        ],
      }),
      "Fallback from conversation message.",
    );
  });
});

describe("MailSelfSettle", () => {
  it.effect("settles a pending_settle thread automatically once the turn completes cleanly", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();
        const { run, startedTurn } = yield* world.startTurn({ text: "Check release blockers." });
        const draft = yield* MailDraft.makeEffect({
          title: "Release blockers for v2.4",
          body: "Migration 042 is holding the release.",
          kind: "update",
          questions: [],
          userAskedIn: { environmentId, threadId },
          settleThread: true,
        });
        const sent = yield* world.mailServices.outbox.send({ caller: agent, draft });
        yield* world.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: world.commandId(),
          threadId,
          mailAndSettle: {
            state: "pending_settle",
            runId: run.id,
            mailId: sent.id,
            mailboxEnvironmentId: sent.mailbox,
            mailTitle: sent.title,
            requestedAt: "2026-12-25T10:00:10.000Z",
          },
        });

        const settledEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.settled" &&
            event.threadId === threadId &&
            event.payload.settledOverride === "settled",
        );
        yield* world.finishTurn({ startedTurn, status: "completed" });
        yield* Fiber.join(settledEvent);
        yield* world.selfSettle.drain;
        const shell = yield* world.orchestrator.getThreadShell(threadId);

        assert.strictEqual(shell?.settledOverride, "settled");
        assert.isNotNull(shell?.settledAt);
        assert.strictEqual(shell?.mailAndSettle?.state, "settled");
        if (shell?.mailAndSettle?.state === "settled") {
          assert.strictEqual(shell.mailAndSettle.mailId, sent.id);
          assert.strictEqual(shell.mailAndSettle.mailTitle, "Release blockers for v2.4");
        }
      }),
    ),
  );

  it.effect("holds settlement until background subagents finish and deliver, then settles", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();
        const { run, startedTurn } = yield* world.startTurn({ text: "Run scouts and mail me." });
        const draft = yield* MailDraft.makeEffect({
          title: "Scout report",
          body: "Waiting on scouts.",
          kind: "update",
          questions: [],
          userAskedIn: { environmentId, threadId },
          settleThread: true,
        });
        const sent = yield* world.mailServices.outbox.send({ caller: agent, draft });
        yield* world.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: world.commandId(),
          threadId,
          mailAndSettle: {
            state: "pending_settle",
            runId: run.id,
            mailId: sent.id,
            mailboxEnvironmentId: sent.mailbox,
            mailTitle: sent.title,
            requestedAt: "2026-12-25T10:00:10.000Z",
          },
        });

        const now = yield* DateTime.now;
        const subagentBase: OrchestrationV2Subagent = {
          id: NodeId.make("subagent:scout-1"),
          threadId,
          runId: run.id,
          parentNodeId: startedTurn.rootNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Inspect migration lock",
          title: "Scout migration lock",
          model: "gpt-5.1-codex",
          status: "running",
          completionDelivery: { state: "pending", observedByRunId: null },
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        };
        yield* world.publishSubagent(subagentBase);
        yield* world.finishTurn({ startedTurn, status: "completed" });

        const whileRunning = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(whileRunning?.settledOverride);
        assert.strictEqual(whileRunning?.mailAndSettle?.state, "pending_settle");

        yield* world.publishSubagent({
          ...subagentBase,
          status: "completed",
          completionDelivery: { state: "pending", observedByRunId: null },
          completedAt: now,
        });
        const whileUndelivered = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(whileUndelivered?.settledOverride);

        const settledEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.settled" &&
            event.threadId === threadId &&
            event.payload.settledOverride === "settled",
        );
        yield* world.publishSubagent({
          ...subagentBase,
          status: "completed",
          completionDelivery: { state: "delivered", observedByRunId: run.id },
          completedAt: now,
        });
        yield* Fiber.join(settledEvent);
        yield* world.selfSettle.drain;
        const settled = yield* world.orchestrator.getThreadShell(threadId);
        assert.strictEqual(settled?.settledOverride, "settled");
        assert.strictEqual(settled?.mailAndSettle?.state, "settled");
      }),
    ),
  );

  it.effect("clears pending_settle without settling when the mail was withdrawn", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();
        const { run, startedTurn } = yield* world.startTurn({ text: "Draft a mail." });
        const draft = yield* MailDraft.makeEffect({
          title: "Withdrawn draft",
          body: "Never mind.",
          kind: "update",
          questions: [],
          userAskedIn: { environmentId, threadId },
          settleThread: true,
        });
        const sent = yield* world.mailServices.outbox.send({ caller: agent, draft });
        yield* world.orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: world.commandId(),
          threadId,
          mailAndSettle: {
            state: "pending_settle",
            runId: run.id,
            mailId: sent.id,
            mailboxEnvironmentId: sent.mailbox,
            mailTitle: sent.title,
            requestedAt: "2026-12-25T10:00:10.000Z",
          },
        });
        yield* world.mailServices.outbox.withdraw({ caller: agent, mailId: sent.id });

        const clearedEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === threadId &&
            event.payload.mailAndSettle === null,
        );
        yield* world.finishTurn({ startedTurn, status: "completed" });
        yield* Fiber.join(clearedEvent);
        yield* world.selfSettle.drain;
        const shell = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(shell?.settledOverride);
        assert.isNull(shell?.mailAndSettle);
      }),
    ),
  );

  it.effect(
    "injects mail_and_settle instructions, auto-mails final answer on fallback, and settles",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread(threadId, { title: "Check release blockers" });
          const { run, startedTurn } = yield* world.startTurn({
            text: "Check what is blocking v2.4.",
            mailAndSettle: true,
          });
          assert.include(startedTurn.text, "<mail_and_settle>");
          assert.include(startedTurn.text, "t3_mail_send");

          yield* world.emitAssistantMessage({
            run,
            startedTurn,
            ordinal: 2,
            phase: "commentary",
            text: "Scanning release branches...",
          });
          yield* world.emitAssistantMessage({
            run,
            startedTurn,
            ordinal: 3,
            phase: "final_answer",
            text: "Release v2.4 is blocked only by migration lock 042.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;
          const shell = yield* world.orchestrator.getThreadShell(threadId);
          assert.strictEqual(shell?.settledOverride, "settled");
          assert.strictEqual(shell?.mailAndSettle?.state, "settled");

          const mails = yield* world.mailServices.store
            .mailsOf(agent)
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mails.length, 1);
          assert.strictEqual(mails[0]!.envelope.draft.kind, "update");
          assert.strictEqual(mails[0]!.envelope.draft.title, "Check release blockers");
          assert.strictEqual(
            mails[0]!.envelope.draft.body,
            "Release v2.4 is blocked only by migration lock 042.",
          );
          assert.strictEqual(mails[0]!.envelope.draft.settleThread, true);
          assert.deepStrictEqual(mails[0]!.envelope.draft.userAskedIn, {
            environmentId,
            threadId,
            title: "Check release blockers",
          });
        }),
      ),
  );

  it.effect(
    "preserves armed across continuation wakes, injects instructions, and clears on unarmed user sends",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const initialStarted = yield* world.awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* world.createThread(threadId, {
            title: "Train check",
            initialMessage: { text: "Check deploy status.", mailAndSettle: true },
          });
          yield* world.worker.drain();
          yield* Fiber.join(initialStarted);
          assert.include(world.provider.started[0]!.text, "<mail_and_settle>");

          const initialFailed = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === threadId &&
              event.payload.mailAndSettle?.state === "failed",
          );
          yield* world.finishTurn({
            startedTurn: world.provider.started[0]!,
            status: "interrupted",
          });
          yield* Fiber.join(initialFailed);
          yield* world.selfSettle.drain;

          const armed = yield* world.startTurn({
            text: "Retry deploy check.",
            mailAndSettle: true,
          });
          const armedFailed = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === threadId &&
              event.payload.mailAndSettle?.state === "failed",
          );
          yield* world.finishTurn({ startedTurn: armed.startedTurn, status: "interrupted" });
          yield* Fiber.join(armedFailed);
          yield* world.selfSettle.drain;
          yield* world.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: world.commandId(),
            threadId,
            mailAndSettle: { state: "armed", armedAt: "2026-12-25T10:00:00.000Z" },
          });

          const continuation = yield* world.startTurn({
            text: "Background scout finished.",
            notification: true,
          });
          assert.include(continuation.startedTurn.text, "<mail_and_settle>");
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );
          const continuationFailed = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === threadId &&
              event.payload.mailAndSettle?.state === "failed",
          );
          yield* world.finishTurn({ startedTurn: continuation.startedTurn, status: "interrupted" });
          yield* Fiber.join(continuationFailed);
          yield* world.selfSettle.drain;

          yield* world.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: world.commandId(),
            threadId,
            mailAndSettle: { state: "armed", armedAt: "2026-12-25T10:00:00.000Z" },
          });
          const unarmed = yield* world.startTurn({
            text: "Actually stay in chat.",
          });
          assert.notInclude(unarmed.startedTurn.text, "<mail_and_settle>");
          assert.isNull((yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle);
        }),
      ),
  );

  it.effect("avoids duplicate mail when the agent already mailed after armedAt", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();
        const { run, startedTurn } = yield* world.startTurn({
          text: "Send update to my mailbox.",
          mailAndSettle: true,
        });
        const draft = yield* MailDraft.makeEffect({
          title: "Agent update",
          body: "Sent directly by the agent.",
          kind: "update",
          questions: [],
          userAskedIn: { environmentId, threadId },
          settleThread: true,
        });
        const existing = yield* world.mailServices.outbox.send({ caller: agent, draft });
        yield* world.emitAssistantMessage({
          run,
          startedTurn,
          ordinal: 2,
          phase: "final_answer",
          text: "I sent the update to your mailbox.",
        });
        const settledEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.settled" &&
            event.threadId === threadId &&
            event.payload.settledOverride === "settled",
        );
        yield* world.finishTurn({ startedTurn, status: "completed" });
        yield* Fiber.join(settledEvent);
        yield* world.selfSettle.drain;
        const shell = yield* world.orchestrator.getThreadShell(threadId);
        assert.strictEqual(shell?.settledOverride, "settled");
        assert.strictEqual(shell?.mailAndSettle?.state, "settled");
        if (shell?.mailAndSettle?.state === "settled") {
          assert.strictEqual(shell.mailAndSettle.mailId, existing.id);
        }

        const mails = yield* world.mailServices.store
          .mailsOf(agent)
          .pipe(world.mailServices.store.read("test"));
        assert.strictEqual(mails.length, 1);
      }),
    ),
  );

  it.effect("does not settle on turn_failed, turn_interrupted, or empty_reply", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();

        const failedTurn = yield* world.startTurn({ text: "Fail please.", mailAndSettle: true });
        const failedEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === threadId &&
            event.payload.mailAndSettle?.state === "failed",
        );
        yield* world.finishTurn({ startedTurn: failedTurn.startedTurn, status: "failed" });
        yield* Fiber.join(failedEvent);
        yield* world.selfSettle.drain;
        const afterFail = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(afterFail?.settledOverride);
        assert.strictEqual(afterFail?.mailAndSettle?.state, "failed");
        if (afterFail?.mailAndSettle?.state === "failed") {
          assert.strictEqual(afterFail.mailAndSettle.reason, "turn_failed");
        }

        const interruptedTurn = yield* world.startTurn({
          text: "Interrupt please.",
          mailAndSettle: true,
        });
        const interruptEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === threadId &&
            event.payload.mailAndSettle?.state === "failed" &&
            event.payload.mailAndSettle.reason === "turn_interrupted",
        );
        yield* world.finishTurn({
          startedTurn: interruptedTurn.startedTurn,
          status: "interrupted",
        });
        yield* Fiber.join(interruptEvent);
        yield* world.selfSettle.drain;
        const afterInterrupt = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(afterInterrupt?.settledOverride);

        const emptyTurn = yield* world.startTurn({ text: "Say nothing.", mailAndSettle: true });
        const emptyEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === threadId &&
            event.payload.mailAndSettle?.state === "failed" &&
            event.payload.mailAndSettle.reason === "empty_reply",
        );
        yield* world.finishTurn({ startedTurn: emptyTurn.startedTurn, status: "completed" });
        yield* Fiber.join(emptyEvent);
        yield* world.selfSettle.drain;
        const afterEmpty = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(afterEmpty?.settledOverride);
      }),
    ),
  );

  it.effect(
    "H1: keeps armed and pending_settle intact while waiting for approval/input, then mails and settles once answered",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();

          const armedTurn = yield* world.startTurn({
            text: "Check migration and ask approval before applying.",
            mailAndSettle: true,
          });
          const requestId = yield* world.publishPendingRequest({ run: armedTurn.run });
          const whileWaiting = yield* world.orchestrator.getThreadShell(threadId);
          assert.isNull(whileWaiting?.settledOverride);
          assert.strictEqual(whileWaiting?.mailAndSettle?.state, "armed");

          yield* world.publishPendingRequest({
            run: armedTurn.run,
            requestId,
            status: "resolved",
          });
          yield* world.emitAssistantMessage({
            run: armedTurn.run,
            startedTurn: armedTurn.startedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Applied after approval and verified green.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn: armedTurn.startedTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;

          const afterSettle = yield* world.orchestrator.getThreadShell(threadId);
          assert.strictEqual(afterSettle?.settledOverride, "settled");
          assert.strictEqual(afterSettle?.mailAndSettle?.state, "settled");
          const mails = yield* world.mailServices.store
            .mailsOf(agent)
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mails.length, 1);
          assert.strictEqual(
            mails[0]?.envelope.draft.body,
            "Applied after approval and verified green.",
          );

          const pendingTurn = yield* world.startTurn({ text: "Send and request input." });
          const draft = yield* MailDraft.makeEffect({
            title: "Approval summary",
            body: "Waiting on confirmation.",
            kind: "update",
            questions: [],
            userAskedIn: { environmentId, threadId },
            settleThread: true,
          });
          const sent = yield* world.mailServices.outbox.send({ caller: agent, draft });
          yield* world.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: world.commandId(),
            threadId,
            mailAndSettle: {
              state: "pending_settle",
              runId: pendingTurn.run.id,
              mailId: sent.id,
              mailboxEnvironmentId: sent.mailbox,
              mailTitle: sent.title,
              requestedAt: "2026-12-25T10:05:00.000Z",
            },
          });
          const pendingReqId = yield* world.publishPendingRequest({ run: pendingTurn.run });
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "pending_settle",
          );
          yield* world.publishPendingRequest({
            run: pendingTurn.run,
            requestId: pendingReqId,
            status: "resolved",
          });
          const settledAgain = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn: pendingTurn.startedTurn, status: "completed" });
          yield* Fiber.join(settledAgain);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.settledOverride,
            "settled",
          );
        }),
      ),
  );

  it.effect(
    "H2: preserves Mail & settle across usage-limit auto-resume and fails cleanly if auto-resume is cancelled",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();
          const resetAt = at("11:00:00");

          const first = yield* world.startTurn({
            text: "Audit release branches.",
            mailAndSettle: true,
          });
          yield* world.finishTurn({
            startedTurn: first.startedTurn,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Usage limit reached.",
              resetAt,
            },
          });
          const afterLimit = yield* world.orchestrator.getThreadShell(threadId);
          assert.isNull(afterLimit?.settledOverride);
          assert.strictEqual(afterLimit?.mailAndSettle?.state, "armed");

          yield* world.orchestrator.autoArmLimitRecovery({
            commandId: world.commandId(),
            threadId,
            limitRecovery: {
              runId: first.run.id,
              resetAt,
              autoResume: true,
              snooze: false,
            },
          });
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          yield* setTime("11:01:00");
          const resumedStarted = yield* world.awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          const recoveryRequestId = (yield* world.orchestrator.getThreadShell(threadId))
            ?.limitRecovery?.requestId;
          yield* world.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: world.commandId(),
            threadId,
            messageId: MessageId.make("message:limit-resume:1"),
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
            usageLimitContinuationOfRunId: first.run.id,
            ...(recoveryRequestId === undefined
              ? {}
              : { usageLimitRecoveryRequestId: recoveryRequestId }),
          });
          yield* world.worker.drain();
          yield* Fiber.join(resumedStarted);
          const resumedTurn = world.provider.started.at(-1)!;
          assert.include(resumedTurn.text, "<mail_and_settle>");
          const resumedRun = (yield* world.orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          yield* world.emitAssistantMessage({
            run: resumedRun,
            startedTurn: resumedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Release branches audited after usage-limit resume.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn: resumedTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "settled",
          );

          const secondResetAt = at("12:00:00");
          const cancelledTurn = yield* world.startTurn({
            text: "Second audit.",
            mailAndSettle: true,
          });
          yield* world.finishTurn({
            startedTurn: cancelledTurn.startedTurn,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Usage limit reached again.",
              resetAt: secondResetAt,
            },
          });
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          const failedEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === threadId &&
              event.payload.mailAndSettle?.state === "failed" &&
              event.payload.mailAndSettle.reason === "turn_failed",
          );
          yield* world.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: world.commandId(),
            threadId,
            limitRecovery: {
              runId: cancelledTurn.run.id,
              resetAt: secondResetAt,
              autoResume: false,
              snooze: false,
            },
          });
          yield* Fiber.join(failedEvent);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "failed",
          );
        }),
        { settings: { autoResumeLimitedThreads: true } },
      ),
  );

  it.effect(
    "H2: preserves Mail & settle across load pause and fails cleanly if load-pause continuation is abandoned",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();
          const first = yield* world.startTurn({
            text: "Run full audit.",
            mailAndSettle: true,
          });
          yield* world.orchestrator.dispatch({
            type: "thread.load-pause.set",
            commandId: world.commandId(),
            threadId,
            runId: first.run.id,
            episodeId: "episode-1",
            reason: { rule: "load", value: 12, threshold: 8, shareOfLoad: 0.5 },
            containersPaused: [],
          });
          yield* world.finishTurn({ startedTurn: first.startedTurn, status: "interrupted" });
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          yield* world.orchestrator.dispatch({
            type: "thread.load-pause.clear",
            commandId: world.commandId(),
            threadId,
            episodeId: "episode-1",
          });
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          const resumedStarted = yield* world.awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* world.worker.drain();
          yield* Fiber.join(resumedStarted);
          const resumedTurn = world.provider.started.at(-1)!;
          assert.include(resumedTurn.text, "<mail_and_settle>");
          const resumedRun = (yield* world.orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          yield* world.emitAssistantMessage({
            run: resumedRun,
            startedTurn: resumedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Audit finished after load pause.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn: resumedTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "settled",
          );

          const abandoned = yield* world.startTurn({
            text: "Another load-paused turn.",
            mailAndSettle: true,
          });
          yield* world.orchestrator.dispatch({
            type: "thread.load-pause.set",
            commandId: world.commandId(),
            threadId,
            runId: abandoned.run.id,
            episodeId: "episode-2",
            reason: { rule: "load", value: 12, threshold: 8, shareOfLoad: 0.5 },
            containersPaused: [],
          });
          yield* world.finishTurn({ startedTurn: abandoned.startedTurn, status: "interrupted" });
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          const clearCommandId = world.commandId();
          yield* world.orchestrator.dispatch({
            type: "thread.load-pause.clear",
            commandId: clearCommandId,
            threadId,
            episodeId: "episode-2",
          });
          yield* world.selfSettle.drain;
          const failedAfterCancel = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === threadId &&
              event.payload.mailAndSettle?.state === "failed" &&
              event.payload.mailAndSettle.reason === "turn_interrupted",
          );
          const cancelledLoadPause = yield* world.effectOutbox.cancelUnsettled({
            threadId,
            effectTypes: ["load-pause.cleanup"],
            reason: "Continuation abandoned",
          });
          yield* world.effectOutbox.signalCancellations(cancelledLoadPause);
          yield* Fiber.join(failedAfterCancel);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "failed",
          );
        }),
      ),
  );

  it.effect(
    "H2: preserves Mail & settle across restart continuation (mid-turn and killed background work) and fails if declined",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();

          const midTurn = yield* world.startTurn({
            text: "Investigate flaky checkout.",
            mailAndSettle: true,
          });
          yield* world.effectOutbox.enqueue([
            {
              id: `effect:restart-continuation:${midTurn.run.id}`,
              commandId: world.commandId(),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: midTurn.run.id,
              },
            },
          ]);
          yield* world.finishTurn({
            startedTurn: midTurn.startedTurn,
            status: "interrupted",
            drainWorker: false,
          });
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          const declinedEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.metadata-updated" &&
              event.threadId === threadId &&
              event.payload.mailAndSettle?.state === "failed" &&
              event.payload.mailAndSettle.reason === "turn_interrupted",
          );
          const cancelledMidTurn = yield* world.effectOutbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-runtime.continue"],
            reason: "Continuation declined",
          });
          yield* world.effectOutbox.signalCancellations(cancelledMidTurn);
          yield* Fiber.join(declinedEvent);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "failed",
          );

          const bgThread = ThreadId.make("thread-restart-bg");
          yield* world.createThread(bgThread);
          const bgTurn = yield* world.startTurn({
            threadId: bgThread,
            text: "Start background build and mail result.",
            mailAndSettle: true,
          });
          const bgCmdId = yield* world.emitCommandExecution({
            threadId: bgThread,
            run: bgTurn.run,
            startedTurn: bgTurn.startedTurn,
            ordinal: 2,
            status: "running",
            command: "pnpm build",
          });
          yield* world.emitAssistantMessage({
            threadId: bgThread,
            run: bgTurn.run,
            startedTurn: bgTurn.startedTurn,
            ordinal: 3,
            phase: "final_answer",
            text: "Waiting for background build to finish.",
          });
          yield* world.finishTurn({
            threadId: bgThread,
            startedTurn: bgTurn.startedTurn,
            status: "completed",
          });
          yield* world.effectOutbox.enqueue([
            {
              id: `effect:restart-continuation:${bgTurn.run.id}`,
              commandId: world.commandId(),
              threadId: bgThread,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: bgTurn.run.id,
              },
            },
          ]);
          const cancelledAt = yield* DateTime.now;
          yield* world.eventSink.write({
            events: [
              {
                id: EventId.make(`event:bg-cancelled:${bgTurn.run.id}`),
                type: "run.background-work-cancelled",
                threadId: bgThread,
                runId: bgTurn.run.id,
                providerInstanceId: instanceId,
                occurredAt: cancelledAt,
                payload: {
                  runId: bgTurn.run.id,
                  restartCancelledBackgroundWork: [
                    {
                      kind: "shell",
                      label: "pnpm build",
                      awaited: true,
                    },
                  ],
                },
              },
            ],
          });
          yield* world.emitCommandExecution({
            threadId: bgThread,
            run: bgTurn.run,
            startedTurn: bgTurn.startedTurn,
            id: bgCmdId,
            ordinal: 2,
            status: "completed",
            command: "pnpm build",
          });
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(bgThread))?.mailAndSettle?.state,
            "armed",
          );
          const mailsBeforeResume = yield* world.mailServices.store
            .mailsOf({ origin: "internal", threadId: bgThread })
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mailsBeforeResume.length, 0);

          const bgResumedStarted = yield* world.awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === bgThread &&
              event.payload.status === "running",
          );
          yield* world.worker.drain();
          yield* Fiber.join(bgResumedStarted);
          const bgResumedTurn = world.provider.started.at(-1)!;
          assert.include(bgResumedTurn.text, "<mail_and_settle>");
          const bgResumedRun = (yield* world.orchestrator.getThreadProjection(bgThread)).runs.at(
            -1,
          )!;
          yield* world.emitAssistantMessage({
            threadId: bgThread,
            run: bgResumedRun,
            startedTurn: bgResumedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Re-ran build after restart; all checks pass.",
          });
          const bgSettled = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === bgThread &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({
            threadId: bgThread,
            startedTurn: bgResumedTurn,
            status: "completed",
          });
          yield* Fiber.join(bgSettled);
          yield* world.selfSettle.drain;
          const mailsAfterResume = yield* world.mailServices.store
            .mailsOf({ origin: "internal", threadId: bgThread })
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mailsAfterResume.length, 1);
          assert.strictEqual(
            mailsAfterResume[0]?.envelope.draft.body,
            "Re-ran build after restart; all checks pass.",
          );
        }),
      ),
  );

  it.effect(
    "M1: holds settlement across pending provider continuations and the native background-wake gap",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();
          const first = yield* world.startTurn({
            text: "Run background tests and mail me the summary.",
            mailAndSettle: true,
          });
          const cmdItemId = yield* world.emitCommandExecution({
            run: first.run,
            startedTurn: first.startedTurn,
            ordinal: 2,
            status: "running",
            command: "pnpm test",
          });
          yield* world.emitAssistantMessage({
            run: first.run,
            startedTurn: first.startedTurn,
            ordinal: 3,
            phase: "final_answer",
            text: "Waiting on background tests.",
          });
          yield* world.finishTurn({ startedTurn: first.startedTurn, status: "completed" });
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );

          const allowDispatch = yield* Deferred.make<void>();
          const dispatchReached = yield* Deferred.make<void>();
          const wakeStarted = yield* world.awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running",
          );
          yield* world.continuationRequests.offer({
            threadId,
            providerThreadId: first.startedTurn.providerThreadId,
            driver,
            detail: "Background command finished",
            delivery: "message_text",
            dispatchIfCurrent: (effect) =>
              Deferred.succeed(dispatchReached, undefined).pipe(
                Effect.andThen(Deferred.await(allowDispatch)),
                Effect.andThen(Effect.asSome(effect)),
              ),
          });
          yield* Deferred.await(dispatchReached);
          yield* world.emitCommandExecution({
            run: first.run,
            startedTurn: first.startedTurn,
            id: cmdItemId,
            ordinal: 2,
            status: "completed",
            command: "pnpm test",
          });
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );
          assert.strictEqual(
            (yield* world.mailServices.store
              .mailsOf(agent)
              .pipe(world.mailServices.store.read("test"))).length,
            0,
          );

          yield* Deferred.succeed(allowDispatch, undefined);
          yield* world.worker.drain();
          yield* Fiber.join(wakeStarted);
          const wakeTurn = {
            run: (yield* world.orchestrator.getThreadProjection(threadId)).runs.at(-1)!,
            startedTurn: world.provider.started.at(-1)!,
          };
          yield* world.emitAssistantMessage({
            run: wakeTurn.run,
            startedTurn: wakeTurn.startedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "All 42 background tests passed.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn: wakeTurn.startedTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;
          const mails = yield* world.mailServices.store
            .mailsOf(agent)
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mails.length, 1);
          assert.strictEqual(mails[0]?.envelope.draft.body, "All 42 background tests passed.");

          const gapThread = ThreadId.make("thread-m1-gap");
          yield* world.createThread(gapThread);
          const gapTurn = yield* world.startTurn({
            threadId: gapThread,
            text: "Run background check.",
            mailAndSettle: true,
          });
          const gapCmdId = yield* world.emitCommandExecution({
            threadId: gapThread,
            run: gapTurn.run,
            startedTurn: gapTurn.startedTurn,
            ordinal: 2,
            status: "running",
            command: "pnpm lint",
          });
          yield* world.emitAssistantMessage({
            threadId: gapThread,
            run: gapTurn.run,
            startedTurn: gapTurn.startedTurn,
            ordinal: 3,
            phase: "final_answer",
            text: "Waiting for lint to finish.",
          });
          yield* world.finishTurn({
            threadId: gapThread,
            startedTurn: gapTurn.startedTurn,
            status: "completed",
          });
          yield* world.emitCommandExecution({
            threadId: gapThread,
            run: gapTurn.run,
            startedTurn: gapTurn.startedTurn,
            id: gapCmdId,
            ordinal: 2,
            status: "completed",
            command: "pnpm lint",
          });
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(gapThread))?.mailAndSettle?.state,
            "armed",
          );
          assert.strictEqual(
            (yield* world.mailServices.store
              .mailsOf({ origin: "internal", threadId: gapThread })
              .pipe(world.mailServices.store.read("test"))).length,
            0,
          );

          const gapSettled = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === gapThread &&
              event.payload.settledOverride === "settled",
          );
          yield* TestClock.adjust("300 millis");
          yield* Fiber.join(gapSettled);
          yield* world.selfSettle.drain;
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(gapThread))?.settledOverride,
            "settled",
          );
        }),
      ),
  );

  it.effect(
    "M2: ignores settleThread: false progress mails and still auto-mails the final answer",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();
          const { run, startedTurn } = yield* world.startTurn({
            text: "Check deploy status and mail me when done.",
            mailAndSettle: true,
          });
          const progressDraft = yield* MailDraft.makeEffect({
            title: "Progress check",
            body: "Still checking staging pods.",
            kind: "update",
            questions: [],
            userAskedIn: { environmentId, threadId },
          });
          const progressMail = yield* world.mailServices.outbox.send({
            caller: agent,
            draft: progressDraft,
          });
          yield* world.emitAssistantMessage({
            run,
            startedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Final answer: all staging pods are healthy.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;

          const mails = yield* world.mailServices.store
            .mailsOf(agent)
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mails.length, 2);
          const finalMail = mails.find((mail) => mail.id !== progressMail.id);
          assert.isDefined(finalMail);
          assert.strictEqual(
            finalMail?.envelope.draft.body,
            "Final answer: all staging pods are healthy.",
          );
          const shell = yield* world.orchestrator.getThreadShell(threadId);
          assert.strictEqual(shell?.mailAndSettle?.state, "settled");
          if (shell?.mailAndSettle?.state === "settled") {
            assert.strictEqual(shell.mailAndSettle.mailId, finalMail?.id);
          }
        }),
      ),
  );

  it.effect("M3: skips full thread-record reads for threads that never used Mail & settle", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const untouchedThread = ThreadId.make("thread-untouched");
        yield* world.createThread(untouchedThread);
        const turn = yield* world.startTurn({
          threadId: untouchedThread,
          text: "Regular chat question.",
        });
        const reqId = yield* world.publishPendingRequest({
          threadId: untouchedThread,
          run: turn.run,
        });
        yield* world.publishPendingRequest({
          threadId: untouchedThread,
          run: turn.run,
          requestId: reqId,
          status: "resolved",
        });
        yield* world.finishTurn({
          threadId: untouchedThread,
          startedTurn: turn.startedTurn,
          status: "completed",
        });
        yield* world.selfSettle.drain;

        const readsForUntouched = world.getThreadRecordsCalls.filter(
          (id) => id === untouchedThread,
        );
        assert.strictEqual(readsForUntouched.length, 0);
      }),
    ),
  );

  it.effect(
    "L2: retries thread.settle with a fresh commandId after a transient dispatch rejection",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();
          const { run, startedTurn } = yield* world.startTurn({
            text: "Send update.",
            mailAndSettle: true,
          });
          yield* world.emitAssistantMessage({
            run,
            startedTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Release is clear.",
          });
          yield* world.finishTurn({ startedTurn, status: "completed" });
          yield* world.selfSettle.evaluateThread(threadId);
          yield* world.selfSettle.drain;
          assert.isAtLeast(world.settleCommandIds.length, 2);
          assert.notStrictEqual(world.settleCommandIds[0], world.settleCommandIds[1]);
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.settledOverride,
            "settled",
          );
        }),
        { failFirstSettle: true },
      ),
  );

  it.effect(
    "L3: preserves an active Mail & settle arm when a queued follow-up message promotes",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          yield* world.createThread();
          const first = yield* world.startTurn({
            text: "Check release blockers.",
            mailAndSettle: true,
          });
          yield* world.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: world.commandId(),
            threadId,
            messageId: MessageId.make("message:queued-followup:1"),
            text: "Also include staging webhook checks.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const secondStarted = yield* world.awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === threadId &&
              event.payload.status === "running" &&
              event.payload.id !== first.startedTurn.providerTurnId,
          );
          yield* world.finishTurn({ startedTurn: first.startedTurn, status: "completed" });
          yield* world.orchestrator.resumeQueuedRuns;
          yield* world.worker.drain();
          yield* Fiber.join(secondStarted);
          const secondTurn = world.provider.started.at(-1)!;
          assert.include(secondTurn.text, "<mail_and_settle>");
          assert.strictEqual(
            (yield* world.orchestrator.getThreadShell(threadId))?.mailAndSettle?.state,
            "armed",
          );
          const secondRun = (yield* world.orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          yield* world.emitAssistantMessage({
            run: secondRun,
            startedTurn: secondTurn,
            ordinal: 2,
            phase: "final_answer",
            text: "Release blockers and staging webhooks are green.",
          });
          const settledEvent = yield* world.awaitEvent(
            (event) =>
              event.type === "thread.settled" &&
              event.threadId === threadId &&
              event.payload.settledOverride === "settled",
          );
          yield* world.finishTurn({ startedTurn: secondTurn, status: "completed" });
          yield* Fiber.join(settledEvent);
          yield* world.selfSettle.drain;
          const mails = yield* world.mailServices.store
            .mailsOf(agent)
            .pipe(world.mailServices.store.read("test"));
          assert.strictEqual(mails.length, 1);
          assert.strictEqual(
            mails[0]?.envelope.draft.body,
            "Release blockers and staging webhooks are green.",
          );
        }),
      ),
  );

  it.effect("does not settle when fallback delivery fails", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();
        const { run, startedTurn } = yield* world.startTurn({
          text: "Deliver this.",
          mailAndSettle: true,
        });
        yield* world.emitAssistantMessage({
          run,
          startedTurn,
          ordinal: 2,
          phase: "final_answer",
          text: "Summary ready to send.",
        });
        const failedEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === threadId &&
            event.payload.mailAndSettle?.state === "failed",
        );
        yield* world.finishTurn({ startedTurn, status: "completed" });
        yield* Fiber.join(failedEvent);
        yield* world.selfSettle.drain;
        const shell = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(shell?.settledOverride);
        assert.strictEqual(shell?.mailAndSettle?.state, "failed");
        if (shell?.mailAndSettle?.state === "failed") {
          assert.strictEqual(shell.mailAndSettle.reason, "delivery_failed");
        }
      }),
      { failOutboxSend: true },
    ),
  );

  it.effect("recovers completed armed threads on startup sweep without duplicating mail", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.createThread();
        const { run, startedTurn } = yield* world.startTurn({
          text: "Finish while self-settle is offline.",
          mailAndSettle: true,
        });
        yield* world.emitAssistantMessage({
          run,
          startedTurn,
          ordinal: 2,
          phase: "final_answer",
          text: "Recovered after server restart.",
        });
        yield* world.finishTurn({ startedTurn, status: "completed" });

        const beforeStart = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(beforeStart?.settledOverride);
        assert.strictEqual(beforeStart?.mailAndSettle?.state, "armed");

        const pendingIds = yield* world.projections.getMailAndSettleThreadIds();
        assert.deepStrictEqual(pendingIds, [threadId]);

        const settledEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.settled" &&
            event.threadId === threadId &&
            event.payload.settledOverride === "settled",
        );
        yield* world.selfSettle.start();
        yield* Fiber.join(settledEvent);
        yield* world.selfSettle.drain;
        const afterStart = yield* world.orchestrator.getThreadShell(threadId);
        assert.strictEqual(afterStart?.settledOverride, "settled");
        assert.strictEqual(afterStart?.mailAndSettle?.state, "settled");

        yield* world.selfSettle.evaluateThread(threadId);
        const mails = yield* world.mailServices.store
          .mailsOf(agent)
          .pipe(world.mailServices.store.read("test"));
        assert.strictEqual(mails.length, 1);
      }),
      { autoStartSelfSettle: false },
    ),
  );
});
