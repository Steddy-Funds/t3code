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
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeProviderSession, makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { agent, senderMachine } from "./LinkedMachines.testkit.ts";
import { setTime } from "./Mailbox.testkit.ts";
import * as MailOutbox from "./MailOutbox.ts";
import * as MailSelfSettle from "./MailSelfSettle.ts";
import * as OutboxStore from "./OutboxStore.ts";

const layerDatabase = SqlitePersistence.layerMemory;
const { threadId } = agent;
const environmentId = EnvironmentId.make("environment-laptop");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");

const makeProvider = Effect.gen(function* () {
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: Array<{
    readonly text: string;
    readonly attemptId: string;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly rootNodeId: NodeId;
    readonly runOrdinal: number;
  }> = [];
  const provider = {
    events,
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
        ensureThread: ({ threadId: id }) =>
          Effect.succeed(
            makeProviderThread(id, ProviderThreadId.make(`provider-thread:${id}`), now, {
              driver,
              providerInstanceId: instanceId,
              providerSessionId,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
            }),
          ),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: ({
          message,
          attemptId,
          providerThread,
          rootNodeId,
          providerTurnOrdinal,
          runOrdinal,
        }) => {
          const providerTurnId = ProviderTurnId.make(`provider-turn:${attemptId}`);
          started.push({
            text: message.text,
            attemptId,
            providerThreadId: providerThread.id,
            providerTurnId,
            rootNodeId,
            runOrdinal,
          });
          return Queue.offer(events, {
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
  const layerThreads = Layer.merge(
    layerDatabase,
    ProviderReplayHarness.layerWithRegistry(
      { name: "mail-self-settle" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(Layer.provide(NodeCrypto.layer));
  return { provider, layerThreads };
});

type Provider = Effect.Success<typeof makeProvider>["provider"];

const makeWorld = Effect.fn("makeWorld")(function* (
  provider: Provider,
  options?: {
    readonly autoStartSelfSettle?: boolean;
    readonly failOutboxSend?: boolean;
  },
) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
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

  const selfSettleLayer = MailSelfSettle.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(MailOutbox.MailOutbox, outboxService),
        Layer.succeed(OutboxStore.OutboxStore, mailServices.store),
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
    yield* Queue.offer(provider.events, {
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
  }) {
    const targetThreadId = input.threadId ?? threadId;
    const ended = yield* awaitEvent(
      (event) =>
        event.type === "run.updated" &&
        event.threadId === targetThreadId &&
        event.payload.status === input.status,
    );
    if (input.status === "failed") {
      yield* Queue.offer(provider.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: input.startedTurn.providerThreadId,
        providerTurnId: input.startedTurn.providerTurnId,
        runOrdinal: input.startedTurn.runOrdinal,
        failureItemOrdinal: 99,
        status: "failed",
        failure: {
          class: "provider_error",
          message: "Provider crashed",
          code: null,
          retryable: false,
        },
        threadDisposition: "reusable",
      });
    } else {
      yield* Queue.offer(provider.events, {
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
    yield* worker.drain();
    yield* selfSettle.drain;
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
    readonly run: { readonly id: RunId; readonly rootNodeId: NodeId | null };
  }) {
    const now = yield* DateTime.now;
    const { providerSessions } = yield* orchestrator.getThreadProjection(threadId);
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make(`request:${++ids}`),
      nodeId: NodeId.make(input.run.rootNodeId!),
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      responseCapability: { type: "live", providerSessionId: providerSessions[0]!.id },
      status: "pending",
      createdAt: now,
      resolvedAt: null,
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:request:${++ids}`),
          type: "runtime-request.updated",
          threadId,
          runId: input.run.id,
          occurredAt: now,
          payload: request,
        },
      ],
    });
    yield* selfSettle.drain;
  });

  return {
    orchestrator,
    projections,
    worker,
    provider,
    mailServices,
    selfSettle,
    createThread,
    startTurn,
    emitAssistantMessage,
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
  },
) =>
  Effect.andThen(
    setTime("10:00:00"),
    Effect.gen(function* () {
      const { provider, layerThreads } = yield* makeProvider;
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

  it.effect("does not settle on turn_failed, turn_interrupted, needs_input, or empty_reply", () =>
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

        const waitingTurn = yield* world.startTurn({
          text: "Ask me something.",
          mailAndSettle: true,
        });
        const inputEvent = yield* world.awaitEvent(
          (event) =>
            event.type === "thread.metadata-updated" &&
            event.threadId === threadId &&
            event.payload.mailAndSettle?.state === "failed" &&
            event.payload.mailAndSettle.reason === "needs_input",
        );
        yield* world.publishPendingRequest({ run: waitingTurn.run });
        yield* Fiber.join(inputEvent);
        yield* world.selfSettle.drain;
        const afterInput = yield* world.orchestrator.getThreadShell(threadId);
        assert.isNull(afterInput?.settledOverride);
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
