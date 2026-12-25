import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as ReportedClock from "../userClock/ReportedClock.ts";
import * as Ws from "../ws.ts";
import {
  makeMessage,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const instance = (id: string) => ProviderInstanceId.make(id);
const shared = instance("claudeAgent");
const mine = instance("claude_mine");
const spare = instance("claude_spare");
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const model = "claude-haiku-4-5";

const provider = (
  instanceId: ProviderInstanceId,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId,
  driver: claude,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-05T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const pick = (instanceId: ProviderInstanceId): ModelSelection => ({
  instanceId,
  model,
  options: [{ id: "effort", value: "low" }],
});

interface World {
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly mineEnabled?: boolean;
  readonly projectId?: ProjectId;
  readonly busySessions?: ReadonlyArray<ProviderSessionId>;
  readonly brokenSessions?: ReadonlyArray<ProviderSessionId>;
}

const layerWorld = ({
  providers = [provider(shared), provider(mine), provider(spare)],
  mineEnabled = true,
  projectId,
  busySessions = [],
  brokenSessions = [],
}: World) =>
  Layer.mergeAll(
    ProviderRegistryMock.layer(providers),
    ServerSettings.layerTest({
      providerInstances: {
        [shared]: { driver: claude, enabled: true, userInstanceId: mine },
        [mine]: { driver: claude, enabled: mineEnabled, childrenInstanceId: shared },
        [spare]: { driver: claude, enabled: true },
      },
      ...(projectId === undefined
        ? {}
        : {
            projectSettingsOverrides: {
              [projectId]: { providerInstances: { [mine]: { enabled: false } } },
            },
          }),
    }),
    Layer.effect(
      ProviderSessionManager.ProviderSessionManagerV2,
      Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (sessions) =>
        ProviderSessionManager.ProviderSessionManagerV2.of({
          ...sessions,
          get: (id) =>
            Effect.succeedSome({
              hasPendingBackgroundWork: brokenSessions.includes(id)
                ? Effect.die("probe failed")
                : Effect.succeed(busySessions.includes(id)),
            } as never),
        }),
      ),
    ),
  );

const layerIntake = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "user-instance-routing",
  prefix: "t3-user-instance-",
}).pipe(Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))));

const stopped = (command: { readonly commandId: CommandId }) =>
  new OrchestratorDispatchError({
    commandId: command.commandId,
    commandType: "message.dispatch",
    cause: "Stop after intake",
  });

const layerCapturedThreads = (captured: Array<OrchestrationV2ServerCommand>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (threads) => ({
      ...threads,
      dispatch: (command) => {
        captured.push(command);
        return Effect.fail(stopped(command));
      },
    })),
  );

const layerCapturedLaunches = (captured: Array<ThreadLaunch.ThreadLaunchInput>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (launches) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...launches,
        launch: (request) => {
          captured.push(request);
          return Effect.die("Stop after intake");
        },
      }),
    ),
  );

const message = (threadId: ThreadId, modelSelection?: ModelSelection) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "hello",
    attachments: [],
    ...(modelSelection === undefined ? {} : { modelSelection }),
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  }) satisfies OrchestrationV2Command;

const selectionSent = (command: OrchestrationV2Command, world: World = {}) =>
  Effect.gen(function* () {
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* ThreadMessageIntake.dispatchCommand(command, { managesProviders: true }).pipe(
      Effect.flip,
      Effect.provide(Layer.merge(layerCapturedThreads(captured), layerWorld(world))),
    );
    expect(captured).toHaveLength(1);
    const [sent] = captured;
    return sent !== undefined && "modelSelection" in sent ? sent.modelSelection : undefined;
  });

interface ThreadState {
  readonly thread?: Partial<OrchestrationV2AppThread>;
  readonly runs?: ReadonlyArray<{
    readonly status: OrchestrationV2Run["status"];
    readonly on: ProviderInstanceId;
    readonly bySchedule?: true;
  }>;
  readonly native?: ProviderInstanceId;
  readonly transfer?: Pick<OrchestrationV2ContextTransfer, "type" | "sourceProviderInstanceId"> &
    Partial<Pick<OrchestrationV2ContextTransfer, "status">>;
}

const sessionIdOf = (name: string) => ProviderSessionId.make(`session:${name}`);

const writeThread = Effect.fn(function* (
  name: string,
  { thread: overrides, runs = [], native, transfer }: ThreadState = {},
) {
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(name);
  const providerThreadId = ProviderThreadId.make(`native:${name}`);
  const selection = overrides?.modelSelection ?? pick(native ?? shared);
  const thread = makeThread(threadId, now, {
    providerInstanceId: selection.instanceId,
    modelSelection: selection,
    activeProviderThreadId: native === undefined ? null : providerThreadId,
    ...overrides,
  });
  const event = (kind: string) => EventId.make(`${name}:${kind}`);
  const events: Array<OrchestrationV2DomainEvent> = [
    threadCreatedEvent(`${name}:thread`, thread, now),
    ...runs.flatMap(({ status, on, bySchedule }, index) => {
      const run = makeRun(threadId, RunId.make(`${name}:${index}`), now, {
        ordinal: index + 1,
        status,
        providerInstanceId: on,
        modelSelection: pick(on),
      });
      const prompt = makeMessage(threadId, run.userMessageId, now, {
        role: "user",
        runId: run.id,
        ...(bySchedule ? { scheduledTaskId: ScheduledTaskId.make("nightly") } : {}),
      });
      return [
        runEvent(`${name}:run:${index}`, "run.created", run, now),
        messageUpdatedEvent(`${name}:prompt:${index}`, prompt),
      ];
    }),
  ];
  if (native !== undefined) {
    events.push(
      {
        id: event("session"),
        type: "provider-session.attached",
        threadId,
        driver: claude,
        providerInstanceId: native,
        occurredAt: now,
        payload: makeProviderSession(sessionIdOf(name), now, {
          driver: claude,
          providerInstanceId: native,
          capabilities: ClaudeProviderCapabilities,
        }),
      },
      providerThreadUpdatedEvent(
        `${name}:native`,
        makeProviderThread(threadId, providerThreadId, now, {
          driver: claude,
          providerInstanceId: native,
          providerSessionId: sessionIdOf(name),
        }),
      ),
    );
  }
  if (transfer !== undefined) {
    const sourceThreadId = ThreadId.make(`${name}:source`);
    events.push({
      id: event("transfer"),
      type: "context-transfer.created",
      threadId,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make(`transfer:${name}`),
        status: "pending",
        ...transfer,
        sourceThreadId,
        targetThreadId: threadId,
        sourcePoint: { threadId: sourceThreadId },
        basePoint: null,
        targetProviderInstanceId: null,
        targetRunId: null,
        resolution: null,
        createdBy: "user",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
  }
  yield* sink.write({ events });
  return threadId;
});

const child = {
  parentThreadId: ThreadId.make("parent"),
  rootThreadId: ThreadId.make("parent"),
};

it.layer(layerIntake)("the instance a user's own message runs on", (it) => {
  it.effect.each<{
    readonly name: string;
    readonly state?: ThreadState;
    readonly picked?: ProviderInstanceId;
    readonly on: ProviderInstanceId | undefined;
    readonly world?: World;
  }>([
    { name: "first message", picked: shared, on: mine },
    { name: "later message with the old pick", state: { native: mine }, picked: shared, on: mine },
    { name: "message without a pick", on: mine },
    { name: "idle thread moves", state: { native: shared }, picked: shared, on: mine },
    {
      name: "finished run doesn't hold it",
      state: { native: shared, runs: [{ status: "completed", on: shared }] },
      picked: shared,
      on: mine,
    },
    {
      name: "a schedule that wrote into the user's own thread",
      state: {
        native: shared,
        runs: [
          { status: "completed", on: shared },
          { status: "completed", on: shared, bySchedule: true },
        ],
      },
      picked: shared,
      on: mine,
    },
    { name: "own instance picked", state: { native: shared }, picked: mine, on: mine },
    { name: "instance without the field", picked: spare, on: spare },
    {
      name: "steer into a turn on their own instance",
      state: { native: mine, runs: [{ status: "running", on: mine }] },
      picked: shared,
      on: mine,
    },
    {
      name: "their own instance's background command doesn't hold it",
      state: { native: mine },
      picked: shared,
      on: mine,
      world: {
        busySessions: [sessionIdOf("their own instance's background command doesn't hold it")],
      },
    },
    {
      name: "fork from their own instance",
      state: {
        thread: { modelSelection: pick(mine) },
        transfer: { type: "fork", sourceProviderInstanceId: mine },
      },
      picked: shared,
      on: mine,
    },
    {
      name: "fork whose context has arrived",
      state: {
        native: shared,
        transfer: { type: "fork", sourceProviderInstanceId: shared, status: "consumed" },
      },
      picked: shared,
      on: mine,
    },
    {
      name: "side chat the user opened",
      state: {
        thread: { lineage: { ...child, relationshipToParent: "fork", sideChat: true } },
      },
      picked: shared,
      on: mine,
    },
  ])("$name", ({ name, state, picked, on, world }) =>
    Effect.gen(function* () {
      const threadId = yield* writeThread(name, state);
      const sent = yield* selectionSent(
        message(threadId, picked === undefined ? undefined : pick(picked)),
        world,
      );
      expect(sent).toEqual(on === undefined ? undefined : pick(on));
    }),
  );

  it.effect.each<{ readonly name: string; readonly state: ThreadState; readonly world?: World }>([
    ...(["preparing", "starting", "running", "waiting", "queued"] as const).map((status) => ({
      name: `a ${status} turn on the picked instance`,
      state: { native: shared, runs: [{ status, on: shared }] },
    })),
    {
      name: "a background command in the old session",
      state: { native: shared },
      world: { busySessions: [sessionIdOf("a background command in the old session")] },
    },
    {
      name: "a session whose background work can't be read",
      state: { native: shared },
      world: { brokenSessions: [sessionIdOf("a session whose background work can't be read")] },
    },
    {
      name: "a fork that hasn't taken its source's session yet",
      state: { transfer: { type: "fork", sourceProviderInstanceId: shared } },
    },
    {
      name: "a merge that isn't applied yet",
      state: { native: shared, transfer: { type: "merge_back", sourceProviderInstanceId: mine } },
    },
    { name: "a thread an agent made", state: { thread: { createdBy: "agent" } } },
    { name: "a thread the system made", state: { thread: { createdBy: "system" } } },
    {
      name: "a thread the user's schedule opened",
      state: {
        native: shared,
        runs: [
          { status: "completed", on: shared, bySchedule: true },
          { status: "completed", on: shared },
        ],
      },
    },
    {
      name: "a workflow's thread",
      state: {
        thread: {
          workflowRun: {
            environmentId: EnvironmentId.make("local"),
            runId: "run-1",
            workflow: "fix",
            step: "write",
          },
        },
      },
    },
    {
      name: "a subagent's thread",
      state: { thread: { lineage: { ...child, relationshipToParent: "subagent" } } },
    },
    {
      name: "a thread another machine's agent delegated",
      state: {
        thread: {
          delegatedFrom: {
            environmentId: EnvironmentId.make("other"),
            threadId: child.parentThreadId,
            title: "Parent",
          },
        },
      },
    },
  ])("stays on the pick for $name", ({ name, state, world }) =>
    Effect.gen(function* () {
      const threadId = yield* writeThread(name, state);
      expect(yield* selectionSent(message(threadId, pick(shared)), world)).toEqual(pick(shared));
      expect(yield* selectionSent(message(threadId), world)).toBeUndefined();
    }),
  );

  const projectOff = ProjectId.make("project-with-mine-off");
  it.effect.each<{ readonly name: string; readonly world: World }>([
    { name: "missing", world: { providers: [provider(shared)] } },
    { name: "turned off", world: { mineEnabled: false } },
    { name: "turned off for the project", world: { projectId: projectOff } },
    {
      name: "of another driver",
      world: { providers: [provider(shared), provider(mine, { driver: codex })] },
    },
    {
      name: "without the model",
      world: {
        providers: [
          provider(shared),
          provider(mine, {
            models: [{ slug: "other", name: "other", isCustom: false, capabilities: null }],
          }),
        ],
      },
    },
    {
      name: "unavailable",
      world: { providers: [provider(shared), provider(mine, { availability: "unavailable" })] },
    },
    {
      name: "signed out",
      world: {
        providers: [provider(shared), provider(mine, { auth: { status: "unauthenticated" } })],
      },
    },
    {
      name: "not installed",
      world: {
        providers: [provider(shared), provider(mine, { installed: false, status: "error" })],
      },
    },
  ])("runs where the user picked when the named instance is $name", ({ name, world }) =>
    Effect.gen(function* () {
      const threadId = yield* writeThread(`named instance ${name}`, {
        thread: { projectId: projectOff },
      });
      expect(yield* selectionSent(message(threadId, pick(shared)), world)).toEqual(pick(shared));
      const launched = yield* selectionLaunched({ projectId: projectOff }, world);
      expect(launched).toEqual(pick(shared));
    }),
  );

  it.effect("uses the named instance before its first check after a start", () =>
    Effect.gen(function* () {
      const unchecked = provider(mine, {
        installed: false,
        status: "warning",
        auth: { status: "unknown" },
      });
      const threadId = yield* writeThread("unchecked");
      const world = { providers: [provider(shared), unchecked] };
      expect(yield* selectionSent(message(threadId, pick(shared)), world)).toEqual(pick(mine));
    }),
  );

  it.effect("signs out the account the user picked", () =>
    Effect.gen(function* () {
      const threadId = yield* writeThread("sign-out");
      const command = { ...message(threadId, pick(shared)), text: "/logout" };
      expect(yield* selectionSent(command)).toEqual(pick(shared));
      const launched = yield* selectionLaunched({
        initialMessage: { text: "/logout", attachments: [] },
      });
      expect(launched).toEqual(pick(shared));
    }),
  );

  it.effect("leaves an agent's message into the user's thread alone", () =>
    Effect.gen(function* () {
      const threadId = yield* writeThread("agent-message");
      const command = message(threadId, pick(shared));
      expect(yield* selectionSent({ ...command, createdBy: "agent" })).toEqual(pick(shared));
    }),
  );

  it.effect("sends a message on when its thread can't be read", () =>
    Effect.gen(function* () {
      const command = message(ThreadId.make("gone"), pick(shared));
      expect(yield* selectionSent(command)).toEqual(pick(shared));
    }),
  );

  it.effect("keeps an edited queued message and an answer on the user's own instance", () =>
    Effect.gen(function* () {
      const threadId = yield* writeThread("edit-queued", {
        native: mine,
        runs: [
          { status: "running", on: mine },
          { status: "queued", on: mine },
        ],
      });
      const edit = {
        type: "queued-run.edit",
        commandId: CommandId.make("edit"),
        threadId,
        runId: RunId.make("edit-queued:1"),
        text: "changed",
      } satisfies OrchestrationV2Command;
      expect(yield* selectionSent({ ...edit, modelSelection: pick(shared) })).toEqual(pick(mine));
      expect(yield* selectionSent(edit)).toBeUndefined();
      const answered = yield* writeThread("answer", { native: mine });
      expect(
        yield* selectionSent({
          type: "runtime-request.respond",
          commandId: CommandId.make("answer"),
          threadId: answered,
          requestId: RuntimeRequestId.make("request"),
          answers: { q: ["yes"] },
          modelSelection: pick(shared),
          createdBy: "user",
        }),
      ).toEqual(pick(mine));
    }),
  );

  const selectionLaunched = (input: Partial<ThreadLaunch.ThreadLaunchInput>, world: World = {}) =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make("launch"),
        projectId: ProjectId.make("project"),
        title: "Launched",
        modelSelection: pick(shared),
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: "hello", attachments: [] },
        createdBy: "user",
        creationSource: "web",
        ...input,
      }).pipe(
        Effect.exit,
        Effect.provide(Layer.merge(layerWorld(world), layerCapturedLaunches(launched))),
      );
      expect(launched).toHaveLength(1);
      return launched[0]!.modelSelection;
    });

  it.effect("starts the user's new thread on their own instance, and nobody else's", () =>
    Effect.gen(function* () {
      expect(yield* selectionLaunched({})).toEqual(pick(mine));
      expect(yield* selectionLaunched({ modelSelection: pick(spare) })).toEqual(pick(spare));
      expect(yield* selectionLaunched({ createdBy: "agent" })).toEqual(pick(shared));
      expect(yield* selectionLaunched({ createdBy: "system" })).toEqual(pick(shared));
    }),
  );

  it.effect("starts an empty thread by who made it", () =>
    Effect.gen(function* () {
      const own = yield* writeThread("empty-own");
      const agents = yield* writeThread("empty-agents", { thread: { createdBy: "agent" } });
      const launch = (threadId: ThreadId) =>
        selectionLaunched({ threadId, reuseExistingThread: true });
      expect(yield* launch(own)).toEqual(pick(mine));
      expect(yield* launch(agents)).toEqual(pick(shared));
    }),
  );

  it.effect("routes a message that arrives over the websocket", () =>
    Effect.gen(function* () {
      const threadId = yield* writeThread("websocket");
      const captured: Array<OrchestrationV2ServerCommand> = [];
      let typed = 0;
      const layerHandlers = Ws.layerOrchestrationDispatchWsRpc({
        currentSession: {
          sessionId: AuthSessionId.make("session"),
          subject: "user",
          method: "bearer-access-token",
          scopes: [AuthOrchestrationOperateScope],
        },
        device: { ...ReportedClock.otherDevice, typedOn: Effect.sync(() => void (typed += 1)) },
        clientAnalyticsProps: {},
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            layerCapturedThreads(captured),
            layerWorld({}),
            AnalyticsService.layer.pipe(
              Layer.provide(
                Layer.merge(
                  FetchHttpClient.layer,
                  ManagedPolicy.layerTest({
                    schemaVersion: 1,
                    organization: "Test",
                    limits: { telemetry: false },
                  }),
                ),
              ),
            ),
            Layer.succeed(
              ServerRuntimeStartup.ServerRuntimeStartup,
              ServerRuntimeStartup.ServerRuntimeStartup.of({
                awaitCommandReady: Effect.void,
                markHttpListening: Effect.void,
                enqueueCommand: (effect) => effect,
              }),
            ),
          ),
        ),
      );
      const client = yield* RpcTest.makeClient(Ws.OrchestrationDispatchWsRpcGroup).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerHandlers,
            RpcAuthorization.layer([AuthOrchestrationOperateScope]),
            RpcInstrumentation.makeRpcInstrumentationLayer({
              userAgent: undefined,
              surface: undefined,
            }),
          ),
        ),
      );
      yield* client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand](
        message(threadId, pick(shared)),
      ).pipe(Effect.flip);
      expect(captured).toMatchObject([{ type: "message.dispatch", modelSelection: pick(mine) }]);
      expect(typed).toBe(1);
    }),
  );
});
