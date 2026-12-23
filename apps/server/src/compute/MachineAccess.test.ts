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
  type ComputeFailure,
  type ComputeOpenPortInput,
  ComputeGrantId,
  type ComputeStartAccess,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch home lives outside the test layers.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch home lives outside the test layers.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The scratch home lives outside the test layers.
import * as NodePath from "node:path";
import * as Tar from "tar";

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
import { digest, failure, ref, threadRoot } from "./Core.ts";
import { deployHost } from "./DeployHost.ts";
import {
  answerMachine,
  askForMachine,
  startMachineText,
  startWithMachine,
} from "./MachineAccess.ts";
import * as Policy from "./Policy.ts";
import { ownMachine, rawHost } from "./RawHost.ts";
import { makeWorkers } from "./Workers.testkit.ts";
import { connectFrom } from "./worker/Sockets.ts";
import { makeSupervisor } from "./worker/Supervisor.ts";
import { send } from "./workspace/Transfer.ts";

const threadId = ThreadId.make("thread:lead");
const runId = RunId.make("run:lead");
const providerThreadId = ProviderThreadId.make("provider-thread:lead");
const nodeId = NodeId.make("node:lead");
const environmentId = EnvironmentId.make("this-machine");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const agent = { kind: "thread", threadId } as const;
const T3_PORT = 3773;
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
  const { ports, threadId: worker } = yield* makeWorkers;
  /** Runs before the files of a deploy are sent, and when the machine has unpacked them. */
  const sending = {
    first: Effect.void as Effect.Effect<void, ComputeFailure>,
    unpacked: Effect.void as Effect.Effect<void, ComputeFailure>,
  };
  const own = ownMachine(
    rawHost(
      true,
      supervisor.channel,
      deployHost(NodePath.join(home, "deploys"), home),
      connectFrom(T3_PORT),
    ),
  );
  const uid = process.getuid!();
  const account = { name: "t3-lead", uid, gid: uid, home, path: "/bin", temporary: null };
  // The kit's sandboxes have no accounts, which a port needs.
  const guest = yield* makeSupervisor({
    target: null,
    environment: {},
    accounts: () =>
      Effect.succeed({
        account,
        helper: {
          request: () => Effect.die("unexpected file"),
          tunnel: () => Stream.die("unexpected connection"),
        },
      }),
  });
  const archive = NodePath.join(home, "built.tar");
  const service = makeController({
    ...ports,
    environmentId,
    store,
    // The kit's sandboxes run on a linked machine.
    peers: {
      ...ports.peers,
      channel: (...input) =>
        Effect.map(ports.peers.channel(...input), (channel) => ({
          ...channel,
          tunnel: guest.channel("guest").tunnel,
        })),
    },
    workspaces: {
      ...ports.workspaces,
      projectFolder: () => Effect.succeed(home),
      pack: () =>
        Effect.promise(async () => {
          await NodeFSP.writeFile(NodePath.join(home, "app.js"), "built");
          await Tar.create({ cwd: home, file: archive, portable: true }, ["app.js"]);
          const bytes = await NodeFSP.readFile(archive);
          return { digest: digest(bytes), sizeBytes: bytes.length };
        }),
      send: (to, packed) =>
        sending.first.pipe(Effect.andThen(send(to, packed.digest, archive, packed.sizeBytes))),
    },
    policy: yield* Policy.ComputePolicy,
    machine: (...input) =>
      Effect.map(own(...input), (channel) => ({
        ...channel,
        request: (request) =>
          channel
            .request(request)
            .pipe(
              Effect.tap(() =>
                request.command.kind === "deliver" && request.command.step === "unpack"
                  ? sending.unpacked
                  : Effect.void,
              ),
            ),
      })),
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
      clientRequestId: `answer ${choice} ${turnItemId}`,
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
  /** Puts the thread into a sandbox that it may use for everything. */
  const enterSandbox = Effect.gen(function* () {
    for (const { value } of yield* ports.store.adapters.all()) yield* store.adapters.insert(value);
    yield* service.inventory(administrator);
    const { grants } = yield* ports.policy.resolve({ kind: "t3", threadId: worker }, worker);
    const [grant] = grants;
    if (grant?.scope.kind !== "sandbox") return assert.fail();
    yield* store.grants.insert({ ...grant, threadId });
    const { revision } = yield* service.bind(administrator, {
      threadId,
      expectedRevision: 0,
      clientRequestId: "enter",
      target: grant.scope.target,
      source: { kind: "worker" },
    });
    return revision;
  });
  return {
    answer,
    ask,
    enterSandbox,
    sending,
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

it.live("gives each thread a folder of its own in a sandbox when a person names none", () =>
  Effect.gen(function* () {
    const { enterSandbox, service, store, threads } = yield* setup;
    yield* enterSandbox;
    const { binding } = yield* service.binding(administrator, { threadId });
    assert.isNotNull(binding);
    const give = Effect.fnUntraced(function* (id: ThreadId, roots?: readonly string[]) {
      const { scope } = yield* service.grant(administrator, {
        threadId: id,
        clientRequestId: `give ${id} ${roots?.join() ?? "nothing named"}`,
        expiresAtMs: (yield* Clock.currentTimeMillis) + HOUR,
        scope: {
          kind: "sandbox",
          target: binding.target,
          operations: ["bind", "read"],
          ...(roots && { roots }),
        },
      });
      return scope.kind === "sandbox" ? scope.roots : assert.fail();
    });
    const [first, second] = [ThreadId.make("thread:first"), ThreadId.make("thread:second")];
    for (const id of [first, second])
      yield* threads.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`create ${id}`),
        threadId: id,
        projectId: ProjectId.make("project"),
        title: id,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
    assert.deepEqual(yield* give(first), [threadRoot(first)]);
    assert.deepEqual(yield* give(second), [threadRoot(second)]);
    assert.notEqual(threadRoot(first), threadRoot(second));
    assert.deepEqual(yield* give(threadId), binding.roots);
    const before = ["/home/t3-job/project"];
    assert.deepEqual(yield* give(first, before), before);
    assert.lengthOf(yield* store.grants.forThread(first), 2);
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
    const { answer, ask, cards, enterSandbox, home, service } = yield* setup;
    const settings = yield* ServerSettings.ServerSettingsService;
    const bindingRevision = yield* enterSandbox;
    assert.isTrue(yield* service.maySwitch(threadId));
    yield* settings.updateSettings({ agentTaskMachineMode: "auto" });
    assert.isFalse(yield* service.maySwitch(threadId));
    const folder = NodePath.join(home, "apps", "held");
    const deploy = service.deploy(agent, {
      threadId,
      bindingRevision,
      clientRequestId: "held",
      machine: "workshop",
      path: "app.js",
      folder,
    });
    const { code, reason } = yield* deploy.pipe(Effect.flip);
    assert.equal(`${code} ${reason}`, "approval_required task_limit");
    assert.isFalse(NodeFS.existsSync(folder));
    yield* ask("look", { access: "read", folders: [home], minutes: 5 });
    yield* answer(administrator, (yield* cards).at(-1)!.id, "allow");
    yield* ask("held", { folders: [folder], deploy: {} });
    yield* answer(administrator, (yield* cards).at(-1)!.id, "allow");
    // The right to deploy lasts longer, and hides nothing of the other.
    const [machine] = yield* service.machines(agent, { threadId });
    assert.deepEqual(machine?.access?.folders, [home]);
    assert.deepEqual(
      machine?.alsoDeploysTo?.map((right) => right.folder),
      [folder],
    );
    assert.equal((yield* deploy).files, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("deploys for the user's own thread while it has full access, and for no task of it", () =>
  Effect.gen(function* () {
    const { cards, enterSandbox, home, live, sending, service, store, threads } = yield* setup;
    const bindingRevision = yield* enterSandbox;
    const folder = NodePath.join(home, "apps", "notes");
    const deploy = (machine = "workshop", to = folder) =>
      service.deploy(agent, {
        threadId,
        bindingRevision,
        clientRequestId: "deploy",
        machine,
        path: "app.js",
        folder: to,
      });
    const refusal = (...input: Parameters<typeof deploy>) =>
      deploy(...input).pipe(
        Effect.flip,
        Effect.map(({ code, reason }) => `${code} ${reason}`),
      );
    const rights = (yield* live).length;
    const { sizeBytes: _, ...done } = yield* deploy();
    assert.deepEqual(done, { machine: "Workshop", folder, files: 1 });
    const read = () =>
      Effect.promise(() => NodeFSP.readFile(NodePath.join(folder, "app.js"), "utf8"));
    assert.equal(yield* read(), "built");
    const both = yield* Effect.all([deploy(), deploy("workshop", "~/apps/notes")], {
      concurrency: 2,
    });
    assert.deepEqual(
      both.map(({ files, folder: at }) => [files, at]),
      [
        [1, folder],
        [1, folder],
      ],
    );
    assert.deepEqual(yield* cards, []);
    assert.lengthOf(yield* live, rights);
    assert.equal(yield* refusal("elsewhere"), "not_found link");
    for (const to of [
      `${home}/.ssh/keys`,
      "~/.config/autostart",
      "~/Library/LaunchAgent\u017f",
      `${home}/bin`,
    ])
      assert.equal(yield* refusal("workshop", to), "invalid_request roots");

    // The user turns full access off while the files are on their way.
    const mode = (runtimeMode: "auto" | "full-access", time = "once") =>
      threads
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`mode ${runtimeMode} ${time}`),
          threadId,
          runtimeMode,
        })
        .pipe(Effect.orDie, Effect.asVoid);
    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(folder, "app.js"), "the last"));
    sending.unpacked = mode("auto");
    assert.equal(yield* refusal(), "approval_required grant");
    assert.equal(yield* read(), "the last");
    assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(folder)), ["notes"]);
    yield* mode("full-access", "again");
    // The user stops the turn there.
    const unpacked = yield* Deferred.make<void>();
    sending.unpacked = Effect.andThen(Deferred.succeed(unpacked, undefined), Effect.never);
    const stopped = yield* Effect.forkChild(deploy());
    yield* Deferred.await(unpacked);
    assert.lengthOf(NodeFS.readdirSync(NodePath.dirname(folder)), 2);
    yield* Fiber.interrupt(stopped);
    assert.equal(yield* read(), "the last");
    assert.deepEqual(NodeFS.readdirSync(NodePath.dirname(folder)), ["notes"]);
    sending.unpacked = Effect.void;
    yield* Effect.promise(() => NodeFSP.rm(folder, { recursive: true }));
    sending.first = mode("auto", "again");
    assert.equal(yield* refusal(), "approval_required grant");
    assert.isFalse(NodeFS.existsSync(folder));
    sending.first = Effect.void;
    yield* mode("full-access", "at last");

    yield* store.delegations.insert({
      threadId,
      parentThreadId: ThreadId.make("parent"),
      runtimeMode: "full-access",
      interactionMode: "default",
      inheritedGrantIds: [],
      createdAtMs: 1,
    });
    assert.match(yield* refusal(), /^denied /);
    assert.isFalse(NodeFS.existsSync(folder));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

/** Answers each connection with what it was sent, once that is all there. */
const echo = Effect.acquireRelease(
  Effect.callback<{ readonly server: NodeNet.Server; readonly port: number }>((resume) => {
    const server = NodeNet.createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {});
      socket.pipe(socket);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      resume(Effect.succeed({ server, port }));
    });
  }),
  ({ server }) => Effect.sync(() => server.close()),
);

/** What comes back until the other side closes, or null when it was cut off. */
const exchange = (port: number, sent: Buffer) =>
  Effect.callback<Buffer | null>((resume) => {
    const got: Buffer[] = [];
    const socket = NodeNet.connect({ host: "localhost", port });
    socket.on("error", () => resume(Effect.succeed(null)));
    socket.on("data", (chunk) => {
      got.push(chunk);
      if (Buffer.concat(got).length >= sent.length) socket.end();
    });
    socket.on("close", () => resume(Effect.succeed(Buffer.concat(got))));
    socket.write(sent);
  });

it.live("carries a machine's port into the sandbox while the thread may use the machine", () =>
  Effect.gen(function* () {
    const { answer, ask, cards, enterSandbox, service, store, threads } = yield* setup;
    const bindingRevision = yield* enterSandbox;
    const { port } = yield* echo;
    const localPort = (yield* Effect.scoped(echo)).port;
    const open = (more: Partial<ComputeOpenPortInput> = {}) =>
      service.openPort(agent, {
        threadId,
        bindingRevision,
        machine: "workshop",
        port,
        localPort,
        ...more,
      });
    const refusal = (more?: Partial<ComputeOpenPortInput>) =>
      open(more).pipe(
        Effect.flip,
        Effect.map(({ code, reason }) => `${code} ${reason}`),
      );
    const ports = service.binding(agent, { threadId }).pipe(Effect.map((status) => status.ports));
    const write = (createdBy: "user" | "agent") =>
      threads.dispatch({
        type: "message.dispatch",
        createdBy,
        creationSource: createdBy === "user" ? "web" : "mcp",
        commandId: CommandId.make(`write ${createdBy}`),
        threadId,
        messageId: MessageId.make(`written by ${createdBy}`),
        text: "Go on",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    const opened = { localPort, machine: "Workshop", port };
    const sent = Buffer.alloc(700_000, "0123456789");

    assert.deepEqual(yield* open(), opened);
    assert.deepEqual(yield* open(), opened);
    assert.deepEqual(yield* ports, [opened]);
    const both = yield* Effect.all([exchange(localPort, sent), exchange(localPort, sent)], {
      concurrency: 2,
    });
    assert.deepEqual(
      both.map((got) => got?.equals(sent)),
      [true, true],
    );
    assert.deepEqual(yield* cards, []);
    assert.equal(yield* refusal({ localPort: port }), "busy job");
    assert.equal(yield* refusal({ port: 1 }), "busy job");
    assert.equal(yield* refusal({ port: 1, localPort: 40_001 }), "unavailable job");
    assert.equal(yield* refusal({ machine: "elsewhere", localPort: 40_001 }), "not_found link");

    // T3 itself stays closed.
    const toItself = connectFrom(port)({ kind: "machinePort", port }, Stream.empty);
    assert.deepEqual(yield* Stream.runCollect(toItself), [Uint8Array.of(0)]);

    yield* service.closePort(agent, { threadId, localPort });
    assert.isUndefined(yield* ports);
    assert.deepEqual(yield* open(), opened);

    // One that a person closed waits for their next message, also under another number.
    yield* service.closePort(member, { threadId, localPort });
    assert.equal(yield* refusal(), "denied permission");
    assert.equal(yield* refusal({ localPort: 40_001 }), "denied permission");
    yield* write("agent");
    assert.equal(yield* refusal(), "denied permission");
    yield* write("user");
    assert.deepEqual(yield* open(), opened);

    const free = Effect.map(Effect.scoped(echo), (one) => ({ localPort: one.port }));
    const more = yield* Effect.replicateEffect(free, 7);
    for (const one of more) assert.deepEqual(yield* open(one), { ...opened, ...one });
    assert.equal(yield* refusal(yield* free), "busy quota");
    for (const one of more) yield* service.closePort(agent, { threadId, ...one });

    // Threads can't be told apart there, and another one is in it.
    const { binding } = yield* service.binding(agent, { threadId });
    const sandbox = binding && (yield* store.targets.get(binding.target.targetId));
    if (!sandbox) return assert.fail();
    const other = ThreadId.make("thread:other");
    const setDocker = Effect.fnUntraced(function* (docker?: true) {
      const row = yield* store.targets.get(sandbox.value.targetId);
      if (!row) return assert.fail();
      yield* store.targets.replace({ ...sandbox.value, ...(docker && { docker }) }, row.version);
    });
    const revision = 1;
    yield* store.bindings.insert({
      threadId: other,
      revision,
      binding: { ...binding, threadId: other, revision, roots: ["/home/t3-other/project"] },
    });
    assert.deepEqual(yield* open(more[0]), { ...opened, ...more[0] });
    yield* setDocker(true);
    assert.isNull(yield* exchange(localPort, sent));
    assert.equal(yield* refusal(more[1]), "busy workspace");
    // One that was locked out can't start anything there.
    const { state: _, ...rest } = { ...binding, threadId: other, revision: 2 };
    const blocked = { ...rest, state: "blocked" as const, failure: failure("denied", "docker") };
    yield* store.bindings.replace({ threadId: other, revision: 2, binding: blocked }, 1);
    assert.deepEqual(yield* open(), opened);
    yield* setDocker();

    // An agent started this thread, so the user's limit holds unless a person gives it the machine.
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ agentTaskMachineMode: "auto" });
    assert.isNull(yield* exchange(localPort, sent));
    assert.equal(yield* refusal({ localPort: 40_001 }), "denied task_limit");
    yield* ask("limited");
    const [card] = yield* cards;
    if (!card) return assert.fail();
    yield* answer(administrator, card.id, "allow");
    assert.deepEqual(yield* open(), opened);
    assert.isTrue((yield* exchange(localPort, sent))?.equals(sent));

    // Another thread that works elsewhere may still send commands into this folder.
    const visitor = ThreadId.make("thread:visitor");
    const visiting = { kind: "thread", threadId: visitor } as const;
    yield* threads.dispatch({
      type: "thread.create",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make("create visitor"),
      threadId: visitor,
      projectId: ProjectId.make("project"),
      title: "Visitor",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    const grant = (yield* store.grants.forThread(threadId)).find(
      ({ value }) => value.scope.kind === "sandbox",
    )?.value;
    const elsewhere = (yield* store.targets.all()).find(
      ({ value }) => value.targetId !== binding.target.targetId,
    );
    const [cwd] = binding.roots;
    if (grant?.scope.kind !== "sandbox" || !elsewhere || !cwd) return assert.fail();
    const target = ref(elsewhere.value);
    for (const to of [target, binding.target])
      yield* store.grants.insert({
        ...grant,
        grantId: ComputeGrantId.make(`visitor ${to.targetId}`),
        threadId: visitor,
        scope: { ...grant.scope, target: to },
      });
    yield* store.bindings.insert({
      threadId: visitor,
      revision: 1,
      binding: { ...binding, threadId: visitor, revision: 1, target },
    });
    const visit = (clientRequestId: string, command: string, detached = false) =>
      service.dispatch(visiting, {
        threadId: visitor,
        bindingRevision: 1,
        clientRequestId,
        target: binding.target,
        operation: { kind: "exec", cwd, command, detached },
      });
    const reach = `const c = require("net").connect(${localPort}, "127.0.0.1", () => c.write("hi"));
      c.on("data", (d) => { console.log(String(d)); process.exit(); }).on("error", () => {});`;
    const tried = yield* visit("try", `'${process.execPath}' -e '${reach}'`);
    assert.equal(tried.kind === "job" && tried.output?.stdout, "");
    assert.isUndefined(yield* ports);
    assert.deepEqual(yield* open(), opened);
    const stays = yield* visit("stay", "exec sleep 60", true);
    assert.equal(yield* refusal(), "denied workspace");
    yield* setDocker(true);
    assert.equal(yield* refusal(), "busy workspace");
    yield* setDocker();
    if (stays.kind !== "job") return assert.fail();
    yield* service.cancel(visiting, { threadId: visitor, jobId: stays.job.jobId });
    assert.deepEqual(yield* open(), opened);

    yield* threads.dispatch({
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("narrow"),
      threadId,
      runtimeMode: "auto",
    });
    assert.isNull(yield* exchange(localPort, sent));
    assert.match(yield* refusal({ localPort: 40_001 }), /^denied /);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.live("deploys in Auto to the one folder and with the one command an administrator allowed", () =>
  Effect.gen(function* () {
    const { answer, ask, cards, enterSandbox, home, live, service, threads, told } = yield* setup;
    const bindingRevision = yield* enterSandbox;
    const folder = NodePath.join(home, "apps", "notes");
    const mode = (runtimeMode: "auto" | "approval-required", time: string) =>
      threads.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make(`mode ${time}`),
        threadId,
        runtimeMode,
      });
    yield* mode("auto", "first");
    const deploy = (clientRequestId: string, to = "~/apps/notes") =>
      service.deploy(agent, {
        threadId,
        bindingRevision,
        clientRequestId,
        machine: "workshop",
        path: "app.js",
        folder: to,
      });
    const refusal = <A>(effect: Effect.Effect<A, ComputeFailure>) =>
      effect.pipe(
        Effect.flip,
        Effect.map(({ code, reason }) => `${code} ${reason}`),
      );
    const allow = (id: string, command: string) =>
      Effect.gen(function* () {
        yield* ask(id, { folders: ["~/apps/notes"], deploy: { command } });
        const card = (yield* cards).at(-1)!;
        assert.deepEqual(card.request.folders, [folder]);
        assert.equal((yield* answer(member, card.id, "allow").pipe(Effect.flip)).code, "denied");
        yield* answer(administrator, card.id, "allow");
        assert.include((yield* told).at(-1), command);
        return (yield* live).at(-1)!;
      });
    assert.equal(yield* refusal(deploy("early")), "approval_required grant");
    assert.equal(
      yield* refusal(ask("hidden", { folders: ["~/.config/app"], deploy: {} })),
      "invalid_request roots",
    );
    assert.equal(
      yield* refusal(ask("unseen", { folders: ["~/apps/no\u3164tes"], deploy: {} })),
      "invalid_request roots",
    );
    yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(home, "own")));
    yield* Effect.promise(() => NodeFSP.writeFile(NodePath.join(home, "own", "file"), "mine"));
    assert.equal(yield* refusal(ask("taken", { folders: ["~/own"], deploy: {} })), "busy roots");

    yield* allow("once", "echo run >> ../runs; mkfifo ../ends; cat app.js");
    const runs = () => NodeFS.readFileSync(NodePath.join(home, "apps", "runs"), "utf8");
    const first = yield* deploy("one");
    assert.deepInclude(first, { machine: "Workshop", folder, files: 1 });
    assert.equal(first.output?.stdout, "built");
    // The same call again, as after a lost answer.
    const again = yield* deploy("one");
    assert.equal(again.job?.jobId, first.job?.jobId);
    assert.isUndefined(again.files);
    assert.equal(runs(), "run\n");
    yield* deploy("two", folder);
    assert.equal(runs(), "run\nrun\n");

    assert.equal(yield* refusal(deploy("other", "~/apps/other")), "approval_required grant");
    const target = (yield* service.machines(agent, { threadId }))[0]?.access?.target;
    assert.isDefined(target);
    for (const operation of [
      { kind: "exec" as const, cwd: folder, command: "true" },
      { kind: "read" as const, path: NodePath.join(folder, "app.js") },
    ])
      assert.equal(
        yield* refusal(
          service.dispatch(agent, {
            threadId,
            bindingRevision,
            clientRequestId: operation.kind,
            target,
            operation,
          }),
        ),
        "denied grant",
      );
    yield* mode("approval-required", "supervised");
    assert.equal(yield* refusal(deploy("supervised")), "denied grant");
    yield* mode("auto", "back");

    const revoke = (grantId: ComputeGrantId) =>
      service.revoke(administrator, {
        threadId,
        clientRequestId: `revoke ${grantId}`,
        grantId,
        expectedRevision: 1,
      });
    // Another command for the same folder takes the place of the first. What it wrote is no change
    // of the user's, and what it left running outlasts it, the next deploy and the grant.
    const app = yield* allow("app", "echo made > log; sleep 600 & echo $! > ../pid");
    assert.lengthOf(
      (yield* live).filter(({ scope }) => scope.kind === "raw" && scope.deploy),
      1,
    );
    const pids: number[] = [];
    yield* Effect.addFinalizer(() => Effect.sync(() => pids.forEach((pid) => process.kill(pid))));
    for (const id of ["app one", "app two"]) {
      const deployed = yield* deploy(id);
      pids.push(Number(NodeFS.readFileSync(NodePath.join(home, "apps", "pid"), "utf8")));
      assert.equal(deployed.job?.state, "succeeded");
      assert.isUndefined(deployed.kept);
    }
    yield* revoke(app.grantId);
    for (const pid of pids) assert.isTrue(process.kill(pid, 0));

    // One that still runs keeps its folder, and ends with its grant.
    const { grantId } = yield* allow("long", "echo busy > log; exec sleep 600 > ../ends");
    const running = yield* deploy("three").pipe(Effect.forkScoped);
    const ended = yield* Effect.promise(() => {
      const ends = NodePath.join(home, "apps", "ends");
      return NodeFSP.open(ends, "r").then((file) => ({
        closed: file.readFile("utf8").finally(() => file.close()),
      }));
    });
    assert.equal(yield* refusal(deploy("four")), "busy job");
    assert.equal(NodeFS.readFileSync(NodePath.join(folder, "log"), "utf8"), "busy\n");
    yield* revoke(grantId);
    assert.equal(yield* Effect.promise(() => ended.closed), "");
    const { job } = yield* Fiber.join(running);
    assert.notEqual(job?.state, "running");
    assert.equal(runs(), "run\nrun\n");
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
