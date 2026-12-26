import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MailFileName,
  type MailReply,
  MessageId,
  NodeId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadHandoff,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeProviderSession, makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  createPendingAttachmentId,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { agent, senderMachine } from "./LinkedMachines.testkit.ts";
import { colour, says, setTime, snapshotWhere, untilMailIs, words } from "./Mailbox.testkit.ts";
import type { MailCaller } from "./MailOutbox.ts";

const layerDatabase = SqlitePersistence.layerMemory;
const { threadId } = agent;
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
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
        startTurn: ({ message, attemptId, providerThread, rootNodeId, providerTurnOrdinal }) => {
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
        },
        steerTurn: ({ message }) => Effect.sync(() => void steered.push(message.text)),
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
      { name: "mail-to-thread" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(Layer.provide(NodeCrypto.layer));
  return { provider, layerThreads };
});

const inADraft = {
  title: "Pick a colour",
  body: "It is for the door.",
  kind: "today",
  questions: [colour],
} as const;
const blue = (text = "") => words(text, { answers: { colour: { picked: ["Blue"] } } });
const elsewhere = {
  handoffId: "handoff-1",
  environmentId: EnvironmentId.make("environment-attic"),
  label: "Attic",
} as const;
const there = ThreadId.make("thread-there");

type PeerCall = Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0];
type MessageCommand = Extract<
  Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0],
  { readonly type: "message.dispatch" }
>;

type Provider = Effect.Success<typeof makeProvider>["provider"];

const makeWorld = Effect.fn("makeWorld")(function* (provider: Provider) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const looks = yield* Queue.unbounded<void>();
  const calls: Array<PeerCall> = [];
  const sent: Array<string> = [];
  const childParents = new Map<ThreadId, { readonly parent: ThreadId; readonly root: ThreadId }>();
  const next: {
    is: (command: MessageCommand) => MessageCommand;
    movedIs: "open" | "archived" | "gone";
  } = { is: (command) => command, movedIs: "open" };
  const receipts = Context.get(
    yield* Layer.build(CommandReceiptStore.layer),
    CommandReceiptStore.CommandReceiptStoreV2,
  );
  const laptop = yield* senderMachine({
    threads: {
      getThreadShell: (id) =>
        Effect.tap(
          Effect.map(orchestrator.getThreadShell(id), (shell) => {
            const relation = childParents.get(id);
            if (shell === null || relation === undefined) return shell;
            return {
              ...shell,
              lineage: {
                rootThreadId: relation.root,
                parentThreadId: relation.parent,
                relationshipToParent: "subagent" as const,
              },
            };
          }),
          () => Queue.offer(looks, undefined),
        ),
      dispatch: (command) => {
        if (command.type !== "message.dispatch") return orchestrator.dispatch(command);
        sent.push(command.commandId);
        const { is } = next;
        next.is = (same) => same;
        return orchestrator.dispatch(is(command));
      },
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
          const code = next.movedIs === "gone" ? "thread_not_found" : "thread_not_sendable";
          return Effect.fail(new OrchestratorMcpFailure({ code, message: "No." }));
        }),
    } as unknown as PeerMcpClient.PeerMcpClient["Service"],
    receipts,
  });

  let ids = 0;
  const commandId = () => CommandId.make(`command:test:${++ids}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: commandId(),
    threadId,
    projectId: ProjectId.make("project-1"),
    title: "Paint the door",
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  const command = (type: "thread.archive" | "thread.settle" | "thread.delete") =>
    orchestrator.dispatch({ type, commandId: commandId(), threadId });
  const move = (
    expected: OrchestrationV2ThreadHandoff["state"] | null,
    handoff: OrchestrationV2ThreadHandoff | null,
  ) =>
    orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: commandId(),
      threadId,
      expected,
      handoff,
    });
  const moveAway = Effect.gen(function* () {
    yield* move(null, { ...elsewhere, state: "pending" });
    yield* move("pending", { ...elsewhere, state: "departing" });
    yield* move("departing", { ...elsewhere, state: "departed", threadId: there });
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
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: commandId(),
      threadId,
      messageId: MessageId.make(`message:test:${++ids}`),
      text: "Paint it",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
  });

  const openRequest = Effect.fnUntraced(function* (kind: OrchestrationV2RuntimeRequest["kind"]) {
    yield* startTurn();
    const { runs, providerSessions } = yield* orchestrator.getThreadProjection(threadId);
    const run = runs.at(-1)!;
    const now = yield* DateTime.now;
    const payload: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request-1"),
      nodeId: NodeId.make(run.rootNodeId!),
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
              type: "runtime-request.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: request,
            },
          ],
        }),
      );
    yield* publish(payload);
    return publish({ ...payload, status: "resolved", resolvedAt: now });
  });

  const inThreadOf = Effect.fnUntraced(function* (targetThreadId: ThreadId) {
    const { messages, runs, turnItems } = yield* orchestrator.getThreadProjection(targetThreadId);
    return messages.flatMap((message) => {
      if (!message.id.startsWith("mail-reply:")) return [];
      const run = runs.find((each) => each.userMessageId === message.id);
      const item = turnItems.find(
        (each) => each.type === "user_message" && each.messageId === message.id,
      );
      return [
        {
          by: message.createdBy,
          source: message.creationSource,
          text: message.text,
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

  const inThread = inThreadOf(threadId);

  const createChildThread = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    title: string,
    parentThreadId: ThreadId = threadId,
    rootThreadId: ThreadId = threadId,
  ) {
    childParents.set(childThreadId, { parent: parentThreadId, root: rootThreadId });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: commandId(),
      threadId: childThreadId,
      projectId: ProjectId.make("project-1"),
      title,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "agent",
      creationSource: "web",
    });
  });

  const start = Effect.gen(function* () {
    const services = yield* laptop.start;
    const { outbox, mailbox, store, until } = services;
    const send = Effect.fnUntraced(function* (caller: MailCaller = agent) {
      const { id } = yield* outbox.send({ caller, draft: inADraft });
      yield* until(outbox.read({ caller, mailId: id }), ({ status }) => status.state === "open");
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
    return { ...services, send, reply, arrived, isHeld };
  });

  return {
    laptop,
    orchestrator,
    start,
    command,
    createChildThread,
    move,
    moveAway,
    startTurn,
    openRequest,
    inThread,
    inThreadOf,
    next,
    calls,
    sent,
    provider,
    worker,
  };
});

const inAWorld = <A, E, R>(
  body: (world: Effect.Success<ReturnType<typeof makeWorld>>) => Effect.Effect<A, E, R>,
) => {
  const running = Effect.gen(function* () {
    const { provider, layerThreads } = yield* makeProvider;
    return yield* makeWorld(provider).pipe(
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

  it.effect("steers a running turn", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        yield* world.startTurn();
        yield* sayingBlue(world);
        yield* world.worker.drain();
        assert.strictEqual((yield* world.inThread)[0]?.went, "steer");
        const [steered, ...more] = world.provider.steered;
        assert.deepStrictEqual(more, []);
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

  it.effect("stays in the outbox of a client outside T3 Code, which reads it itself", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, outbox } = yield* world.start;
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
      }),
    ),
  );

  it.effect("follows a thread to another machine, once it has left", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const { send, reply, arrived, isHeld } = yield* world.start;
        const id = yield* send();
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
});

describe("scoped and escalated child-thread mail replies", () => {
  it.effect("delivers a thread-mailbox answer once to the original child sender thread", () =>
    inAWorld(
      Effect.fnUntraced(function* (world) {
        const childThreadId = ThreadId.make("thread-child-scoped");
        yield* world.createChildThread(childThreadId, "Parser subagent");
        const { outbox, mailbox, reply, arrived, until } = yield* world.start;
        const childCaller: MailCaller = { origin: "internal", threadId: childThreadId };

        const { id } = yield* outbox.send({
          caller: childCaller,
          draft: { ...inADraft, scope: "thread" },
        });
        yield* until(
          outbox.read({ caller: childCaller, mailId: id }),
          ({ status }) => status.state === "open",
        );
        yield* snapshotWhere(mailbox, ({ threadMails }) =>
          (threadMails ?? []).some((mail) => mail.id === id && mail.status.state === "open"),
        );

        yield* reply(id, "child-answer", blue("Keep the parser flag."));
        const [arrival] = yield* arrived(id);
        assert.strictEqual(arrival?.reached, "thread");

        const childMessages = yield* world.inThreadOf(childThreadId);
        const rootMessages = yield* world.inThreadOf(threadId);
        assert.strictEqual(childMessages.length, 1);
        assert.include(childMessages[0]!.text, "Keep the parser flag.");
        assert.deepStrictEqual(rootMessages, []);
      }),
    ),
  );

  it.effect(
    "delivers an escalated mail answer once to the original child thread, never duplicated",
    () =>
      inAWorld(
        Effect.fnUntraced(function* (world) {
          const childThreadId = ThreadId.make("thread-child-escalated");
          yield* world.createChildThread(childThreadId, "Migration worker");
          const { outbox, mailbox, reply, arrived, until } = yield* world.start;
          const childCaller: MailCaller = { origin: "internal", threadId: childThreadId };

          const { id } = yield* outbox.send({
            caller: childCaller,
            draft: { ...inADraft, scope: "thread" },
          });
          yield* until(
            outbox.read({ caller: childCaller, mailId: id }),
            ({ status }) => status.state === "open",
          );

          const escalated = yield* outbox.escalate({
            caller: agent,
            mailId: id,
            reason: "Blocks cutover",
          });
          assert.strictEqual(escalated.escalated, true);
          assert.strictEqual(escalated.mail.id, id);
          yield* untilMailIs(mailbox, "open", id);

          yield* reply(id, "escalated-answer", blue("Proceed with cutover."));
          const [arrival] = yield* arrived(id);
          assert.strictEqual(arrival?.reached, "thread");

          const childMessages = yield* world.inThreadOf(childThreadId);
          const rootMessages = yield* world.inThreadOf(threadId);
          assert.strictEqual(childMessages.length, 1);
          assert.include(childMessages[0]!.text, "Proceed with cutover.");
          assert.deepStrictEqual(rootMessages, []);
        }),
      ),
  );
});
