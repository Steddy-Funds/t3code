import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  pauseOf,
  PeerLinkError,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  type ThreadBudgetLine,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as AppKeys from "../appKeys/AppKeys.ts";
import * as AppKeyRows from "../appKeys/appKeyRows.ts";
import * as ThreadAppUsage from "../appKeys/ThreadAppUsage.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as LinkStops from "../auth/LinkStops.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as SignatureCheck from "../identity/SignatureCheck.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import { pausedByBudget } from "../orchestration-v2/ThreadPause.ts";
import * as ThreadPauseService from "../orchestration-v2/ThreadPauseService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UserClock from "../userClock/UserClock.ts";
import * as BudgetAppKeys from "./BudgetAppKeys.ts";
import * as BudgetCounting from "./BudgetCounting.ts";
import * as BudgetFigures from "./BudgetFigures.ts";
import * as BudgetLinesHere from "./BudgetLinesHere.ts";
import * as BudgetLinesHttp from "./budgetLinesHttp.ts";
import * as BudgetLinks from "./BudgetLinks.ts";
import * as BudgetMessages from "./BudgetMessages.ts";
import { writeBudgetWith } from "./budgetWrites.ts";
import * as BudgetMoves from "./BudgetMoves.ts";
import * as BudgetPauses from "./BudgetPauses.ts";
import * as BudgetStore from "./BudgetStore.ts";
import * as RemoteSenders from "./RemoteSenders.ts";
import * as ThreadBudgets from "./ThreadBudgets.ts";
import * as ThreadBudgetsLive from "./ThreadBudgetsLive.ts";
import * as ThreadBudgetWorker from "./ThreadBudgetWorker.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const projectId = ProjectId.make("project");

const sessionOf = (id: ProviderSessionId, now: DateTime.Utc) => ({
  id,
  driver,
  providerInstanceId: instanceId,
  status: "running" as const,
  cwd: process.cwd(),
  model: modelSelection.model,
  capabilities: CodexProviderCapabilities,
  extensionStatuses: [],
  createdAt: now,
  updatedAt: now,
  lastError: null,
});

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: ({ providerSessionId }) =>
    DateTime.now.pipe(
      Effect.map(
        (now) =>
          ({
            instanceId,
            driver,
            providerSessionId,
            providerSession: sessionOf(providerSessionId, now),
            events: Stream.never,
            idleTimeoutMs: 24 * 60 * 60 * 1000,
          }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
      ),
    ),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerMachine = (environmentId: EnvironmentId) =>
  Layer.mergeAll(
    ThreadPauseService.layer,
    BudgetStore.layer,
    RuntimeLayer.layerEventSink,
    IdAllocator.layer,
    LinkStops.layer,
    EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(ServerSecretStore.layer),
    ),
  ).pipe(
    (layer) => ThreadImportService.layer.pipe(Layer.provideMerge(layer)),
    Layer.provideMerge(
      SignatureCheck.layer.pipe(
        Layer.provideMerge(SignatureCheck.layerAttachBridge),
        Layer.provideMerge(IdentityRoster.layer),
      ),
    ),
    Layer.provideMerge(
      ProviderReplayHarness.layerWithRegistry(
        { name: `budget-links-${environmentId}` },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      ),
    ),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(ThreadAppUsage.layer),
    Layer.provideMerge(
      Layer.merge(
        ServerSettings.layerTest({}),
        UserClock.layerOf({ timeZone: "America/New_York", hour12: true }),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(environmentId),
          getDescriptor: Effect.die("not asked here"),
        }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-budget-links-" })),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

interface Cost {
  readonly threadId: ThreadId;
  readonly usd: number;
  readonly atMs: number;
}

interface Link {
  readonly machine: Machine;
  readonly sessionId: AuthSessionId;
  readonly token: string;
  readonly incarnation: string;
}

interface Server {
  readonly budgets: ThreadBudgets.ThreadBudgets["Service"];
  readonly moves: Effect.Success<typeof BudgetMoves.make>;
  readonly here: BudgetLinesHere.BudgetLinesHere["Service"];
  readonly look: Effect.Effect<void>;
  readonly lookBeforeTurn: Effect.Effect<void>;
  readonly answer: (request: Request) => Effect.Effect<Response>;
}

interface Machine {
  readonly id: EnvironmentId;
  readonly context: Context.Context<Layer.Success<ReturnType<typeof layerMachine>>>;
  readonly links: Map<EnvironmentId, Link>;
  readonly costs: Array<Cost>;
  readonly managerOf: Map<ThreadId, ThreadId>;
  readonly remotes: Array<{
    readonly under: ThreadId;
    readonly at: Machine;
    readonly id: ThreadId;
  }>;
  readonly appLimits: Map<ThreadId, AppKeys.AppKeyLimits>;
  readonly interrupted: Array<ThreadId>;
  readonly sets: Array<number>;
  readonly complaints: Array<unknown>;
  probes: number;
  holdsBudgets: boolean;
  isReachable: boolean;
  isCounting: boolean;
  server: Server | null;
}

const on = <A, E, R>(machine: Machine, effect: Effect.Effect<A, E, R>) =>
  Effect.provideContext(effect, machine.context);

const makeMachine = (name: string) =>
  Effect.gen(function* () {
    const id = EnvironmentId.make(`environment-${name}`);
    const machine: Machine = {
      id,
      context: yield* Layer.build(layerMachine(id)),
      links: new Map(),
      costs: [],
      managerOf: new Map(),
      remotes: [],
      appLimits: new Map(),
      interrupted: [],
      sets: [],
      complaints: [],
      probes: 0,
      holdsBudgets: true,
      isReachable: true,
      isCounting: true,
      server: null,
    };
    yield* on(machine, AppKeyRows.make);
    return machine;
  });

interface CountOn {
  readonly usd: number;
  readonly isPartial: boolean;
  readonly machines: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly costUsd: number;
  }>;
  readonly roots: BudgetCounting.BudgetCount["roots"];
  readonly uncounted: BudgetCounting.BudgetCount["uncounted"];
}

const countOn = (machine: Machine, top: ThreadId, since: number): CountOn => {
  const isUnder = (threadId: ThreadId): boolean => {
    const manager = machine.managerOf.get(threadId);
    return threadId === top || (manager !== undefined && isUnder(manager));
  };
  const here = machine.costs
    .filter(({ threadId, atMs }) => isUnder(threadId) && atMs >= since)
    .reduce((sum, { usd }) => sum + usd, 0);
  const remotes = machine.remotes.filter(({ under }) => isUnder(under));
  const answers = ({ at }: { readonly at: Machine }) => at.isReachable && at.isCounting;
  const there = remotes
    .filter(answers)
    .map(({ at, id }) => ({ at, id, ...countOn(at, id, since) }));
  return {
    usd: there.reduce((sum, { usd }) => sum + usd, here),
    isPartial: there.length < remotes.length || there.some(({ isPartial }) => isPartial),
    machines: [...Map.groupBy(there, ({ at }) => at.id)].map(([environmentId, counts]) => ({
      environmentId,
      costUsd: counts.reduce((sum, { usd }) => sum + usd, 0),
    })),
    roots: there.map(({ at, id, usd }) => ({ environmentId: at.id, threadId: id, costUsd: usd })),
    uncounted: remotes
      .filter((remote) => !answers(remote))
      .map(({ at }) => ({ environmentId: at.id, label: at.id })),
  };
};

const countingOf = (machine: Machine): BudgetCounting.BudgetCounting["Service"] => {
  const readAll: BudgetCounting.BudgetCounting["Service"]["readAll"] = (asks) =>
    Effect.sync(
      () =>
        new Map(
          asks.map(({ threadId, since }): [ThreadId, BudgetCounting.BudgetCount] => {
            const { usd, isPartial, machines, roots, uncounted } = countOn(
              machine,
              threadId,
              since?.epochMilliseconds ?? 0,
            );
            return [
              threadId,
              {
                usedUsd: usd,
                ownUsd: usd,
                agents: [],
                unnamedAgents: 0,
                apps: [],
                machines,
                roots,
                isPartial,
                unpricedModels: [],
                uncounted,
              },
            ];
          }),
        ),
    );
  return { readAll, readSoon: readAll };
};

const urlOf = ({ id }: Machine) => `http://${id}`;

const noAnswer = () =>
  new PeerLinkError({ reason: "unreachable", message: "The machine did not answer." });

const layerNetwork = (from: Machine) => {
  const linkTo = (environmentId: EnvironmentId) => from.links.get(environmentId);
  const peerLinkOf = ({ machine }: Link) => ({
    environmentId: machine.id,
    label: machine.id,
    urls: [urlOf(machine)],
    access: "full-access" as const,
    linkedAt: DateTime.makeUnsafe(0),
    expiresAt: DateTime.makeUnsafe(Number.MAX_SAFE_INTEGER / 2),
    lastReachedAt: null,
    lastError: null,
  });
  return Layer.mergeAll(
    Layer.succeed(PeerLinks.PeerLinks, {
      current: (environmentId) =>
        Effect.sync(() => {
          const link = linkTo(environmentId);
          return link === undefined
            ? null
            : { link: peerLinkOf(link), incarnation: link.incarnation };
        }),
      resolve: (environmentId) =>
        Effect.suspend(() => {
          const link = linkTo(environmentId);
          if (link !== undefined) link.machine.probes += 1;
          return link === undefined || !link.machine.isReachable
            ? Effect.fail(noAnswer())
            : Effect.succeed({
                link: peerLinkOf(link),
                url: urlOf(link.machine),
                token: link.token,
                capabilities: {
                  repositoryIdentity: true,
                  ...(link.machine.holdsBudgets && { threadBudgets: true }),
                },
              });
        }),
      recordExpiry: () => Effect.void,
    } satisfies Partial<
      PeerLinks.PeerLinks["Service"]
    > as unknown as PeerLinks.PeerLinks["Service"]),
    Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: ({ environmentId, tool, arguments: args }) =>
        Effect.suspend(() => {
          const machine = linkTo(environmentId)?.machine;
          if (machine?.isReachable !== true)
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "No answer." }),
            );
          if (tool === "t3_thread_interrupt") {
            machine.interrupted.push(ThreadId.make(String(args.threadId)));
            return Effect.succeed({} as never);
          }
          return Effect.die(`${tool} is not called here`);
        }),
    }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.gen(function* () {
          const link = [...from.links.values()].find(({ machine }) =>
            request.url.startsWith(`${urlOf(machine)}/`),
          );
          if (link === undefined || !link.machine.isReachable || link.machine.server === null)
            return yield* Effect.die("no route to that machine");
          const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
          link.machine.sets.push(1);
          const response = yield* link.machine.server.answer(web);
          return HttpClientResponse.fromWeb(request, response);
        }),
      ),
    ),
  );
};

const startServer = (machine: Machine) =>
  Effect.gen(function* () {
    const layerBase = Layer.mergeAll(
      BudgetPauses.layer.pipe(Layer.provideMerge(BudgetFigures.layer)),
      BudgetMessages.layer,
      Layer.succeed(BudgetCounting.BudgetCounting, countingOf(machine)),
      Layer.effect(
        AppKeys.AppKeys,
        Effect.map(AppKeys.AppKeys, (none) => ({
          ...none,
          setLimits: (threadId: ThreadId, limits: AppKeys.AppKeyLimits) =>
            Effect.sync(() => {
              machine.appLimits.set(threadId, limits);
            }),
        })),
      ).pipe(Layer.provide(AppKeys.layerNone)),
      layerNetwork(machine),
    );
    const services = yield* Layer.build(
      Layer.mergeAll(BudgetLinesHere.layer, BudgetLinks.layer, BudgetAppKeys.layer).pipe(
        Layer.provideMerge(layerBase),
        Layer.fresh,
      ),
    );
    const built = yield* Effect.gen(function* () {
      const worker = yield* ThreadBudgetWorker.make;
      const budgets = yield* ThreadBudgetsLive.make.pipe(
        Effect.provideService(ThreadBudgetWorker.ThreadBudgetWorker, worker),
      );
      const moves = yield* BudgetMoves.make.pipe(
        Effect.provideService(ThreadBudgets.ThreadBudgets, budgets),
      );
      return { worker, budgets, moves };
    }).pipe(Effect.provideContext(services));
    const route = yield* HttpRouter.toHttpEffect(BudgetLinesHttp.layer);
    const { drain } = Context.get(services, BudgetLinks.BudgetLinks);
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const settings = yield* ServerSettings.ServerSettingsService;
    const here = Context.get(services, BudgetLinesHere.BudgetLinesHere);
    const server: Server = {
      budgets: built.budgets,
      moves: built.moves,
      here,
      look: built.worker.refresh.pipe(Effect.andThen(drain)),
      lookBeforeTurn: built.worker.lookBeforeTurns([]),
      answer: (request: Request) =>
        route.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
          Effect.provideService(EnvironmentAuth.EnvironmentAuth, auth),
          Effect.provideService(ServerSettings.ServerSettingsService, settings),
          Effect.provideService(BudgetLinesHere.BudgetLinesHere, here),
          Effect.scoped,
          Effect.map((response) => HttpServerResponse.toWeb(response)),
          Effect.orDie,
        ),
    };
    return server;
  });

const serverOf = ({ server }: Machine) => {
  if (server === null) throw new Error("This machine is off.");
  return server;
};

const start = (machine: Machine) =>
  on(machine, startServer(machine)).pipe(
    Effect.map((server) => {
      machine.server = server;
    }),
  );

const look = (...machines: ReadonlyArray<Machine>) =>
  Effect.forEach(
    machines,
    (machine) =>
      serverOf(machine).look.pipe(
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn" || logLevel === "Error") machine.complaints.push(message);
            }),
          ]),
        ),
        Effect.andThen(Effect.sync(() => assert.deepEqual(machine.complaints, []))),
      ),
    { discard: true },
  );

const pair = (
  from: Machine,
  to: Machine,
  options: { readonly isNamed?: boolean; readonly claims?: EnvironmentId } = {},
) =>
  Effect.gen(function* () {
    const auth = Context.get(to.context, EnvironmentAuth.EnvironmentAuth);
    const { sessionId, token } = yield* auth.issueMcpClientSession({
      label: from.id,
      access: "full-access",
      peerLink: true,
      client: { deviceType: "bot" },
      ...(options.isNamed !== false && { peerEnvironmentId: options.claims ?? from.id }),
      previousLinkToken: from.links.get(to.id)?.token,
    });
    const link: Link = { machine: to, sessionId, token, incarnation: sessionId };
    from.links.set(to.id, link);
    return link;
  });

const revoke = ({ machine, sessionId }: Link) =>
  Context.get(machine.context, EnvironmentAuth.EnvironmentAuth).revokeSession(sessionId);

const twoMachines = Effect.gen(function* () {
  const laptop = yield* makeMachine("laptop");
  const box = yield* makeMachine("box");
  yield* start(laptop);
  yield* start(box);
  const link = yield* pair(laptop, box);
  return { laptop, box, link };
});

const threadOf = (machine: Machine, threadId: ThreadId) =>
  on(
    machine,
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return (yield* projections.getThreadRecords(threadId, [])).thread;
    }),
  );

const patchThread = (
  machine: Machine,
  threadId: ThreadId,
  patch: Partial<OrchestrationV2AppThread>,
) =>
  Effect.gen(function* () {
    const thread = yield* threadOf(machine, threadId);
    const occurredAt = yield* DateTime.now;
    yield* on(
      machine,
      Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
        projections.apply({
          id: EventId.make(`event:${threadId}:${Object.keys(patch).join()}`),
          type: "thread.metadata-updated",
          threadId,
          occurredAt,
          payload: { ...thread, ...patch },
        }),
      ),
    );
  });

const setRun = (machine: Machine, threadId: ThreadId, status: OrchestrationV2Run["status"]) =>
  on(
    machine,
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { runs, providerThreads } = yield* projections.getThreadRecords(threadId, [
        "runs",
        "providerThreads",
      ]);
      const run = runs.at(-1)!;
      const now = yield* DateTime.now;
      const sessionId = ProviderSessionId.make(`session:${threadId}`);
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      if (!(yield* sessions.isLive(sessionId)))
        yield* sessions.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
      const base = { threadId, occurredAt: now, runId: run.id };
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${run.id}:session`),
        type: "provider-session.attached",
        payload: sessionOf(sessionId, now),
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${run.id}:provider-thread`),
        type: "provider-thread.updated",
        payload: {
          ...providerThreads.find(({ id }) => id === run.providerThreadId)!,
          providerSessionId: sessionId,
        },
      });
      const isRunning = status === "running";
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${run.id}:turn:${status}`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`turn:${run.id}`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: run.ordinal,
          status: isRunning ? "running" : "completed",
          startedAt: now,
          completedAt: isRunning ? null : now,
        },
      });
      yield* projections.apply({
        ...base,
        id: EventId.make(`event:${run.id}:${status}`),
        type: "run.updated",
        payload: { ...run, status, startedAt: now, completedAt: isRunning ? null : now },
      });
    }),
  );

const newThread = (
  machine: Machine,
  name: string,
  {
    linkedSender,
    senderThreadId,
    ...origin
  }: Pick<OrchestrationV2AppThread, "linkOrigin" | "delegatedFrom"> & {
    readonly linkedSender?: OrchestrationV2LinkedSender;
    readonly senderThreadId?: ThreadId;
  } = {},
) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(name);
    const orchestrator = Context.get(machine.context, Orchestrator.OrchestratorV2);
    const isByAgent = origin.linkOrigin !== undefined || senderThreadId !== undefined;
    const by = {
      createdBy: isByAgent ? ("agent" as const) : ("user" as const),
      creationSource: isByAgent ? ("mcp" as const) : ("web" as const),
    };
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${name}`),
      threadId,
      projectId,
      title: name,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      ...by,
      ...origin,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${name}`),
      threadId,
      messageId: MessageId.make(`message:${name}`),
      text: "work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...by,
      ...(linkedSender && { linkedSender }),
      ...(senderThreadId && { senderThreadId }),
    });
    yield* setRun(machine, threadId, "running");
    return threadId;
  });

const recordRemoteTask = (
  from: Machine,
  parentId: ThreadId,
  there: { readonly machine: Machine; readonly threadId: ThreadId; readonly title: string },
) =>
  on(
    from,
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { runs } = yield* projections.getThreadRecords(parentId, ["runs"]);
      const run = runs.at(-1)!;
      const now = yield* DateTime.now;
      const { machine, threadId, title } = there;
      yield* projections.apply({
        id: EventId.make(`event:task:${threadId}`),
        type: "subagent.updated",
        threadId: parentId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: NodeId.make(`task:${threadId}`),
          threadId: parentId,
          runId: run.id,
          parentNodeId: run.rootNodeId!,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: null,
          childThreadId: null,
          remoteChild: { environmentId: machine.id, threadId, label: machine.id, title },
          nativeTaskRef: null,
          prompt: "work",
          title,
          model: modelSelection.model,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });
    }),
  );

const delegate = (from: Machine, parentId: ThreadId, { machine, sessionId }: Link, name: string) =>
  Effect.gen(function* () {
    const threadId = yield* newThread(machine, name, {
      linkOrigin: { sessionId, label: from.id, access: "full-access" },
      delegatedFrom: { environmentId: from.id, threadId: parentId, title: parentId },
    });
    from.remotes.push({ under: parentId, at: machine, id: threadId });
    yield* recordRemoteTask(from, parentId, { machine, threadId, title: name });
    return threadId;
  });

const launchThere = (
  from: Machine,
  launcher: ThreadId,
  { machine, sessionId }: Link,
  name: string,
) =>
  Effect.gen(function* () {
    const { record } = yield* on(from, RemoteSenders.make);
    yield* record(machine.id, launcher);
    const threadId = yield* newThread(machine, name, {
      linkOrigin: { sessionId, label: from.id, access: "full-access" },
      linkedSender: { environmentId: from.id, threadId: launcher, title: launcher },
    });
    from.remotes.push({ under: launcher, at: machine, id: threadId });
    return threadId;
  });

const spend = (machine: Machine, threadId: ThreadId, usd: number) =>
  DateTime.now.pipe(
    Effect.map((now) => {
      machine.costs.push({ threadId, usd, atMs: now.epochMilliseconds });
    }),
  );

const give = (machine: Machine, threadId: ThreadId, usd: number) =>
  serverOf(machine).budgets.set({ type: "user" }, { threadId, usd, hard: true });

const letGoOn = (machine: Machine, threadId: ThreadId, usd: number) =>
  Effect.gen(function* () {
    const { budget } = yield* threadOf(machine, threadId);
    yield* serverOf(machine).budgets.goOn(
      { type: "user" },
      { threadId, budgetId: budget!.id, usd },
    );
  });

const isStopped = (machine: Machine, threadId: ThreadId) =>
  threadOf(machine, threadId).pipe(Effect.map((thread) => pauseOf(thread) !== null));

const lineAbove = (machine: Machine, threadId: ThreadId) =>
  threadOf(machine, threadId).pipe(Effect.map(({ budgetsAbove }) => budgetsAbove?.[0]));

const heardBy = (machine: Machine, threadId: ThreadId) =>
  on(
    machine,
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
      return messages.flatMap(({ notification }) =>
        notification?.summary.endsWith("is late") ? [notification.summary] : [],
      );
    }),
  );

const stoppedWhileCutOff = Effect.gen(function* () {
  const { laptop, box, link } = yield* twoMachines;
  const top = yield* newThread(laptop, "top");
  const child = yield* delegate(laptop, top, link, "child");
  yield* give(laptop, top, 100);
  yield* spend(laptop, top, 60);
  yield* look(laptop, box);
  box.isReachable = false;
  yield* spend(box, child, 41);
  yield* look(box);
  assert.isTrue(yield* isStopped(box, child));
  return { laptop, box, link, top, child };
});

const stoppedThreadsOn = Effect.fnUntraced(function* (machine: Machine, link: Link) {
  const auth = Context.get(machine.context, EnvironmentAuth.EnvironmentAuth);
  const shown = (yield* auth.listSessions()).find(({ sessionId }) => sessionId === link.sessionId);
  assert.isDefined(shown);
  return shown?.stoppedThreads;
});

describe("a budget over an agent on a linked machine", () => {
  it.effect("stops it at what is left while cut off, and lets it go on once the link is back", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* give(laptop, top, 100);
      yield* spend(laptop, top, 60);
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 40);

      box.isReachable = false;
      yield* spend(box, child, 39);
      yield* look(box, laptop);
      assert.isFalse(yield* isStopped(box, child));
      yield* spend(box, child, 2);
      yield* look(box, laptop);
      assert.isTrue(yield* isStopped(box, child));
      assert.isFalse(yield* isStopped(laptop, top));

      yield* start(box);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, child));

      box.isReachable = true;
      yield* look(laptop);
      assert.isTrue(yield* isStopped(laptop, top));
      yield* letGoOn(laptop, top, 150);
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 90);
      assert.isFalse(yield* isStopped(box, child));
      assert.isFalse(yield* isStopped(laptop, top));
    }).pipe(Effect.scoped),
  );

  it.effect("says on this machine's clock when the budget over it was due", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, dueAt: DateTime.add(yield* DateTime.now, { minutes: 20 }) },
      );
      yield* look(laptop, box);
      yield* TestClock.adjust("21 minutes");
      yield* look(box);
      assert.isTrue(yield* isStopped(box, child));
      const { turnItems } = yield* Context.get(
        box.context,
        ProjectionStore.ProjectionStoreV2,
      ).getThreadRecords(child, ["turnItems"]);
      const notice = turnItems.find((item) => item.type === "system_notice");
      assert.equal(
        notice?.type === "system_notice" && notice.message,
        'Stopped with "environment-laptop": it was due 7:20 PM America/New_York.',
      );
    }).pipe(Effect.scoped),
  );

  it.effect("says all that holds it there, and what is left of that after a raise", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const dueAt = DateTime.add(yield* DateTime.now, { minutes: 20 });
      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, usd: 100, dueAt, hard: true },
      );
      yield* look(laptop, box);
      yield* spend(box, child, 101);
      yield* TestClock.adjust("21 minutes");
      yield* look(box);
      assert.include(
        pausedByBudget(yield* threadOf(box, child), []),
        "a budget above it is used up and a due date above it has passed",
      );

      yield* serverOf(laptop).budgets.set({ type: "user" }, { threadId: top, usd: 500 });
      yield* look(laptop, box);
      assert.include(
        pausedByBudget(yield* threadOf(box, child), []),
        "paused because a due date above it has passed.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("sends again when what is left moves by 10%, and until it is confirmed", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      box.isReachable = false;
      yield* give(laptop, top, 100);
      yield* look(laptop);
      assert.isUndefined(yield* lineAbove(box, child));

      box.isReachable = true;
      yield* look(laptop);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 100);
      yield* spend(laptop, top, 5);
      yield* look(laptop);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 100);
      const { probes, sets } = box;
      const sent = sets.length;
      yield* look(laptop, laptop);
      assert.deepEqual([box.probes, sets.length], [probes, sent]);
      yield* spend(laptop, top, 5);
      yield* look(laptop);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 90);
      yield* give(laptop, top, 99);
      yield* look(laptop);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 89);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a launched thread stopped when the thread that launched it is deleted", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const launched = yield* newThread(box, "launched", { senderThreadId: child });
      yield* give(laptop, top, 100);
      yield* spend(box, child, 101);
      yield* look(laptop, box);
      assert.isTrue(yield* isStopped(box, launched));

      yield* Context.get(box.context, Orchestrator.OrchestratorV2).dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:child"),
        threadId: child,
      });
      yield* look(box);
      assert.isTrue(yield* isStopped(box, launched));
      assert.equal(yield* stoppedThreadsOn(box, link), 1);

      box.isReachable = true;
      yield* look(laptop, box);
      assert.isTrue(yield* isStopped(box, launched));
      yield* letGoOn(laptop, top, 200);
      yield* look(laptop, box);
      assert.isFalse(yield* isStopped(box, launched));

      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, usd: null, dueAt: null },
      );
      yield* look(laptop, box);
      assert.isUndefined(yield* lineAbove(box, child));
    }).pipe(Effect.scoped),
  );

  it.effect("ends its line when the budget is taken away", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* give(laptop, top, 100);
      yield* spend(box, child, 100);
      yield* look(laptop, box);
      assert.isTrue(yield* isStopped(box, child));
      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, usd: null, dueAt: null },
      );
      yield* look(laptop, box);
      assert.isUndefined(yield* lineAbove(box, child));
      assert.isFalse(yield* isStopped(box, child));
    }).pipe(Effect.scoped),
  );

  it.effect("stays stopped when its link runs out, until the user removes that link", () =>
    Effect.gen(function* () {
      const { laptop, box, link, child } = yield* stoppedWhileCutOff;
      yield* TestClock.adjust("60 days");
      yield* start(box);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, child));
      assert.equal(yield* stoppedThreadsOn(box, link), 1);
      const pauses = Context.get(box.context, ThreadPauseService.ThreadPauseService);
      yield* pauses.add(child, {
        type: "load",
        id: "load:1",
        at: DateTime.formatIso(yield* DateTime.now),
        reason: { rule: "cpu", value: 99, threshold: 90, shareOfLoad: 1 },
        containersPaused: [],
      });
      yield* look(box);
      assert.isUndefined(yield* stoppedThreadsOn(box, link));
      yield* pauses.drop(child, "load:1");
      yield* look(box);
      assert.equal(yield* stoppedThreadsOn(box, link), 1);

      laptop.links.clear();
      yield* revoke(link);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, child));
      yield* TestClock.adjust("2 minutes");
      yield* look(box);
      assert.isFalse(yield* isStopped(box, child));
      assert.isUndefined(yield* lineAbove(box, child));
    }).pipe(Effect.scoped),
  );

  it.effect("never runs between two pairings, and takes the new link's set in one step", () =>
    Effect.gen(function* () {
      const { laptop, box, link, top, child } = yield* stoppedWhileCutOff;
      const again = yield* pair(laptop, box);
      yield* revoke(link);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, child));

      box.isReachable = true;
      yield* look(laptop, box);
      assert.isTrue(yield* isStopped(box, child));
      assert.equal((yield* lineAbove(box, child))?.linkSessionId, again.sessionId);
      yield* TestClock.adjust("5 minutes");
      yield* look(box);
      assert.isTrue(yield* isStopped(box, child));

      yield* letGoOn(laptop, top, 200);
      yield* look(laptop, box);
      assert.isFalse(yield* isStopped(box, child));
      assert.lengthOf((yield* threadOf(box, child)).budgetsAbove ?? [], 1);
    }).pipe(Effect.scoped),
  );

  it.effect("a link revoked before the new pairing hands nothing over, and its threads go on", () =>
    Effect.gen(function* () {
      const { laptop, box, link, child } = yield* stoppedWhileCutOff;
      yield* revoke(link);
      yield* pair(laptop, box);
      box.isReachable = true;
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, child))?.linkSessionId, link.sessionId);
      yield* TestClock.adjust("2 minutes");
      yield* look(box);
      assert.isUndefined(yield* lineAbove(box, child));
      assert.isFalse(yield* isStopped(box, child));
    }).pipe(Effect.scoped),
  );

  it.effect("pairing again takes the threads along, also when the old link was never ended", () =>
    Effect.gen(function* () {
      const { laptop, box, top, child } = yield* stoppedWhileCutOff;
      const again = yield* pair(laptop, box);
      const third = yield* pair(laptop, box);
      box.isReachable = true;
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, child))?.linkSessionId, third.sessionId);
      assert.lengthOf((yield* threadOf(box, child)).budgetsAbove ?? [], 1);
      assert.notEqual(again.sessionId, third.sessionId);
      yield* letGoOn(laptop, top, 200);
      yield* look(laptop, box);
      assert.isFalse(yield* isStopped(box, child));
    }).pipe(Effect.scoped),
  );

  it.effect("a manager sets a date and hears it is late over the link that replaced its own", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const again = yield* pair(laptop, box);
      yield* revoke(link);
      yield* serverOf(box).budgets.set(
        {
          type: "agent",
          environmentId: laptop.id,
          threadId: top,
          linkSessionId: again.sessionId,
        },
        { threadId: child, dueAt: DateTime.add(yield* DateTime.now, { minutes: 20 }) },
      );
      yield* TestClock.adjust("21 minutes");
      yield* look(box, laptop);
      yield* look(box, laptop);
      assert.lengthOf(yield* heardBy(laptop, top), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("takes no line for a thread of another link, live or run out", () =>
    Effect.gen(function* () {
      const { laptop, box, link, top, child } = yield* stoppedWhileCutOff;
      const other = yield* makeMachine("other");
      yield* start(other);
      const own = yield* lineAbove(box, child);
      const asLaptop: ThreadBudgetLine = {
        id: own!.id,
        from: { environmentId: laptop.id, threadId: top },
        title: "top",
        startedAt: own!.startedAt,
        stopUsd: 1_000_000,
        dueAt: null,
        threadIds: [child],
      };
      const sends = (sessionId: AuthSessionId, lines: ReadonlyArray<ThreadBudgetLine>) =>
        serverOf(box).here.take(sessionId, { revision: 9, lines });

      const isHeldAsBefore = Effect.gen(function* () {
        yield* look(box);
        assert.deepEqual(yield* lineAbove(box, child), own);
        assert.isTrue(yield* isStopped(box, child));
      });
      const named = yield* pair(other, box, { claims: laptop.id });
      const unnamed = yield* pair(other, box, { isNamed: false });
      for (const { sessionId } of [named, unnamed]) {
        const answer = yield* sends(sessionId, [asLaptop]);
        assert.deepEqual(answer.refusedThreadIds, [child]);
        yield* sends(sessionId, []);
        yield* isHeldAsBefore;
      }

      yield* TestClock.adjust("29 days");
      const later = yield* pair(other, box, { claims: laptop.id });
      yield* TestClock.adjust("2 days");
      assert.deepEqual((yield* sends(later.sessionId, [asLaptop])).refusedThreadIds, [child]);
      yield* isHeldAsBefore;

      const back = yield* pair(laptop, box);
      assert.deepEqual((yield* sends(back.sessionId, [asLaptop])).refusedThreadIds, []);
      yield* look(box);
      assert.isFalse(yield* isStopped(box, child));
      assert.notEqual(back.sessionId, link.sessionId);
    }).pipe(Effect.scoped),
  );

  it.effect("goes on after a raise when its agents delegate back to where the budget is", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const back = yield* pair(box, laptop);
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const returned = yield* delegate(box, child, back, "returned");
      const far = yield* delegate(laptop, returned, link, "far");
      const agents = [
        [box, child],
        [laptop, returned],
        [box, far],
      ] as const;
      const round = look(laptop, box, laptop, box, laptop);
      const areStopped = Effect.forEach(agents, ([machine, id]) => isStopped(machine, id));

      yield* give(laptop, top, 100);
      yield* spend(laptop, top, 101);
      yield* round;
      assert.deepEqual(yield* areStopped, [true, true, true]);
      yield* letGoOn(laptop, top, 500);
      yield* round;
      assert.deepEqual(yield* areStopped, [false, false, false]);
      yield* spend(box, far, 400);
      yield* round;
      assert.deepEqual(yield* areStopped, [true, true, true]);

      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, usd: null, dueAt: null },
      );
      yield* round;
      assert.deepEqual(yield* areStopped, [false, false, false]);
      for (const [machine, id] of agents) assert.isUndefined(yield* lineAbove(machine, id));
    }).pipe(Effect.scoped),
  );

  it.effect("goes on after a raise when two other machines delegate to each other", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const third = yield* makeMachine("third");
      yield* start(third);
      const there = yield* pair(box, third);
      const back = yield* pair(third, box);
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const onThird = yield* delegate(box, child, there, "on-third");
      const returned = yield* delegate(third, onThird, back, "returned");
      const again = yield* delegate(box, returned, there, "again");
      const agents = [
        [box, child],
        [third, onThird],
        [box, returned],
        [third, again],
      ] as const;
      const round = look(laptop, box, third, box, third, box);
      const areStopped = Effect.forEach(agents, ([machine, id]) => isStopped(machine, id));

      yield* give(laptop, top, 100);
      yield* spend(laptop, top, 101);
      yield* round;
      assert.deepEqual(yield* areStopped, [true, true, true, true]);
      yield* letGoOn(laptop, top, 500);
      yield* round;
      assert.deepEqual(yield* areStopped, [false, false, false, false]);

      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, usd: null, dueAt: null },
      );
      yield* round;
      yield* round;
      for (const [machine, id] of agents) assert.isUndefined(yield* lineAbove(machine, id));
    }).pipe(Effect.scoped),
  );

  it.effect("hears of a raise after a restart, also while that machine doesn't count", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* give(laptop, top, 100);
      yield* spend(box, child, 101);
      yield* look(laptop, box);
      assert.isTrue(yield* isStopped(box, child));

      box.isCounting = false;
      yield* start(laptop);
      const uncounted = yield* newThread(laptop, "uncounted");
      const unknown = yield* delegate(laptop, uncounted, link, "unknown");
      const dueAt = DateTime.add(yield* DateTime.now, { minutes: 20 });
      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: uncounted, usd: 50, dueAt, hard: true },
      );
      yield* letGoOn(laptop, top, 500);
      yield* look(laptop, box);
      assert.isFalse(yield* isStopped(box, child));
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 500);
      assert.deepInclude(yield* lineAbove(box, unknown), { stopUsd: null, dueAt });

      box.isCounting = true;
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, unknown))?.stopUsd, 50);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps its stop when the server above restarts and a machine under it is off", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const third = yield* makeMachine("third");
      yield* start(third);
      const there = yield* pair(box, third);
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const onThird = yield* delegate(box, child, there, "on-third");
      yield* give(laptop, top, 100);
      yield* spend(box, child, 50);
      yield* spend(third, onThird, 10);
      yield* look(laptop, box, laptop);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 100);

      third.isReachable = false;
      yield* start(laptop);
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, child))?.stopUsd, 100);
    }).pipe(Effect.scoped),
  );

  it.effect("only a link's session reaches the route", () =>
    Effect.gen(function* () {
      const { box, link } = yield* twoMachines;
      const auth = Context.get(box.context, EnvironmentAuth.EnvironmentAuth);
      const client = yield* auth.issueMcpClientSession({
        label: "an outside agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const browser = yield* auth.issueSession({});
      const statusFor = (token: string, headers: Record<string, string> = {}) =>
        serverOf(box)
          .answer(
            new Request(`${urlOf(box)}/api/links/budgets`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                ...headers,
              },
              body: JSON.stringify({ revision: 1, lines: [] }),
            }),
          )
          .pipe(Effect.map(({ status }) => status));
      assert.equal(yield* statusFor(link.token), 200);
      assert.equal(yield* statusFor(client.token), 403);
      assert.equal(yield* statusFor(browser.token), 401);
      assert.equal(yield* statusFor(link.token, { origin: "https://example.com" }), 403);
    }).pipe(Effect.scoped),
  );

  it.effect("stops threads one by one on a machine too old to hold a line, once per spend", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      box.holdsBudgets = false;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* give(laptop, top, 100);
      yield* spend(box, child, 99);
      yield* look(laptop);
      assert.deepEqual(box.interrupted, []);
      yield* spend(box, child, 1);
      yield* look(laptop);
      yield* look(laptop);
      assert.deepEqual(box.interrupted, [child]);
      assert.deepEqual(box.sets, []);
      yield* spend(box, child, 3);
      yield* look(laptop);
      assert.deepEqual(box.interrupted, [child, child]);
    }).pipe(Effect.scoped),
  );

  it.effect("a thread launched over a link answers to its launcher, and to nobody else there", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const other = yield* makeMachine("other");
      const otherLink = yield* pair(other, box);
      const launcher = yield* newThread(laptop, "launcher");
      const neighbour = yield* newThread(laptop, "neighbour");
      const launched = yield* newThread(box, "launched", {
        linkOrigin: { sessionId: link.sessionId, label: laptop.id, access: "full-access" },
        linkedSender: { environmentId: laptop.id, threadId: launcher, title: "launcher" },
      });
      const setBy = (from: Machine, sessionId: AuthSessionId, threadId: ThreadId, usd: number) =>
        serverOf(box).budgets.set(
          { type: "agent", environmentId: from.id, threadId, linkSessionId: sessionId },
          { threadId: launched, usd },
        );
      yield* setBy(laptop, link.sessionId, launcher, 10);
      yield* setBy(laptop, link.sessionId, launcher, 20);
      for (const refused of [
        setBy(laptop, link.sessionId, neighbour, 30),
        setBy(laptop, otherLink.sessionId, launcher, 30),
        setBy(other, otherLink.sessionId, launcher, 30),
        serverOf(box).budgets.set(
          { type: "agent", threadId: launched },
          { threadId: launched, usd: 30 },
        ),
      ])
        assert.equal((yield* Effect.flip(refused)).reason, "notAllowed");
      assert.equal((yield* threadOf(box, launched)).budget?.usd, 20);
    }).pipe(Effect.scoped),
  );

  it.effect("stops a thread launched there, also while that machine is slow to count", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const launched = yield* launchThere(laptop, top, link, "launched");
      const answered = yield* newThread(box, "answered", {
        linkOrigin: { sessionId: link.sessionId, label: laptop.id, access: "full-access" },
      });
      yield* give(laptop, top, 100);
      yield* spend(laptop, top, 50);
      yield* spend(box, launched, 10);
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, launched))?.stopUsd, 50);
      assert.isUndefined(yield* lineAbove(box, answered));

      box.isCounting = false;
      yield* spend(laptop, top, 20);
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, launched))?.stopUsd, 30);
      yield* spend(box, launched, 21);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, launched));

      box.isCounting = true;
      yield* letGoOn(laptop, top, 200);
      yield* look(laptop, box);
      assert.isFalse(yield* isStopped(box, launched));
    }).pipe(Effect.scoped),
  );

  it.effect("wakes only a launcher that did write to that machine when its thread is late", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const neighbour = yield* newThread(laptop, "neighbour");
      const launched = yield* launchThere(laptop, top, link, "launched");
      const claimed = yield* newThread(box, "claimed", {
        linkOrigin: { sessionId: link.sessionId, label: laptop.id, access: "full-access" },
        linkedSender: { environmentId: laptop.id, threadId: neighbour, title: "neighbour" },
      });
      const dueAt = DateTime.add(yield* DateTime.now, { minutes: 20 });
      for (const threadId of [launched, claimed])
        yield* serverOf(box).budgets.set({ type: "user" }, { threadId, dueAt });
      yield* look(box, laptop);
      yield* TestClock.adjust("21 minutes");
      yield* look(box, laptop);
      yield* look(box, laptop);
      assert.lengthOf(yield* heardBy(laptop, top), 1);
      assert.lengthOf(yield* heardBy(laptop, neighbour), 0);
      assert.isFalse(yield* isStopped(box, launched));
    }).pipe(Effect.scoped),
  );

  it.effect("wakes the manager over the link when its agent is late, and the agent goes on", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* serverOf(box).budgets.set(
        { type: "user" },
        {
          threadId: child,
          dueAt: DateTime.add(yield* DateTime.now, { minutes: 20 }),
        },
      );
      yield* look(box, laptop);
      yield* TestClock.adjust("21 minutes");
      yield* look(box, laptop);
      yield* look(box, laptop);
      const heard = yield* heardBy(laptop, top);
      assert.lengthOf(heard, 1);
      assert.include(heard[0], "child");
      assert.isFalse(yield* isStopped(box, child));
      assert.isUndefined((yield* threadOf(box, child)).budget?.alerts);
    }).pipe(Effect.scoped),
  );
});

describe("app keys", () => {
  it.effect.each([
    { of: "an amount", stop: { usd: 100, hard: true }, spent: 100, to: { usd: 125 } },
    { of: "a date", stop: { inMinutes: 20 }, spent: 0, to: { inMinutes: 60 } },
  ])("are open again before the first turn after Let it go on: $of", ({ stop, spent, to }) =>
    Effect.gen(function* () {
      const { laptop } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const start = yield* DateTime.now;
      const stopOf = ({ inMinutes, ...rest }: { inMinutes?: number; usd?: number }) => ({
        ...rest,
        ...(inMinutes !== undefined && { dueAt: DateTime.add(start, { minutes: inMinutes }) }),
      });
      yield* serverOf(laptop).budgets.set({ type: "user" }, { threadId: top, ...stopOf(stop) });
      yield* spend(laptop, top, spent);
      yield* TestClock.adjust("21 minutes");
      yield* look(laptop);
      assert.isTrue(yield* isStopped(laptop, top));
      const isOpen = Effect.map(DateTime.now, (now) => {
        const { stopUsd, stopAt } = laptop.appLimits.get(top)!;
        return (
          (stopUsd === null || stopUsd > 0) &&
          (stopAt === null || DateTime.isGreaterThan(stopAt, now))
        );
      });
      assert.isFalse(yield* isOpen);

      const { budget } = yield* threadOf(laptop, top);
      yield* writeBudgetWith(Context.get(laptop.context, Orchestrator.OrchestratorV2))(
        top,
        budget!,
        { ...budget!, ...stopOf(to) },
      );
      yield* serverOf(laptop).lookBeforeTurn;
      assert.isTrue(yield* isOpen);
    }).pipe(Effect.scoped),
  );

  it.effect("are set before a turn without counting under a linked budget again", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      yield* give(laptop, top, 100);
      yield* spend(box, child, 5);
      yield* look(laptop, box);
      assert.equal(box.appLimits.get(child)?.stopUsd, 95);

      yield* spend(box, child, 30);
      yield* serverOf(box).lookBeforeTurn;
      assert.equal(box.appLimits.get(child)?.stopUsd, 95);
      yield* look(box);
      assert.equal(box.appLimits.get(child)?.stopUsd, 65);
    }).pipe(Effect.scoped),
  );

  it.effect("get the smallest of what is left above them, and no cap once no budget is", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* delegate(laptop, top, link, "child");
      const dueAt = DateTime.add(yield* DateTime.now, { minutes: 20 });
      yield* serverOf(laptop).budgets.set(
        { type: "user" },
        { threadId: top, usd: 100, dueAt, hard: true },
      );
      yield* spend(laptop, top, 60);
      yield* look(laptop, box);
      assert.deepInclude(laptop.appLimits.get(top), { stopUsd: 40, stopAt: dueAt });
      assert.deepInclude(box.appLimits.get(child), { stopUsd: 40, stopAt: dueAt });

      yield* give(box, child, 30);
      yield* spend(box, child, 10);
      yield* look(box);
      assert.equal(box.appLimits.get(child)?.stopUsd, 20);

      for (const [machine, threadId] of [
        [box, child],
        [laptop, top],
      ] as const)
        yield* serverOf(machine).budgets.set(
          { type: "user" },
          { threadId, usd: null, dueAt: null },
        );
      yield* look(laptop, box);
      for (const limits of [laptop.appLimits.get(top), box.appLimits.get(child)])
        assert.deepEqual(limits, { stopUsd: null, stopAt: null });
    }).pipe(Effect.scoped),
  );
});

const moveTo = (from: Machine, { machine: to, sessionId }: Link, threadId: ThreadId) =>
  Effect.gen(function* () {
    const { title } = yield* threadOf(from, threadId);
    const luggage = yield* serverOf(from).moves.pack(threadId);
    const input = {
      source: { environmentId: from.id, threadId, handoffId: `move:${threadId}` },
      projectId,
      title,
      modelSelection,
      messages: [],
      runtimeMode: "full-access",
      interactionMode: "default",
      linkOrigin: { sessionId, label: from.id, access: "full-access" },
      ...luggage,
    } as const satisfies OrchestratorMcpThreadImportInput & Record<string, unknown>;
    const imports = Context.get(to.context, ThreadImportService.ThreadImportService);
    const { threadId: movedId } = yield* imports.importThread(input);
    yield* serverOf(from).moves.leave(threadId);
    yield* patchThread(from, threadId, {
      handoff: {
        state: "departed",
        handoffId: `move:${threadId}`,
        environmentId: to.id,
        label: to.id,
        threadId: movedId,
      },
    });
    from.remotes.push({ under: threadId, at: to, id: movedId });
    return movedId;
  });

describe("a thread that moves to another machine", () => {
  it.effect("takes its budget along with what was used, and stops there at the same total", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      yield* give(laptop, top, 100);
      yield* spend(laptop, top, 60);
      const moved = yield* moveTo(laptop, link, top);
      assert.isNull((yield* threadOf(laptop, top)).budget);
      const { budget } = yield* threadOf(box, moved);
      assert.deepInclude(budget, { usd: 100, offsetUsd: 60, usedUsd: 60 });

      yield* spend(box, moved, 39);
      yield* look(box);
      assert.isFalse(yield* isStopped(box, moved));
      yield* spend(box, moved, 1);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, moved));
      assert.isDefined((yield* threadOf(box, moved)).budget?.alerts?.stopped);
      yield* letGoOn(box, moved, 150);
      yield* look(box);
      assert.isFalse(yield* isStopped(box, moved));
    }).pipe(Effect.scoped),
  );

  it.effect("stays under the budget of its manager, who hears when it is late", () =>
    Effect.gen(function* () {
      const { laptop, box, link } = yield* twoMachines;
      const top = yield* newThread(laptop, "top");
      const child = yield* newThread(laptop, "child");
      yield* patchThread(laptop, child, {
        lineage: {
          parentThreadId: top,
          relationshipToParent: "subagent",
          rootThreadId: top,
        },
      });
      laptop.managerOf.set(child, top);
      yield* give(laptop, top, 100);
      const dueAt = DateTime.add(yield* DateTime.now, { minutes: 20 });
      yield* serverOf(laptop).budgets.set({ type: "user" }, { threadId: child, dueAt });
      yield* spend(laptop, child, 60);
      const moved = yield* moveTo(laptop, link, child);
      yield* newRunOf(box, moved);
      yield* look(laptop, box);
      assert.equal((yield* lineAbove(box, moved))?.stopUsd, 40);

      yield* TestClock.adjust("21 minutes");
      yield* look(box, laptop);
      assert.isFalse(yield* isStopped(box, moved));
      assert.lengthOf(yield* heardBy(laptop, top), 1);

      yield* spend(box, moved, 40);
      yield* look(box);
      assert.isTrue(yield* isStopped(box, moved));
    }).pipe(Effect.scoped),
  );
});

const newRunOf = (machine: Machine, threadId: ThreadId) =>
  Effect.gen(function* () {
    yield* Context.get(machine.context, Orchestrator.OrchestratorV2).dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`continue:${threadId}`),
      threadId,
      messageId: MessageId.make(`continue:${threadId}`),
      text: "continue",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* setRun(machine, threadId, "running");
  });

const STEPS = ["spendHere", "spendThere", "cut", "mend", "restart", "purge", "wait"] as const;
type Step = (typeof STEPS)[number];

const stepsFrom = (seed: number): ReadonlyArray<Step> => {
  let state = seed;
  return Array.from({ length: 12 }, () => {
    state = (state * 48_271) % 2_147_483_647;
    return STEPS[state % STEPS.length]!;
  });
};

const usedNeverFalls = (steps: ReadonlyArray<Step>) =>
  Effect.gen(function* () {
    const { laptop, box, link } = yield* twoMachines;
    const top = yield* newThread(laptop, "top");
    const child = yield* delegate(laptop, top, link, "child");
    yield* give(laptop, top, 1_000_000);
    let known = { here: 0, there: 0 };
    for (const step of steps) {
      if (step === "spendHere") yield* spend(laptop, top, 70_000);
      if (step === "spendThere") yield* spend(box, child, 60_000);
      if (step === "cut") box.isReachable = false;
      if (step === "mend") box.isReachable = true;
      if (step === "purge") box.costs.length = 0;
      if (step === "wait") yield* TestClock.adjust("2 minutes");
      if (step === "restart") {
        yield* start(laptop);
        yield* start(box);
      }
      yield* look(laptop, box, laptop);
      const read = yield* serverOf(laptop).budgets.read(top);
      const tree = yield* on(
        box,
        Effect.flatMap(BudgetStore.BudgetStore, (store) => store.treeOf([child])),
      );
      const held = yield* serverOf(box).here.held(tree, yield* DateTime.now, "a new count");
      const now = { here: read.budget?.usedUsd ?? 0, there: held[0]?.usedUsd ?? 0 };
      assert.isAtLeast(now.here, known.here);
      if (step !== "restart") assert.isAtLeast(now.there, known.there);
      known = now;
    }
  });

describe("what is used", () => {
  it.effect.each([11, 23, 37, 41, 59, 67, 83, 97])(
    "never falls, whatever a machine loses or stops answering (seed %i)",
    (seed) => usedNeverFalls(stepsFrom(seed)).pipe(Effect.scoped),
  );
});
