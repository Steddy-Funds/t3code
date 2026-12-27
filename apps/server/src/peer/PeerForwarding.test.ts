import * as Identity from "../identity/index.ts";
import { at, clock, key } from "../identity/signing.testkit.ts";
import { buildSignedBytes, canonicalAnswerSha256 } from "@t3tools/shared/signedText";
import { signBytesWithOpenPgp } from "@t3tools/shared/signatureVerify.testkit";
import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthMcpClientAccess,
  CommandId,
  ComposerContextId,
  EnvironmentId,
  EventId,
  managedPolicyDeniedMessage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadPause,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  type SourceControlCloneRepositoryInput,
  ThreadBudgetError,
  ThreadBudgetId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { refuseStartWhileStopped } from "../budget/budgetRemoteStarts.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { startRefusal } from "../orchestration-v2/ThreadPause.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as ThreadBudgets from "../budget/ThreadBudgets.ts";
import { recordingBudgets } from "../mcp/toolkits/threadBudget/recordingBudgets.testkit.ts";
import * as UserClock from "../userClock/UserClock.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxStoppedThread = ThreadId.make("thread:box-stopped");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
  readonly forkKeys: ReadonlyArray<string | undefined>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
  forkKeys: [],
};

const stoppedByBudget: OrchestrationV2ThreadPause = {
  cutRunId: null,
  causes: [{ type: "budget", id: "budget:laptop", at: "2026-01-01T00:00:00.000Z" }],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        getShellSnapshot: () =>
          real
            .getShellSnapshot()
            .pipe(
              Effect.flatMap((snapshot) =>
                Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                  Effect.map((threads) => ({ ...snapshot, threads })),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
            forkKeys: [
              ...current.forkKeys,
              ...(command.type === "thread.fork" ? [command.gatewayKey] : []),
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) => {
          const projection = idleThreadProjection({
            ...liveThreadShell(input.threadId!, {
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
            }),
            projectId: input.projectId,
            title: input.title,
            modelSelection: input.modelSelection ?? {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5.4",
            },
          });
          return Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: {
                ...projection,
                thread: { ...projection.thread, gatewayKey: input.gatewayKey },
              },
              resumed: false,
            }),
          );
        },
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = (extraBoxEvents: ReadonlyArray<OrchestrationV2DomainEvent> = []) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:box"),
        aggregateKind: "project",
        aggregateId: boxProject,
        occurredAt: "2026-10-18T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: boxProject,
          title: "t3code",
          workspaceRoot: "/box/t3code",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const boxShell = {
        ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
        projectId: boxProject,
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("seed:thread:box"),
          type: "thread.created",
          threadId: boxThread,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            ...idleThreadProjection(boxShell).thread,
            tags: ["priority:high"],
            budget: {
              id: ThreadBudgetId.make("budget:box"),
              startedAt: DateTime.makeUnsafe(0),
              changedAt: DateTime.makeUnsafe(0),
              offsetUsd: 0,
              usd: null,
              dueAt: DateTime.makeUnsafe("2030-01-31T23:00:00Z"),
              hard: false,
              wentOnTo: {},
              usedUsd: 0,
              warnedPercent: { usd: 0, due: 0 },
              linked: [],
            },
          },
        },
        {
          id: EventId.make("seed:run:box"),
          type: "run.created",
          threadId: boxThread,
          runId: boxRun,
          occurredAt: DateTime.makeUnsafe(0),
          payload: makeRun(boxThread, "running"),
        },
        {
          id: EventId.make("seed:thread:box-stopped"),
          type: "thread.created",
          threadId: boxStoppedThread,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            ...idleThreadProjection({ ...boxShell, id: boxStoppedThread }).thread,
            pause: { ...stoppedByBudget, cutRunId: RunId.make("run:box-stopped") },
          },
        },
        ...extraBoxEvents,
      ];
      yield* eventSink.write({ events });
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

const layerKeysWith = (hasSpareKey: boolean, starters: Array<GatewayKeys.ThreadStarter> = []) =>
  Layer.effect(
    GatewayKeys.GatewayKeys,
    Effect.map(GatewayKeys.GatewayKeys, (keys) => ({
      ...keys,
      choiceOf: (_instanceId, name) =>
        Effect.succeed(
          name === "own" || !hasSpareKey
            ? { name: "own" }
            : { name, url: "https://gateway.example", key: Redacted.make("made-up-key") },
        ),
      nameForStart: (startedBy) =>
        Effect.sync(() => {
          starters.push(startedBy);
          return typeof startedBy === "object" &&
            ("spendsSpareTokens" in startedBy
              ? startedBy.spendsSpareTokens
              : startedBy.threadId === "thread:laptop-full")
            ? "spare"
            : "own";
        }),
    })),
  );

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  descriptor = box,
  keys: Layer.Layer<never> = Layer.empty,
  budgets = ThreadBudgets.layerNone,
  extraBoxEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [],
) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState(extraBoxEvents)),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
      McpHttpServer.layerThreadBudgetToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(budgets),
      Layer.provide(layerBoxSupport),
      Layer.provide(keys),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(descriptor, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-stopped"), { runtimeMode: "full-access" }),
        pause: stoppedByBudget,
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptopWith = Effect.fnUntraced(function* (keys: Layer.Layer<never>) {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerThreadBudgetToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    Layer.provide(UserClock.layerOf({ timeZone: "America/New_York", hour12: true })),
    Layer.provideMerge(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provideMerge(layerLaptopCore),
    Layer.provide(keys),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-forwarding-laptop-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
    sandbox?: Pick<McpInvocationContext.McpInvocationScope, "compute" | "machines">,
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf(caller, capabilities),
        ...sandbox,
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  const callAsClient = (name: string, args: Record<string, unknown>) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    roster: Context.get(here, Identity.IdentityRoster.IdentityRoster),
    quotes: Context.get(here, Identity.QuoteResolver.QuoteResolver),
    eventSink: Context.get(here, EventSink.EventSinkV2),
    threads: Context.get(here, ThreadManagement.ThreadManagementService),
    call,
    callAsClient,
  };
});

const makeLaptop = makeLaptopWith(Layer.empty);

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: expect.arrayContaining([
          expect.objectContaining({
            threadId: boxThread,
            runtimeMode: "auto",
            effectivePriority: "high",
          }),
        ]),
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                Identity.QuoteResolver.layer.pipe(
                  Layer.provide(Identity.Overrides.layer),
                  Layer.provide(Identity.layerBase),
                  Layer.provide(FetchHttpClient.layer),
                ),
              ),
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  ["and says nothing more", { spareTokens: true, hasSpareKey: true }, undefined],
  [
    "or says its T3 is too old",
    { spareTokens: false, hasSpareKey: true },
    "too old to start this on spare tokens",
  ],
  [
    "or says it has no usable key for them",
    { spareTokens: true, hasSpareKey: false },
    "The machine this thread runs on has no usable key for spare tokens",
  ],
] as const)(
  "starts on spare tokens there what a thread on spare tokens launches, %s",
  ([_says, { spareTokens, hasSpareKey }, word]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const startersThere: Array<GatewayKeys.ThreadStarter> = [];
        const b = yield* serveBox(
          seen,
          yield* Ref.make(""),
          descriptorOf("environment-box", "Box", { spareTokens }),
          layerKeysWith(hasSpareKey, startersThere),
        );
        const a = yield* makeLaptopWith(layerKeysWith(true));
        yield* linkTo(a.links, b, "full-access");
        const launch = (caller: string) =>
          a.call(caller, "t3_thread_launch", {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Work there",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            message: "Do the work.",
          });
        const spare = yield* launch("thread:laptop-full");
        const other = yield* launch("thread:laptop-plan");
        const forked = yield* a.call("thread:laptop-full", "t3_thread_transfer", {
          environmentId: box.environmentId,
          threadId: boxThread,
          action: "fork",
          sideChat: true,
        });
        expect(failureOf(forked)).toBeUndefined();
        const { launches, forkKeys } = yield* Ref.get(seen);
        expect(forkKeys).toEqual(["spare"]);
        expect(launches.map(({ gatewayKey }) => gatewayKey)).toEqual(["spare", undefined]);
        const nextOf = (result: McpSchema.CallToolResult) =>
          (result.structuredContent as { readonly next?: string }).next;
        if (word === undefined) expect(nextOf(spare)).toBeUndefined();
        else expect(nextOf(spare)).toContain(word);
        expect(nextOf(other)).toBeUndefined();
        startersThere.length = 0;
        for (const caller of ["thread:laptop-full", "thread:laptop-plan"])
          yield* a.call(caller, "orchestrator_capabilities", { environmentId: box.environmentId });
        expect(startersThere).toEqual([{ spendsSpareTokens: true }, { spendsSpareTokens: false }]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a due date refused there is named on the clock here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dueAbove = { title: "Box lead", dueAt: DateTime.makeUnsafe("2030-01-31T23:00:00Z") };
      const { layer } = recordingBudgets({
        refuse: () =>
          new ThreadBudgetError({
            reason: "dueAfterManager",
            detail:
              '"Box lead" above it is due 11:00 PM Europe/London, so this can\'t be due later.',
            dueAbove,
          }),
      });
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const descriptor = descriptorOf("environment-box", "Box", { threadBudgets: true });
      const b = yield* serveBox(seen, yield* Ref.make(""), descriptor, Layer.empty, layer);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const refused = yield* a.call("thread:laptop-full", "t3_thread_budget", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "set",
        remove: ["due"],
      });
      expect(failureOf(refused)).toEqual({
        _tag: "OrchestratorMcpFailure",
        code: "invalid_request",
        message:
          '"Box lead" above it is due Thu, Jan 31, 2030, 6:00 PM America/New_York, so this can\'t be due later.',
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.structuredContent).toMatchObject({
        thread: {
          effectivePriority: "high",
          budget: { dueAt: "Thu, Jan 31, 2030, 6:00 PM America/New_York" },
        },
      });
      expect(read.structuredContent).not.toHaveProperty("thread.pausedByBudget");
      const stoppedRead = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxStoppedThread,
      });
      expect(stoppedRead.structuredContent).toMatchObject({
        thread: {
          pausedByBudget: expect.stringContaining("paused because a budget above it is used up"),
        },
      });
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("starts nothing on a linked environment while a budget has the caller stopped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("full-access");
      const starts = [
        [
          "t3_thread_launch",
          { projectId: boxProject, title: "Start there", message: "Start there." },
        ],
        ["t3_thread_transfer", { threadId: boxThread, action: "fork" }],
      ] as const;
      for (const [name, args] of starts) {
        const refused = yield* a.call("thread:laptop-stopped", name, {
          environmentId: box.environmentId,
          ...args,
        });
        expect(failureOf(refused), name).toMatchObject({
          code: "invalid_request",
          message: startRefusal(stoppedByBudget),
        });
      }
      const send = {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Stop there.",
      };
      expect((yield* a.call("thread:laptop-stopped", "t3_thread_send", send)).isError).toBe(false);
      const { launches, forkKeys, sends } = yield* Ref.get(seen);
      expect([launches, forkKeys]).toEqual([[], []]);
      expect(sends).toHaveLength(1);

      const opening = yield* refuseStartWhileStopped(
        { pause: stoppedByBudget },
        "t3_thread_send",
        send,
        () => Effect.succeed({ recentRuns: [] }),
      ).pipe(Effect.flip);
      expect(opening.message).toBe(startRefusal(stoppedByBudget));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      const capabilities = (machines: ReadonlyArray<EnvironmentId>) =>
        a.call(
          "thread:laptop-full",
          "orchestrator_capabilities",
          { environmentId: box.environmentId },
          undefined,
          { compute: "bound_root", machines },
        );
      const confined = yield* capabilities([]);
      expect(confined.isError).toBe(true);
      expect(JSON.stringify(confined.content)).toContain("work in a sandbox");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* capabilities([box.environmentId])).isError).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a load schedule for a peer without load schedules, in either form", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      yield* Ref.set(b.bearers, []);

      const load = {
        type: "load",
        condition: { metric: "cpuPercent", op: ">=", threshold: 90, sustainSeconds: 60 },
      };
      const scheduleThere = (schedule: unknown) =>
        a.call("thread:laptop-full", "schedule_task", {
          environmentId: box.environmentId,
          projectId: boxProject,
          prompt: "Pause the benchmarks.",
          schedule,
        });
      for (const schedule of [load, JSON.stringify(load)]) {
        expect(failureOf(yield* scheduleThere(schedule))).toMatchObject({
          code: "invalid_request",
          message:
            "Box runs a T3 Code version without load schedules. Update it, or schedule the task here.",
        });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Other schedules still go to the same peer.
      const hourly = yield* scheduleThere({ type: "interval", everyMs: 3_600_000 });
      expect(failureOf(hourly)?.message ?? "").not.toContain("load schedules");
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("forwarding a valid quote that carries a nested not_found quote still succeeds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(
        seen,
        linkSession,
        descriptorOf("environment-box", "Box", { signedMessages: true }),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "auto");
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
      const now = DateTime.makeUnsafe("2026-12-25T10:00:00.000Z");
      const wrapperId = MessageId.make("msg:wrapper-with-nested-missing");
      const missingId = MessageId.make("msg:missing-nested");
      const callerThread = ThreadId.make("thread:laptop-full");
      yield* a.eventSink.write({
        commandId: CommandId.make("cmd:seed-wrapper"),
        events: [
          {
            id: EventId.make("evt:seed-wrapper"),
            type: "message.updated",
            threadId: callerThread,
            occurredAt: now,
            payload: {
              id: wrapperId,
              threadId: callerThread,
              createdBy: "user",
              creationSource: "web",
              runId: null,
              nodeId: null,
              role: "user",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              text: "Wrapper context [Quote](t3-context://v1/quote/quote_nested_missing)",
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    kind: "quote",
                    contextId: ComposerContextId.make("quote_nested_missing"),
                    label: "Quote",
                    request: { threadId: callerThread, messageId: missingId },
                    quote: {
                      found: "not_found",
                      claimed: {
                        environmentId: laptop.environmentId,
                        threadId: callerThread,
                        messageId: missingId,
                      },
                      text: "Quote cannot be found for message msg:missing-nested.",
                    },
                  },
                ],
              },
            },
          },
        ],
      });
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Please review this.",
        quotes: [{ messageId: wrapperId }],
        clientRequestId: "send-nested-missing",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const delivered = (yield* Ref.get(seen)).sends[0];
      expect(delivered?.text).toContain("Quote cannot be found for message msg:missing-nested.");
      expect(
        delivered?.context?.records.some(
          (r) => r.kind === "quote" && "quote" in r && r.quote?.found === "original",
        ),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "direct remote quote by reference reads real peer /mcp with nested quotes and verified answers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signer = yield* key("ash");
        yield* clock(13);
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const now = DateTime.makeUnsafe(at(13));
        const qId = MessageId.make("msg:box-q");
        const embeddedId = MessageId.make("msg:box-embedded");
        const quotedId = MessageId.make("msg:box-quoted");
        const embeddedText = "Approved staging window.";
        const questionText = "Can we roll out tonight?";
        const quotedText = "Yes, see [Quote](t3-context://v1/quote/quote_box_embedded)";
        const quotedStatement = {
          version: 1 as const,
          kind: "message" as const,
          signers: ["github:ash"],
          to: { environmentId: box.environmentId, threadId: boxThread },
          id: quotedId,
          date: at(13),
          files: [],
          answers: [{ id: qId, sha256: canonicalAnswerSha256(questionText) }],
        };
        const quotedArmored = (yield* Effect.promise(() =>
          signBytesWithOpenPgp(
            buildSignedBytes(quotedStatement, quotedText),
            signer.privateKey,
            at(13),
          ),
        )).trim();
        const extraBoxEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("evt:box-q-msg"),
            type: "message.updated",
            threadId: boxThread,
            occurredAt: now,
            payload: {
              id: qId,
              threadId: boxThread,
              createdBy: "agent",
              creationSource: "provider",
              runId: boxRun,
              nodeId: null,
              role: "assistant",
              attachments: [],
              streaming: false,
              createdAt: now,
              updatedAt: now,
              text: questionText,
            },
          },
          {
            id: EventId.make("evt:box-q-item"),
            type: "turn-item.updated",
            threadId: boxThread,
            runId: boxRun,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("item:box-q"),
              threadId: boxThread,
              runId: boxRun,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "assistant_message",
              messageId: qId,
              text: questionText,
              streaming: false,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("evt:box-quoted-msg"),
            type: "message.updated",
            threadId: boxThread,
            occurredAt: DateTime.add(now, { seconds: 10 }),
            payload: {
              id: quotedId,
              threadId: boxThread,
              createdBy: "user",
              creationSource: "web",
              runId: boxRun,
              nodeId: null,
              role: "user",
              attachments: [],
              streaming: false,
              createdAt: DateTime.add(now, { seconds: 10 }),
              updatedAt: DateTime.add(now, { seconds: 10 }),
              text: quotedText,
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    kind: "quote",
                    contextId: ComposerContextId.make("quote_box_embedded"),
                    label: "Quote",
                    request: {
                      environmentId: box.environmentId,
                      threadId: boxThread,
                      messageId: embeddedId,
                    },
                    quote: {
                      found: "original",
                      source: {
                        environmentId: box.environmentId,
                        threadId: boxThread,
                        messageId: embeddedId,
                      },
                      text: embeddedText,
                      author: { createdBy: "user" },
                      sentAt: DateTime.formatIso(now),
                      laterFromSigner: { signed: 0, unsigned: 0 },
                    },
                  },
                ],
              },
              signature: {
                statement: quotedStatement,
                armored: quotedArmored,
                fingerprint: signer.fingerprint,
                checkedAt: at(13),
                verdict: { is: "valid" },
              },
            },
          },
          {
            id: EventId.make("evt:box-quoted-item"),
            type: "turn-item.updated",
            threadId: boxThread,
            runId: boxRun,
            occurredAt: DateTime.add(now, { seconds: 10 }),
            payload: {
              id: TurnItemId.make("item:box-quoted"),
              threadId: boxThread,
              runId: boxRun,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              attachments: [],
              messageId: quotedId,
              text: quotedText,
              status: "completed",
              title: null,
              startedAt: DateTime.add(now, { seconds: 10 }),
              completedAt: DateTime.add(now, { seconds: 10 }),
              updatedAt: DateTime.add(now, { seconds: 10 }),
            },
          },
        ];
        const b = yield* serveBox(
          seen,
          linkSession,
          box,
          Layer.empty,
          ThreadBudgets.layerNone,
          extraBoxEvents,
        );
        const a = yield* makeLaptop;
        yield* a.roster.pinFirst(signer);
        yield* linkTo(a.links, b, "auto");
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const quoteRecords = yield* a.quotes.fromRequests(
          {
            environmentId: laptop.environmentId,
            threadId: ThreadId.make("thread:laptop-full"),
            capabilities: new Set(["orchestration"]),
          },
          [
            {
              environmentId: box.environmentId,
              threadId: boxThread,
              messageId: quotedId,
            },
          ],
        );
        expect(quoteRecords).toHaveLength(2);
        expect(quoteRecords[0]?.quote).toMatchObject({
          found: "original",
          source: {
            environmentId: box.environmentId,
            threadId: boxThread,
            messageId: quotedId,
          },
          signer: { person: "ash" },
          answers: [{ messageId: qId, text: questionText, covered: true, hashMatches: true }],
        });
        expect(quoteRecords[1]?.quote).toMatchObject({
          found: "original",
          source: {
            environmentId: box.environmentId,
            threadId: boxThread,
            messageId: embeddedId,
          },
          text: embeddedText,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
