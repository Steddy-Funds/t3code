// oxlint-disable effecttsgo/node-builtin-import -- The commands are real shells in a real folder.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type ComputeElsewhereCommand,
  type ComputeFailure,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandOutputHub from "../orchestration-v2/CommandOutputHub.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { encodeThreadHistoryCursor } from "../orchestration-v2/threadHistoryPaging.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import { layerStub } from "./ComputeService.testkit.ts";
import { failure } from "./Core.ts";
import * as ElsewhereCommands from "./ElsewhereCommands.ts";
import { makeWorkers } from "./Workers.testkit.ts";

type RecordCommand = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "elsewhere_command.record" }
>;

const threadId = ThreadId.make("person");

const makeThreadsLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectionStore.layer.pipe(Layer.provide([NodeCrypto.layer, layerDatabase])),
        ProviderReplayHarness.layerWithRegistry(
          { name: "elsewhere-commands" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
        ServerSettings.layerTest(),
      ),
    ),
  );
};

const createThread = {
  type: "thread.create",
  commandId: CommandId.make("create"),
  threadId,
  projectId: ProjectId.make("project"),
  title: "Person",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
} satisfies OrchestrationV2ServerCommand;

/** Real workers and one real thread. Each `start` is the server after a restart. */
const makeServer = Effect.gen(function* () {
  const workers = yield* makeWorkers;
  const orchestration = yield* Layer.build(makeThreadsLayer());
  const threads = Context.get(orchestration, ThreadManagement.ThreadManagementService);
  yield* threads.dispatch(createThread);
  const { reconcile } = Context.get(
    orchestration,
    ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
  );
  const records = yield* Queue.unbounded<RecordCommand>();
  const cleared = yield* Queue.unbounded<void>();
  /** Why T3 takes a command as ended, and whether its worker is gone with all that it sent. */
  const cut: { why: ComputeFailure | null; gone: boolean } = { why: null, gone: false };
  const layer = ElsewhereCommands.layer.pipe(
    Layer.provide([
      layerStub({
        ...workers.service,
        job: (actor, input) =>
          workers.service.job(actor, input).pipe(
            Effect.map((job) =>
              cut.why && (cut.gone || job.exit)
                ? {
                    ...job,
                    state: "failed",
                    exit: { kind: "terminated", confirmedAtMs: 1, exitCode: null, signal: null },
                  }
                : job,
            ),
          ),
        jobEvents: (actor, input) =>
          Stream.suspend(() => (cut.gone ? Stream.empty : workers.service.jobEvents(actor, input))),
        elsewhereCutOff: () => Effect.sync(() => cut.why!),
        clearElsewhere: (input) =>
          workers.service
            .clearElsewhere(input)
            .pipe(Effect.ensuring(Queue.offer(cleared, undefined))),
      }),
      Layer.succeed(ThreadManagement.ThreadManagementService, {
        ...threads,
        dispatch: (command) =>
          threads
            .dispatch(command)
            .pipe(
              Effect.tap(() =>
                command.type === "elsewhere_command.record"
                  ? Queue.offer(records, command)
                  : Effect.void,
              ),
            ),
      }),
    ]),
    Layer.provide(Layer.succeedContext(orchestration)),
  );
  const start = Effect.gen(function* () {
    yield* reconcile("startup");
    const scope = yield* Scope.fork(yield* Effect.scope);
    const commands = Context.get(
      yield* Layer.buildWithScope(Layer.fresh(layer), scope),
      ElsewhereCommands.ElsewhereCommands,
    );
    const quit = Scope.close(scope, Exit.void).pipe(Effect.andThen(reconcile("shutdown")));
    return { commands, quit };
  });
  /** The first record of the row that `wanted` accepts. */
  const next = (
    { itemId }: Pick<ComputeElsewhereCommand, "itemId">,
    wanted: (record: RecordCommand) => boolean,
  ) =>
    Queue.take(records).pipe(
      Effect.repeat({
        until: (record) => record.turnItemId === itemId && wanted(record),
      }),
    );
  const request = (clientRequestId: string, command: string) => ({
    threadId,
    clientRequestId,
    place: { kind: "sandbox" as const, target: workers.second },
    command,
  });
  /** Until T3 has received this output of the row. */
  const received = (row: ComputeElsewhereCommand, text: string) =>
    Context.get(orchestration, CommandOutputHub.CommandOutputHub)
      .subscribe(row)
      .pipe(
        Stream.filter((frame) => frame.text.includes(text)),
        Stream.take(1),
        Stream.runDrain,
      );
  return { ...workers, cut, received, threads, start, next, request, cleared: Queue.take(cleared) };
}).pipe(Effect.provide(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer))));

const sent = ({ elsewhere }: RecordCommand) => elsewhere.jobId !== undefined;
const over = ({ status }: RecordCommand) => status !== "running";

it.live("a person's command runs to its end or their Stop while the thread stays unbound", () =>
  Effect.gen(function* () {
    const { service, client, second, root, state, cut, start, next, request, cleared } =
      yield* makeServer;
    const { commands } = yield* start;
    // The app's own way to a job stays closed to a thread without a sandbox.
    const direct = yield* service
      .offload(client, {
        threadId,
        bindingRevision: 0,
        clientRequestId: "direct",
        target: second,
        snapshotDigest: "f".repeat(64),
        operation: { kind: "exec", cwd: root, command: "true", detached: true },
      })
      .pipe(Effect.flip);
    assert.equal(direct.code, "denied");

    // The thread has worked in this sandbox before, and its files are still there.
    const own = NodePath.join(root, "work");
    yield* Effect.promise(() => NodeFSP.writeFile(own, "the thread's"));
    state.savedValues = [{ name: "KEY", value: "a-saved-value", enabled: true }];
    const failing = request("failing", "echo out a-saved-value; echo changed > work; exit 3");
    const row = yield* commands.run(client, failing);
    assert.deepEqual(yield* commands.run(client, failing), row);
    const ended = yield* next(row, over);
    assert.deepInclude(ended, { status: "failed", exitCode: 3, output: "out ***\n" });
    assert.equal(ended.elsewhere.place, second.targetId);
    assert.isNull((yield* service.binding(client, { threadId })).binding);
    yield* cleared;
    assert.equal(yield* Effect.promise(() => NodeFSP.readFile(own, "utf8")), "the thread's");
    const folders = yield* Effect.promise(() => NodeFSP.readdir(NodePath.dirname(root)));
    assert.deepEqual(folders, [NodePath.basename(root)]);

    const endless = yield* commands.run(client, request("endless", "sleep 600"));
    yield* next(endless, sent);
    const beside = yield* commands.run(client, request("beside", "true"));
    assert.equal((yield* next(beside, over)).status, "completed");
    yield* commands.stop(client, endless);
    assert.equal((yield* next(endless, over)).status, "cancelled");

    cut.why = failure("unavailable", "channel");
    const silent = yield* commands.run(client, request("silent", "true"));
    assert.deepInclude((yield* next(silent, over)).elsewhere.failure, {
      code: "unavailable",
      reason: "channel",
    });
  }).pipe(Effect.scoped),
);

it.live("after a restart a person's command is followed to its end, and an unsent one ends", () =>
  Effect.gen(function* () {
    const { client, root, threads, start, next, request } = yield* makeServer;
    const before = yield* start;
    const command = "echo before; until [ -e ../go ]; do sleep 0.05; done; echo after";
    const row = yield* before.commands.run(client, request("long", command));
    yield* next(row, sent);
    yield* before.quit;
    const unsent = { itemId: TurnItemId.make("unsent") };
    yield* threads.dispatch({
      type: "elsewhere_command.record",
      commandId: CommandId.make("unsent"),
      threadId,
      turnItemId: unsent.itemId,
      command: "true",
      elsewhere: { place: "worker-b" },
      status: "running",
    });
    yield* start;
    const lost = yield* next(unsent, over);
    assert.equal(lost.elsewhere.failure?.code, "outcome_unknown");
    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(NodePath.dirname(root), "go"), ""));
    const ended = yield* next(row, over);
    assert.deepInclude(ended, { status: "completed", exitCode: 0, output: "before\nafter\n" });
  }).pipe(Effect.scoped),
);

it.live("a command that ended with a restart keeps its output, and says why where T3 knows", () =>
  Effect.gen(function* () {
    const { client, state, cut, received, start, next, request } = yield* makeServer;
    state.savedValues = [{ name: "KEY", value: "a-saved-value", enabled: true }];
    const generation = failure("unavailable", "generation");
    for (const [why, said] of [
      [generation, generation],
      // Its time ended too while T3 was down, so either can have been first.
      [failure("denied", "expired"), undefined],
    ] as const) {
      Object.assign(cut, { why: null, gone: false });
      const before = yield* start;
      const command = "echo got a-saved-value; sleep 600";
      const row = yield* before.commands.run(client, request(why.code, command));
      yield* next(row, sent);
      yield* received(row, "got");
      yield* before.quit;
      Object.assign(cut, { why, gone: true });
      const after = yield* start;
      const ended = yield* next(row, over);
      assert.deepInclude(ended, { status: "failed", output: "got ***\n" });
      assert.deepEqual(ended.elsewhere.failure, said);
      yield* after.quit;
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "a person's command stands after what the thread showed when it began, and stays there",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* threads.dispatch(createThread);
      const at = yield* DateTime.now;
      let writes = 0;
      const common = () => ({
        id: EventId.make(`event ${++writes}`),
        threadId,
        providerInstanceId: createThread.modelSelection.instanceId,
        driver: ProviderDriverKind.make("codex"),
        occurredAt: at,
      });
      const run = (ordinal: number, status: OrchestrationV2Run["status"]) =>
        sink.write({
          events: [
            {
              ...common(),
              type: "run.updated",
              payload: {
                id: RunId.make(`run ${ordinal}`),
                threadId,
                ordinal,
                providerInstanceId: createThread.modelSelection.instanceId,
                modelSelection: createThread.modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`message ${ordinal}`),
                rootNodeId: NodeId.make(`node ${ordinal}`),
                activeAttemptId: null,
                status,
                requestedAt: at,
                startedAt: at,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            },
          ],
        });
      const says = (ordinal: number, text: string) =>
        sink.write({
          events: [
            {
              ...common(),
              type: "turn-item.updated",
              payload: {
                id: TurnItemId.make(text),
                threadId,
                runId: RunId.make(`run ${ordinal}`),
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: at,
                completedAt: at,
                updatedAt: at,
                type: "assistant_message",
                messageId: MessageId.make(text),
                text,
                streaming: false,
              },
            },
          ],
        });
      const command = (name: string, status: "running" | "completed") =>
        threads.dispatch({
          type: "elsewhere_command.record",
          commandId: CommandId.make(`${name} ${status}`),
          threadId,
          turnItemId: TurnItemId.make(name),
          command: "true",
          elsewhere: { place: "worker-b" },
          status,
        });
      yield* command("before any turn", "running");
      yield* run(1, "running");
      yield* says(1, "first turn");
      yield* run(2, "queued");
      yield* command("in the first turn", "running");
      yield* says(1, "first turn goes on");
      yield* run(1, "completed");
      yield* command("after the first turn", "running");
      yield* run(2, "running");
      yield* says(2, "second turn");
      yield* command("in the first turn", "completed");
      yield* command("before any turn", "completed");
      yield* command("in the second turn", "running");

      const order = [
        "before any turn",
        "first turn",
        "in the first turn",
        "first turn goes on",
        "after the first turn",
        "second turn",
        "in the second turn",
      ];
      const { projection, snapshotSequence } = yield* projections.getThreadSnapshot(threadId);
      const shown = projection.visibleTurnItems;
      assert.deepEqual<string[]>(
        shown.map(({ item }) => item.id),
        order,
      );
      const page = yield* projections.getThreadHistoryPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence,
          sourceThreadId: threadId,
          sourceItemId: "second turn",
          position: shown[5]!.position,
        }),
      );
      assert.deepEqual<string[]>(
        page.items.map(({ item }) => item.id),
        order.slice(0, 5),
      );
    }).pipe(Effect.provide(Layer.unwrap(Effect.sync(makeThreadsLayer)))),
);
