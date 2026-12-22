import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type ComputeAskMachineInput,
  type ComputeStartAccess,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch home lives outside the test layers.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch home lives outside the test layers.
import * as NodePath from "node:path";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { descriptorOf, layerLinkingEnvironment } from "../peer/PeerLinks.testkit.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import * as ComputeStore from "./ComputeStore.ts";
import { makeController, recoverPreparations } from "./Controller.ts";
import {
  answerMachine,
  askForMachine,
  startMachineText,
  startWithMachine,
} from "./MachineAccess.ts";
import * as Policy from "./Policy.ts";
import { ownMachine, rawHost } from "./RawHost.ts";
import { makeWorkers } from "./Workers.testkit.ts";
import { makeSupervisor } from "./worker/Supervisor.ts";

const threadId = ThreadId.make("thread:lead");
const runId = RunId.make("run:lead");
const providerThreadId = ProviderThreadId.make("provider-thread:lead");
const nodeId = NodeId.make("node:lead");
const environmentId = EnvironmentId.make("this-machine");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const agent = { kind: "thread", threadId } as const;
const HOUR = 3_600_000;

const member = {
  kind: "client",
  sessionId: AuthSessionId.make("member"),
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
} satisfies ComputeActor;
const administrator = {
  ...member,
  sessionId: AuthSessionId.make("administrator"),
  scopes: AuthAdministrativeClientScopes,
} satisfies ComputeActor;
const colleague = {
  ...administrator,
  sessionId: AuthSessionId.make("colleague"),
} satisfies ComputeActor;

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layer = Layer.unwrap(
  Effect.gen(function* () {
    const layerDatabase = Layer.succeedContext(yield* Layer.build(Sqlite.layerMemory));
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(
        ProviderReplayHarness.layerWithRegistry(
          { name: "machine-access" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            continuationRequests: Layer.succeed(
              ProviderContinuationRequests.ProviderContinuationRequests,
              { offer: () => Effect.void, take: Effect.never },
            ),
          },
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
          ComputeStore.layer.pipe(Layer.provide(layerDatabase)),
          ServerSettings.layerTest(),
        ),
      ),
    );
    const layerPolicy = Policy.layer.pipe(
      Layer.provideMerge(AuthSessions.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(
        layerLinkingEnvironment(descriptorOf(environmentId, "Workshop"), undefined, layerDatabase),
      ),
    );
    return NodePtyAdapter.layer.pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(layerPolicy.pipe(Layer.provideMerge(layerThreads))),
    );
  }),
);

/** An agent-started thread mid-turn, on a server whose own commands really run. */
const setup = Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "compute-machine-"))),
    ),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const store = yield* ComputeStore.ComputeStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const supervisor = yield* makeSupervisor({
    target: null,
    threadVariable: AGENT_THREAD_ENV,
    environment: {
      PATH: (yield* HostProcess.Environment).PATH,
      HOME: home,
      XDG_RUNTIME_DIR: "/run/user/test",
      ANTHROPIC_API_KEY: "never",
      T3CODE_HOME: "never",
    },
  });
  const sessions = yield* AuthSessions.AuthSessionRepository;
  const issuedAt = yield* DateTime.now;
  for (const { sessionId, scopes } of [member, administrator, colleague])
    yield* sessions.create({
      sessionId,
      subject: "test",
      scopes,
      method: "browser-session-cookie",
      client: {
        label: null,
        ipAddress: null,
        userAgent: null,
        deviceType: "unknown",
        os: null,
        browser: null,
      },
      issuedAt,
      expiresAt: DateTime.add(issuedAt, { days: 1 }),
    });
  const { ports } = yield* makeWorkers;
  const service = makeController({
    ...ports,
    environmentId,
    store,
    workspaces: { ...ports.workspaces, projectFolder: () => Effect.succeed(home) },
    policy: yield* Policy.ComputePolicy,
    machine: ownMachine(rawHost(true, supervisor.channel)),
    verifyClient: Policy.verifyClient(sessions),
  });
  yield* threads.dispatch({
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("create"),
    threadId,
    projectId: ProjectId.make("project"),
    title: "Lead",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  const now = yield* DateTime.now;
  const common = { threadId, runId, nodeId, providerInstanceId: instanceId, occurredAt: now };
  yield* sink.write({
    commandId: CommandId.make("seed"),
    events: [
      {
        ...common,
        id: EventId.make("seed-provider-thread"),
        type: "provider-thread.updated",
        driver,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: nodeId,
          nativeThreadRef: { driver, nativeId: "native:lead", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        ...common,
        id: EventId.make("seed-node"),
        type: "node.updated",
        driver,
        payload: {
          id: nodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      },
      {
        ...common,
        id: EventId.make("seed-run"),
        type: "run.updated",
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("seed-user"),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
  const ask = (clientRequestId: string, more: Partial<ComputeAskMachineInput> = {}) =>
    askForMachine(threads, service, agent, {
      threadId,
      clientRequestId,
      reason: "Bring up the pod",
      access: "run",
      ...more,
    });
  const cards = Effect.gen(function* () {
    const { turnItems } = yield* projections.getThreadProjection(threadId);
    return turnItems.filter((item) => item.type === "machine_request");
  });
  const answer = (
    actor: ComputeActor,
    turnItemId: TurnItemId,
    choice: "allow" | "decline",
    use = service,
  ) =>
    answerMachine(threads, use, actor, {
      threadId,
      clientRequestId: `answer ${choice}`,
      turnItemId,
      answer: choice,
    });
  const live = store.grants
    .forThread(threadId)
    .pipe(Effect.map((rows) => rows.map((row) => row.value).filter((g) => g.revokedAtMs === null)));
  const waitsOn = projections
    .getShellSnapshot()
    .pipe(Effect.map(({ threads: [shell] }) => shell?.pendingRuntimeRequest?.id ?? null));
  const told = projections
    .getThreadProjection(threadId)
    .pipe(Effect.map(({ messages }) => messages.filter((m) => m.notification).map((m) => m.text)));
  return {
    answer,
    ask,
    cards,
    home,
    live,
    projections,
    service,
    sink,
    store,
    threads,
    told,
    waitsOn,
  };
});

it.live(
  "runs commands on this machine for an agent's own thread once an administrator allows it",
  () =>
    Effect.gen(function* () {
      const { answer, ask, cards, home, live, projections, service, threads, told, waitsOn } =
        yield* setup;
      assert.equal((yield* service.machines(agent, { threadId }))[0]?.access, null);
      assert.equal((yield* ask("one", { minutes: 90 })).status, "pending");
      assert.equal((yield* ask("one", { minutes: 90 })).status, "pending");
      const [card, second] = yield* cards;
      assert.isDefined(card);
      assert.isUndefined(second);
      assert.equal(card.request.machineName, "Workshop");
      assert.deepEqual(card.request.folders, [home]);
      assert.equal<string | null>(yield* waitsOn, card.id);

      assert.equal((yield* answer(member, card.id, "allow").pipe(Effect.flip)).code, "denied");
      assert.deepEqual(yield* live, []);
      yield* threads.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      yield* answer(administrator, card.id, "allow");
      assert.isNull((yield* projections.getThread(threadId)).snoozedUntil);
      const [grant] = yield* live;
      assert.isDefined(grant);
      assert.equal(grant.scope.kind, "raw");
      const { nodeId, ordinal, startedAt } = card;
      assert.deepInclude((yield* cards)[0], {
        machineStatus: "allowed",
        grantId: grant.grantId,
        nodeId,
        ordinal,
        startedAt,
      });
      assert.equal(yield* waitsOn, null);
      assert.equal(
        (yield* answer(administrator, card.id, "allow").pipe(Effect.flip)).code,
        "request_conflict",
      );
      assert.lengthOf(yield* live, 1);
      assert.equal((yield* ask("one", { minutes: 90 })).status, "allowed");

      const machine = (yield* service.machines(agent, { threadId }))[0];
      const target = machine?.access?.target;
      assert.isDefined(target);
      assert.include((yield* told)[0], JSON.stringify(target));
      const run = (clientRequestId: string, command: string, detached = false) =>
        service.dispatch(agent, {
          threadId,
          bindingRevision: 0,
          clientRequestId,
          target,
          operation: { kind: "exec", cwd: home, command, detached },
        });
      const shown = yield* run(
        "env",
        'echo "$T3CODE_THREAD_ID $HOME $XDG_RUNTIME_DIR ${ANTHROPIC_API_KEY-none} ${T3CODE_HOME-none}"',
      );
      assert.equal(
        shown.kind === "job" && shown.output?.stdout,
        `${threadId} ${home} /run/user/test none none\n`,
      );

      yield* run("pipe", "mkfifo ends");
      const long = yield* run("long", "exec sleep 600 > ends", true);
      assert.equal(long.kind === "job" && long.job.state, "running");
      // The pipe closes when the command that holds it is gone.
      const gone = yield* Effect.promise(() =>
        NodeFSP.readFile(NodePath.join(home, "ends"), "utf8"),
      ).pipe(Effect.forkScoped);
      yield* service.revoke(administrator, {
        threadId,
        clientRequestId: "revoke",
        grantId: grant.grantId,
        expectedRevision: 1,
      });
      assert.equal(yield* Fiber.join(gone), "");
      assert.equal((yield* run("after", "true").pipe(Effect.flip)).code, "denied");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("gives nothing for a card that was declined, or that closed while it was allowed", () =>
  Effect.gen(function* () {
    const { answer, ask, cards, home, live, service, told } = yield* setup;
    yield* ask("no");
    const declined = (yield* cards)[0]!;
    yield* answer(member, declined.id, "decline");
    assert.equal((yield* cards)[0]?.machineStatus, "declined");
    assert.include((yield* told)[0], "did not give you Workshop");

    yield* ask("late", { access: "read", folders: [home] });
    const late = (yield* cards)[1]!;
    // Another device declines between this one's grant and its record.
    const overtaken = {
      ...service,
      grant: (...input: Parameters<typeof service.grant>) =>
        service.grant(...input).pipe(Effect.tap(() => answer(member, late.id, "decline"))),
    };
    assert.equal(
      (yield* answer(administrator, late.id, "allow", overtaken).pipe(Effect.flip)).code,
      "request_conflict",
    );
    assert.deepEqual(yield* live, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("asks only for a machine and folders it could be given", () =>
  Effect.gen(function* () {
    const { ask, cards, home, projections, service, threads } = yield* setup;
    const refusal = (more: Partial<ComputeAskMachineInput>) =>
      ask("refused", more).pipe(
        Effect.flip,
        Effect.map(({ code, reason }) => `${code} ${reason}`),
      );
    assert.equal(yield* refusal({ machine: "Elsewhere" }), "not_found link");
    assert.equal(yield* refusal({ folders: [`${home}/.ssh`] }), "invalid_request roots");
    yield* threads.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("mode"),
      threadId,
      runtimeMode: "auto-accept-edits",
    });
    assert.equal((yield* projections.findThread(threadId))?.runtimeMode, "auto-accept-edits");
    assert.equal(yield* refusal({}), "denied policy");
    const chosen = { environmentId, level: "read", durationMs: HOUR } as const;
    const modes = { runtimeMode: "full-access", interactionMode: "default" } as const;
    assert.equal(
      service.startAccessProblem({ ...modes, chosen: { ...chosen, folders: [`${home}/.ssh`] } }),
      "folders",
    );
    assert.deepEqual(yield* cards, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("goes to a machine by itself only within the user's limit for agents' tasks there", () =>
  Effect.gen(function* () {
    const { service } = yield* setup;
    const settings = yield* ServerSettings.ServerSettingsService;
    assert.isTrue(yield* service.maySwitch(threadId));
    yield* settings.updateSettings({ agentTaskMachineMode: "auto" });
    assert.isFalse(yield* service.maySwitch(threadId));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** That thread again, as it is when its first turn is about to start with a machine. */
const setupStart = Effect.fn(function* (more: Partial<ComputeStartAccess> = {}) {
  const context = yield* setup;
  const { home, projections, service, sink, threads } = context;
  const [run] = (yield* projections.getThreadProjection(threadId)).runs;
  assert.isDefined(run);
  const write = Effect.fn(function* (id: string, change: Partial<typeof run>) {
    yield* sink.write({
      commandId: CommandId.make(id),
      events: [
        {
          id: EventId.make(id),
          type: "run.updated",
          threadId,
          runId,
          providerInstanceId: instanceId,
          occurredAt: yield* DateTime.now,
          payload: { ...run, ...change },
        },
      ],
    });
  });
  const chosen = {
    environmentId,
    level: "write" as const,
    folders: [home],
    durationMs: HOUR,
    ...more,
    chosenBy: administrator.sessionId,
    // Not of this type: a card must not take it from here.
    machineName: "Elsewhere",
  };
  yield* write("prepare", { status: "preparing", place: "sandbox", machineAccess: chosen });
  const start = <E>(
    startedBy: typeof administrator | undefined,
    release: Effect.Effect<void, E>,
    attempt = CommandId.make("launch"),
  ) => startWithMachine(threads, service, { threadId, runId, attempt, startedBy }, release);
  return { ...context, start, write };
});

it.live("gives the machine chosen for a start with its first turn, and tells the agent", () =>
  Effect.gen(function* () {
    const { cards, home, live, projections, service, start, told } = yield* setupStart();
    assert.deepEqual(yield* live, []);
    const before = yield* Clock.currentTimeMillis;
    let atRelease: Effect.Success<typeof live> = [];
    yield* start(
      administrator,
      live.pipe(
        Effect.map((found) => {
          atRelease = found;
        }),
      ),
    );
    const after = yield* Clock.currentTimeMillis;
    const [grant] = atRelease;
    assert.lengthOf(atRelease, 1);
    assert.isDefined(grant);
    assert.isTrue(grant.expiresAtMs >= before + HOUR && grant.expiresAtMs <= after + HOUR);
    assert.deepInclude(grant.scope, { kind: "raw", roots: [home], operations: ["read", "write"] });
    const [card] = yield* cards;
    assert.deepInclude(card, {
      machineStatus: "allowed",
      grantId: grant.grantId,
      expiresAtMs: grant.expiresAtMs,
    });
    const given = grant.scope.kind === "raw" ? grant.scope.target : null;
    assert.equal(card?.request.machineName, given?.name);
    assert.equal(card?.request.environmentId, given?.environmentId);
    assert.deepEqual(yield* told, []);
    const text = yield* startMachineText(projections, service, threadId, runId);
    assert.include(text, `read and change files in ${home} on Workshop`);
    assert.include(text, given?.targetId ?? "never");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("leaves nothing of a start that fails, or that someone else tries again", () =>
  Effect.gen(function* () {
    const { answer, cards, live, projections, service, start } = yield* setupStart();
    assert.equal(yield* start(administrator, Effect.fail("stopped")).pipe(Effect.flip), "stopped");
    assert.deepEqual(yield* live, []);

    let started = 0;
    const release = Effect.sync(() => {
      started += 1;
    });
    yield* start(undefined, release, CommandId.make("server"));
    yield* start(colleague, release, CommandId.make("colleague"));
    assert.equal(started, 2);
    assert.deepEqual(yield* live, []);
    assert.equal(yield* startMachineText(projections, service, threadId, runId), "");
    const waiting = (yield* cards).filter(({ machineStatus }) => machineStatus === "pending");
    assert.lengthOf(waiting, 2);
    yield* answer(colleague, waiting[0]!.id, "allow");
    assert.lengthOf(yield* live, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("starts without a machine that is no longer linked, and leaves its card", () =>
  Effect.gen(function* () {
    const { cards, live, start } = yield* setupStart({
      environmentId: EnvironmentId.make("unlinked"),
    });
    let started = false;
    yield* start(
      administrator,
      Effect.sync(() => {
        started = true;
      }),
    );
    assert.isTrue(started);
    assert.deepEqual(yield* live, []);
    const [card] = yield* cards;
    assert.equal(card?.machineStatus, "pending");
    assert.equal(card?.request.machineName, "unlinked");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("takes back what a crash left on a thread before it started, and nothing after", () =>
  Effect.gen(function* () {
    const { live, start, store, write } = yield* setupStart();
    const restart = recoverPreparations(store);
    yield* start(administrator, restart);
    assert.deepEqual(yield* live, []);
    yield* start(administrator, write("release", { status: "starting" }), CommandId.make("again"));
    yield* restart;
    assert.lengthOf(yield* live, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
