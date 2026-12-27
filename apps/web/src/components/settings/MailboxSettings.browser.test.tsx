import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  EMPTY_SHELL_STATE,
  EnvironmentShells,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  authScopeResponse,
  EnvironmentId,
  MailboxStorageError,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  ProviderInstanceId,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type DesktopMailPresence,
  type MailDesktopPresence,
  type MailDeviceRegistration,
  type MailNotifications,
  type MailRemoveDeviceInput,
  type MailSetApnsKeyInput,
  type MailSetDeviceEnabledInput,
  type MailPushSubscription,
  type MailPushUnsubscribeInput,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { RpcSchema } from "effect/rpc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as Runtime from "~/lib/runtime";
import {
  desktopMailShownAtom,
  getDesktopId,
  removeDevice,
  startDesktopMailSync,
} from "~/mailboxDevices";
import { canPushMailboxAtom } from "~/state/mailbox";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type MailPushBrowserSubscription,
  type MailPushEnvironment,
} from "~/mailboxPush";

import { fakeTimers, render, stubGlobal } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import { TooltipProvider } from "../ui/tooltip";
import { MailboxSettings } from "./MailboxSettings";

const DESK = EnvironmentId.make("desk-env");
const STUDIO = EnvironmentId.make("studio-env");
const PROJECT_ID = ProjectId.make("project-1");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const POLICY_THREAD = ThreadId.make("thread-policy");
const OTHER_THREAD = ThreadId.make("thread-other");
const ARCHIVED_THREAD = ThreadId.make("thread-archived");
const STUDIO_THREAD = ThreadId.make("thread-studio");

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

interface TestEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly primary?: boolean;
  readonly httpBaseUrl: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly mailboxScreening?: boolean;
  readonly mailboxPush?: boolean;
  readonly notifications?: MailNotifications;
  readonly mailboxEnvironmentId?: EnvironmentId | null;
  readonly screenerThreadId?: ThreadId | null;
  readonly managedOrganization?: string;
  readonly managedLockedPaths?: ReadonlyArray<string>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
}

function makeThreadShell(
  id: ThreadId,
  title: string,
  updatedAtIso: string,
  archivedAtIso: string | null = null,
): OrchestrationV2ThreadShell {
  const updatedAt = DateTime.makeUnsafe(updatedAtIso);
  const archivedAt = archivedAtIso === null ? null : DateTime.makeUnsafe(archivedAtIso);
  return {
    id,
    projectId: PROJECT_ID,
    title,
    providerInstanceId: PROVIDER_ID,
    modelSelection: {
      instanceId: PROVIDER_ID,
      model: "gpt-5.4",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: updatedAt,
    activityRunStartedAt: null,
    activityRunStatus: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: updatedAt,
    updatedAt,
    archivedAt,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    lastVisitedAt: null,
    titleRegeneration: null,
    deletedAt: null,
  };
}

const decodeServerConfig = Schema.decodeSync(ServerConfig);

function makeServerConfig(spec: TestEnvironmentInput): ServerConfig {
  const decoded = decodeServerConfig({
    environment: {
      environmentId: spec.environmentId,
      label: spec.label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: APP_VERSION,
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      capabilities: {
        mailbox: true,
        ...(spec.mailboxScreening !== false ? { mailboxScreening: true } : {}),
        ...(spec.mailboxPush === true ? { mailboxPush: true } : {}),
      },
    },
    auth: AUTH,
    cwd: `/workspace/${spec.environmentId}`,
    keybindingsConfigPath: `/workspace/${spec.environmentId}/.t3/keybindings.json`,
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: `/workspace/${spec.environmentId}/.t3/logs`,
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      mailbox: {
        environmentId: spec.mailboxEnvironmentId ?? null,
        screenerThreadId: spec.screenerThreadId ?? null,
        spendGuidelinesPath: null,
      },
    },
    ...(spec.managedOrganization !== undefined
      ? {
          managedPolicy: {
            organization: spec.managedOrganization,
            lockedSettings: [...(spec.managedLockedPaths ?? [])],
          },
        }
      : {}),
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  });
  return {
    ...decoded,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
  };
}

function makeShellState(threads: ReadonlyArray<OrchestrationV2ThreadShell>): EnvironmentShellState {
  const snapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [
      {
        id: PROJECT_ID,
        title: "Workspace",
        workspaceRoot: "/workspace",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-12-26T00:00:00.000Z",
        updatedAt: "2026-12-26T00:00:00.000Z",
      },
    ],
    threads: threads.filter((thread) => thread.archivedAt === null),
    archivedThreads: threads.filter((thread) => thread.archivedAt !== null),
  };
  return {
    snapshot: Option.some(snapshot),
    status: "live",
    error: Option.none(),
    generation: 1,
    removedAt: new Map(),
  };
}

const SAMPLE_VAPID_KEY = bytesToBase64Url(new Uint8Array(65).fill(4).buffer);
const SAMPLE_P256DH = new Uint8Array(65).fill(9).buffer;
const SAMPLE_AUTH = new Uint8Array(16).fill(3).buffer;

function makePushEnv(overrides?: Partial<MailPushEnvironment>): {
  readonly env: MailPushEnvironment;
  readonly getActiveSubscription: () => MailPushBrowserSubscription | null;
} {
  let activeSubscription: MailPushBrowserSubscription | null = null;
  const env: MailPushEnvironment = {
    isSecureContext: true,
    protocol: "https:",
    origin: "https://steddy-compute.tail.ts.net",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
    standalone: true,
    isDesktopApp: false,
    pushManager: {
      getSubscription: async () => activeSubscription,
      subscribe: async () => {
        activeSubscription = {
          endpoint: "https://web.push.apple.com/QSettingsTest1",
          options: { applicationServerKey: base64UrlToBytes(SAMPLE_VAPID_KEY).buffer },
          getKey: (name) => (name === "p256dh" ? SAMPLE_P256DH : SAMPLE_AUTH),
          unsubscribe: async () => {
            activeSubscription = null;
            return true;
          },
        };
        return activeSubscription;
      },
    },
    notificationPermission: "default",
    requestNotificationPermission: async () => "granted",
    ...overrides,
  };
  return { env, getActiveSubscription: () => activeSubscription };
}

function createSettingsHarness(
  specs: ReadonlyArray<TestEnvironmentInput>,
  registration?: { refuse?: number; skipEcho?: boolean },
) {
  const registrations: MailDeviceRegistration[] = [];
  const heartbeats: MailDesktopPresence[] = [];
  const keys: MailSetApnsKeyInput[] = [];
  const updates: Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }> = [];
  const pushSubscribes: Array<{
    readonly environmentId: EnvironmentId;
    readonly subscription: MailPushSubscription;
  }> = [];
  const pushUnsubscribes: Array<{
    readonly environmentId: EnvironmentId;
    readonly input: MailPushUnsubscribeInput;
  }> = [];
  const scopesByOrigin = new Map<string, ReadonlyArray<AuthEnvironmentScope>>();
  const shellsByEnv = new Map<EnvironmentId, EnvironmentShellState>();
  let disconnectQueue: Queue.Queue<{
    readonly id: EnvironmentId;
    readonly online: boolean;
  }> | null = null;

  for (const spec of specs) {
    scopesByOrigin.set(new URL(spec.httpBaseUrl).origin, spec.scopes);
    shellsByEnv.set(spec.environmentId, makeShellState(spec.threads ?? []));
  }

  const registryLayer = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const entries = new Map<EnvironmentId, ConnectionCatalogEntry>();
      const supervisors = new Map<
        EnvironmentId,
        EnvironmentSupervisor.EnvironmentSupervisor["Service"]
      >();
      const stateRefs = new Map<
        EnvironmentId,
        SubscriptionRef.SubscriptionRef<SupervisorConnectionState>
      >();
      const sessionRefs = new Map<
        EnvironmentId,
        SubscriptionRef.SubscriptionRef<Option.Option<RpcSession>>
      >();
      const initialStates = new Map<
        EnvironmentId,
        {
          readonly state: SupervisorConnectionState;
          readonly session: Option.Option<RpcSession>;
        }
      >();

      for (const spec of specs) {
        const target: ConnectionTarget = spec.primary
          ? new PrimaryConnectionTarget({
              environmentId: spec.environmentId,
              label: spec.label,
              httpBaseUrl: spec.httpBaseUrl,
              wsBaseUrl: spec.httpBaseUrl.replace(/^http/, "ws"),
            })
          : new BearerConnectionTarget({
              environmentId: spec.environmentId,
              label: spec.label,
              connectionId: `saved:${spec.environmentId}`,
            });
        const prepared: PreparedConnection = {
          environmentId: spec.environmentId,
          label: spec.label,
          httpBaseUrl: spec.httpBaseUrl,
          socketUrl: spec.httpBaseUrl.replace(/^http/, "ws"),
          httpAuthorization: null,
          target,
        };
        entries.set(spec.environmentId, {
          target,
          profile: Option.none(),
          enabled: true,
        });

        const configRef = yield* SubscriptionRef.make(makeServerConfig(spec));
        const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        });
        stateRefs.set(spec.environmentId, stateRef);

        const subscribeServerConfig = () =>
          SubscriptionRef.changes(configRef).pipe(
            Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
          );

        const notifications = yield* SubscriptionRef.make<MailNotifications>(
          spec.notifications ?? { devices: [], hasApnsKey: false },
        );
        const handlers: Record<string, (input: never) => unknown> = {
          [WS_METHODS.mailboxSubscribe]: () =>
            spec.notifications === undefined
              ? Stream.never
              : SubscriptionRef.changes(notifications).pipe(
                  Stream.map((current) => ({
                    now: "2026-12-26T00:00:00.000Z",
                    mails: [],
                    counts: { open: 0, incoming: 0 },
                    closedRevision: 0,
                    stuck: [],
                    newIcons: {},
                    notifications: current,
                  })),
                ),
          [WS_METHODS.mailboxRegisterDevice]: (input: MailDeviceRegistration) =>
            Effect.suspend(() => {
              registrations.push(input);
              if (registrations.length <= (registration?.refuse ?? 0))
                return Effect.fail(new MailboxStorageError({ operation: "desktop.register" }));
              if (registration?.skipEcho || input.kind !== "desktop") return Effect.void;
              return SubscriptionRef.update(notifications, (current) => {
                return {
                  ...current,
                  devices: [
                    ...current.devices.filter((device) => device.id !== input.id),
                    { ...input, enabled: true, connected: true },
                  ],
                };
              });
            }),
          [WS_METHODS.mailboxDesktopPresence]: (input: MailDesktopPresence) =>
            Effect.gen(function* () {
              heartbeats.push(input);
              if (input.alertsBlocked !== undefined) {
                yield* SubscriptionRef.update(notifications, (current) => ({
                  ...current,
                  devices: current.devices.map((device) =>
                    device.id === input.id && device.kind === "desktop"
                      ? input.alertsBlocked
                        ? { ...device, alertsBlocked: true }
                        : {
                            kind: device.kind,
                            id: device.id,
                            name: device.name,
                            enabled: device.enabled,
                            active: device.active,
                            ...(device.connected !== undefined
                              ? { connected: device.connected }
                              : {}),
                          }
                      : device,
                  ),
                }));
              }
            }),
          [WS_METHODS.mailboxSetDeviceEnabled]: ({ id, enabled }: MailSetDeviceEnabledInput) =>
            SubscriptionRef.update(notifications, (current) => ({
              ...current,
              devices: current.devices.map((device) =>
                device.id === id ? { ...device, enabled } : device,
              ),
            })),
          [WS_METHODS.mailboxRemoveDevice]: ({ id }: MailRemoveDeviceInput) =>
            SubscriptionRef.update(notifications, (current) => ({
              ...current,
              devices: current.devices.filter((device) => device.id !== id),
            })),
          [WS_METHODS.mailboxSetApnsKey]: (input: MailSetApnsKeyInput) =>
            SubscriptionRef.update(notifications, (current) => {
              keys.push(input);
              return { ...current, hasApnsKey: input.key !== null };
            }),
          [WS_METHODS.subscribeServerConfig]: subscribeServerConfig,
          [WS_METHODS.serverUpdateSettings]: ({ patch }: { readonly patch: ServerSettingsPatch }) =>
            Effect.gen(function* () {
              updates.push({ environmentId: spec.environmentId, patch });
              const current = yield* SubscriptionRef.get(configRef);
              const nextMailbox = {
                ...current.settings.mailbox,
                ...(patch.mailbox?.environmentId !== undefined
                  ? { environmentId: patch.mailbox.environmentId }
                  : {}),
                ...(patch.mailbox?.screenerThreadId !== undefined
                  ? { screenerThreadId: patch.mailbox.screenerThreadId }
                  : {}),
              };
              const nextSettings = {
                ...current.settings,
                mailbox: nextMailbox,
              };
              yield* SubscriptionRef.set(configRef, {
                ...current,
                settings: nextSettings,
              });
              return nextSettings;
            }),
          [WS_METHODS.mailboxPushKey]: () => Effect.succeed({ publicKey: SAMPLE_VAPID_KEY }),
          [WS_METHODS.mailboxPushSubscribe]: (subscription: MailPushSubscription) =>
            Effect.sync(() => {
              pushSubscribes.push({ environmentId: spec.environmentId, subscription });
            }),
          [WS_METHODS.mailboxPushUnsubscribe]: (input: MailPushUnsubscribeInput) =>
            Effect.sync(() => {
              pushUnsubscribes.push({ environmentId: spec.environmentId, input });
            }),
        };

        const client = new Proxy(handlers, {
          get: (targetHandlers, method: string) =>
            targetHandlers[method] ??
            (() => {
              const rpc = WsRpcGroup.requests.get(method);
              return rpc && RpcSchema.isStreamSchema(rpc.successSchema)
                ? Stream.never
                : Effect.never;
            }),
        }) as unknown as WsRpcProtocolClient;

        const session: RpcSession = {
          client,
          initialConfig: SubscriptionRef.get(configRef),
          subscribeServerConfig,
          ready: Effect.void,
          probe: Effect.void,
          inboundFrames: Effect.succeed(0),
          awaitingReply: Effect.succeed(false),
          closed: Effect.never,
        };

        const initialSession = Option.some(session);
        const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(initialSession);
        sessionRefs.set(spec.environmentId, sessionRef);
        initialStates.set(spec.environmentId, {
          state: yield* SubscriptionRef.get(stateRef),
          session: initialSession,
        });
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.some(prepared),
        );

        supervisors.set(
          spec.environmentId,
          EnvironmentSupervisor.EnvironmentSupervisor.of({
            target,
            state: stateRef,
            session: sessionRef,
            prepared: preparedRef,
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          }),
        );
      }

      const entriesRef =
        yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(entries);
      const networkRef = yield* SubscriptionRef.make<"online" | "offline">("online");
      const queue = yield* Queue.unbounded<{
        readonly id: EnvironmentId;
        readonly online: boolean;
      }>();
      disconnectQueue = queue;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (disconnectQueue === queue) disconnectQueue = null;
        }),
      );
      yield* Stream.fromQueue(queue).pipe(
        Stream.runForEach(({ id, online }) => {
          const stateRef = stateRefs.get(id);
          const sessionRef = sessionRefs.get(id);
          const initial = initialStates.get(id);
          if (stateRef === undefined || sessionRef === undefined || initial === undefined)
            return Effect.void;
          if (online) {
            return Effect.all([
              SubscriptionRef.set(sessionRef, initial.session),
              SubscriptionRef.set(stateRef, {
                ...initial.state,
                generation: initial.state.generation + 1,
              }),
            ]).pipe(Effect.asVoid);
          }
          return Effect.all([
            SubscriptionRef.set(sessionRef, Option.none()),
            SubscriptionRef.set(stateRef, {
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              network: "offline" as const,
              phase: "offline" as const,
              attempt: 1,
              generation: 1,
            }),
          ]).pipe(Effect.asVoid);
        }),
        Effect.forkScoped,
      );

      const supervisorFor = (id: EnvironmentId) => supervisors.get(id)!;
      const provideStream = <A, E, R>(id: EnvironmentId, stream: Stream.Stream<A, E, R>) =>
        Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisorFor(id),
        );

      return EnvironmentRegistry.EnvironmentRegistry.of({
        entries: entriesRef,
        networkStatus: networkRef,
        run: <A, E, R>(id: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(id),
          ),
        runStream: provideStream,
        followStream: provideStream,
        stateChanges: (id: EnvironmentId) => SubscriptionRef.changes(stateRefs.get(id)!),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    }),
  );

  const sessionsLayer = EnvironmentSessions.layer.pipe(Layer.provide(registryLayer));
  const cachedServerConfigs = new Map<EnvironmentId, ServerConfig>();
  const cacheLayer = Layer.succeed(Persistence.EnvironmentCacheStore, {
    loadServerConfig: (environmentId: EnvironmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(cachedServerConfigs.get(environmentId))),
    saveServerConfig: (environmentId: EnvironmentId, config: ServerConfig) =>
      Effect.sync(() => {
        cachedServerConfigs.set(environmentId, config);
      }),
  } as unknown as Persistence.EnvironmentCacheStore["Service"]);
  const shellsLayer = Layer.succeed(EnvironmentShells.EnvironmentShells, {
    changes: (environmentId: EnvironmentId) =>
      Stream.concat(Stream.make(shellsByEnv.get(environmentId) ?? EMPTY_SHELL_STATE), Stream.never),
  });

  const layer = Layer.mergeAll(
    Runtime.layer,
    cacheLayer,
    sessionsLayer,
    EnvironmentServers.layer({}).pipe(
      Layer.provide(Layer.mergeAll(registryLayer, cacheLayer, sessionsLayer)),
    ),
    shellsLayer,
    registryLayer,
  );

  const installHttp = (): Disposable => {
    window.localStorage.clear();
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      const scopes = scopesByOrigin.get(url.origin);
      if (scopes !== undefined && url.pathname === "/api/auth/session") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            auth: AUTH,
            ...authScopeResponse(scopes),
            sessionMethod: "browser-session-cookie",
            sessionId: "settings-session",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });
    return {
      [Symbol.dispose]: () => {
        fetchSpy.mockRestore();
        window.localStorage.clear();
      },
    };
  };

  return {
    layer,
    registrations,
    heartbeats,
    keys,
    updates: () => updates,
    pushSubscribes: () => pushSubscribes,
    pushUnsubscribes: () => pushUnsubscribes,
    disconnect: (id: EnvironmentId) => {
      if (disconnectQueue !== null) Queue.offerUnsafe(disconnectQueue, { id, online: false });
    },
    reconnect: (id: EnvironmentId) => {
      if (disconnectQueue !== null) Queue.offerUnsafe(disconnectQueue, { id, online: true });
    },
    installHttp,
  };
}

async function renderMailboxSettings(
  harness: ReturnType<typeof createSettingsHarness>,
  pushEnv?: MailPushEnvironment,
) {
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(connectionAtomRuntime.layer, harness.layer as never)],
  });
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <TooltipProvider>
        <ToastProvider>
          <AnchoredToastProvider>
            <MailboxSettings {...(pushEnv === undefined ? {} : { pushEnv })} />
          </AnchoredToastProvider>
        </ToastProvider>
      </TooltipProvider>
    </RegistryContext.Provider>,
  );
  return {
    ...screen,
    registry,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      registry.dispose();
    },
  };
}

describe("MailboxSettings Screened by", () => {
  it("shows Screened by on a single mailbox machine, lists only its active threads, and clears back to None", async () => {
    const harness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        threads: [
          makeThreadShell(POLICY_THREAD, "Policy agent", "2026-12-26T02:00:00.000Z"),
          makeThreadShell(OTHER_THREAD, "Weekly planning", "2026-12-26T01:00:00.000Z"),
          makeThreadShell(
            ARCHIVED_THREAD,
            "Archived screener",
            "2026-12-26T03:00:00.000Z",
            "2026-12-26T03:00:00.000Z",
          ),
        ],
      },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);

    await expect.element(screen.getByRole("heading", { name: "Screened by" })).toBeVisible();
    expect(screen.getByText("Mailbox machine").query()).toBeNull();
    const trigger = screen.getByRole("combobox", { name: "Screened by" });
    await expect.element(trigger).toHaveTextContent("None");

    await userEvent.click(trigger);
    await expect.element(page.getByRole("option", { name: "None" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Policy agent" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Weekly planning" })).toBeVisible();
    expect(page.getByRole("option", { name: "Archived screener" }).query()).toBeNull();

    await userEvent.click(page.getByRole("option", { name: "Policy agent" }));
    await expect.element(trigger).toHaveTextContent("Policy agent");
    expect(harness.updates()).toEqual([
      { environmentId: DESK, patch: { mailbox: { screenerThreadId: POLICY_THREAD } } },
    ]);

    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("option", { name: "None" }));
    await expect.element(trigger).toHaveTextContent("None");
    expect(harness.updates()).toEqual([
      { environmentId: DESK, patch: { mailbox: { screenerThreadId: POLICY_THREAD } } },
      { environmentId: DESK, patch: { mailbox: { screenerThreadId: null } } },
    ]);
  });

  it("filters threads by query and shows empty state when nothing matches", async () => {
    const harness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        threads: [
          makeThreadShell(POLICY_THREAD, "Policy agent", "2026-12-26T02:00:00.000Z"),
          makeThreadShell(OTHER_THREAD, "Weekly planning", "2026-12-26T01:00:00.000Z"),
        ],
      },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);

    await userEvent.click(screen.getByRole("combobox", { name: "Screened by" }));
    const search = page.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "weekly");
    await expect.element(page.getByRole("option", { name: "Weekly planning" })).toBeVisible();
    expect(page.getByRole("option", { name: "Policy agent" }).query()).toBeNull();

    await userEvent.fill(search, "zzzzzz");
    await expect.element(page.getByText("No threads found.")).toBeVisible();
  });

  it("locks Screened by without orchestration:operate, when managed, or when the mailbox machine disconnects", async () => {
    const restricted = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope],
        threads: [makeThreadShell(POLICY_THREAD, "Policy agent", "2026-12-26T02:00:00.000Z")],
      },
    ]);
    {
      using _http = restricted.installHttp();
      await using screen = await renderMailboxSettings(restricted);

      const lockedGroup = screen.getByRole("group", { name: "Screened by" });
      await expect.element(lockedGroup).toHaveAttribute("aria-disabled", "true");
      await expect
        .element(lockedGroup)
        .toHaveAttribute(
          "aria-description",
          "This connection lacks permission to change settings on Desk.",
        );
      expect(restricted.updates()).toEqual([]);
    }

    const managed = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        managedOrganization: "Acme",
        managedLockedPaths: ["mailbox.screenerThreadId"],
        screenerThreadId: POLICY_THREAD,
        threads: [makeThreadShell(POLICY_THREAD, "Policy agent", "2026-12-26T02:00:00.000Z")],
      },
    ]);
    {
      using _http = managed.installHttp();
      await using screen = await renderMailboxSettings(managed);

      const lockedGroup = screen.getByRole("group", { name: "Screened by" });
      await expect.element(lockedGroup).toHaveAttribute("aria-description", "Managed by Acme.");
      await expect.element(screen.getByText("Policy agent")).toBeVisible();
    }

    const disconnecting = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        screenerThreadId: POLICY_THREAD,
        threads: [makeThreadShell(POLICY_THREAD, "Policy agent", "2026-12-26T02:00:00.000Z")],
      },
    ]);
    {
      using _http = disconnecting.installHttp();
      await using screen = await renderMailboxSettings(disconnecting);

      await expect
        .element(screen.getByRole("combobox", { name: "Screened by" }))
        .toHaveTextContent("Policy agent");
      disconnecting.disconnect(DESK);
      await expect
        .element(screen.getByRole("group", { name: "Screened by" }))
        .toHaveAttribute("aria-description", "The mailbox machine can't be reached.");
    }
  });

  it("hides Screened by when the mailbox machine lacks mailboxScreening", async () => {
    const single = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: false,
      },
    ]);
    {
      using _http = single.installHttp();
      await using screen = await renderMailboxSettings(single);
      expect(screen.getByRole("heading", { name: "Screened by" }).query()).toBeNull();
      expect(screen.getByRole("heading", { name: "Mail" }).query()).toBeNull();
    }

    const multi = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: true,
        mailboxEnvironmentId: STUDIO,
      },
      {
        environmentId: STUDIO,
        label: "Studio",
        httpBaseUrl: "http://studio.invalid",
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: false,
        mailboxEnvironmentId: STUDIO,
      },
    ]);
    {
      using _http = multi.installHttp();
      await using screen = await renderMailboxSettings(multi);
      await expect.element(screen.getByRole("heading", { name: "Mailbox machine" })).toBeVisible();
      expect(screen.getByRole("heading", { name: "Screened by" }).query()).toBeNull();
    }
  });

  it("shows both Mailbox machine and Screened by across machines and writes only to the chosen mailbox", async () => {
    const harness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxEnvironmentId: STUDIO,
        threads: [makeThreadShell(POLICY_THREAD, "Desk policy", "2026-12-26T02:00:00.000Z")],
      },
      {
        environmentId: STUDIO,
        label: "Studio",
        httpBaseUrl: "http://studio.invalid",
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxEnvironmentId: STUDIO,
        threads: [makeThreadShell(STUDIO_THREAD, "Studio screener", "2026-12-26T04:00:00.000Z")],
      },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);

    await expect.element(screen.getByRole("heading", { name: "Mailbox machine" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Screened by" })).toBeVisible();

    const trigger = screen.getByRole("combobox", { name: "Screened by" });
    await userEvent.click(trigger);
    await expect.element(page.getByRole("option", { name: "Studio screener" })).toBeVisible();
    expect(page.getByRole("option", { name: "Desk policy" }).query()).toBeNull();

    await userEvent.click(page.getByRole("option", { name: "Studio screener" }));
    await expect.element(trigger).toHaveTextContent("Studio screener");
    expect(harness.updates()).toEqual([
      { environmentId: STUDIO, patch: { mailbox: { screenerThreadId: STUDIO_THREAD } } },
    ]);
  });
});

describe("mail notification devices", () => {
  const session = {
    environmentId: DESK,
    label: "Desk",
    primary: true,
    httpBaseUrl: window.location.origin,
    scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthSettingsWriteScope],
    mailboxScreening: false,
    mailboxPush: true,
    notifications: {
      hasApnsKey: false,
      devices: [
        {
          id: "00000000-0000-4000-8000-000000000002",
          kind: "iphone",
          name: "Phone",
          hasToken: true,
          enabled: true,
        },
      ],
    },
  } as const;

  it("offers browser push only with no enabled devices while keeping the key button locked", async () => {
    const harness = createSettingsHarness([
      { ...session, scopes: [...session.scopes, AuthAccessWriteScope] },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness, makePushEnv().env);
    const toggle = screen.getByRole("switch", { name: "Phone" });
    const browser = screen.getByRole("heading", { name: "Notify me" });
    await expect.element(toggle).toBeChecked();
    await expect.element(screen.getByText("Needs a key")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Add Apple push key" })).toBeDisabled();
    expect(browser.query()).toBeNull();
    await userEvent.click(toggle);
    await expect.element(toggle).not.toBeChecked();
    await expect.element(browser).toBeVisible();
    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    expect(browser.query()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Remove Phone" }));
    await expect.element(browser).toBeVisible();
    expect(toggle.query()).toBeNull();
  });

  it("lets a subscribed browser turn alerts off while a phone is on", async () => {
    const harness = createSettingsHarness([session]);
    using _http = harness.installHttp();
    const { env, getActiveSubscription } = makePushEnv();
    await using screen = await renderMailboxSettings(harness, env);
    const phone = screen.getByRole("switch", { name: "Phone" });
    const browser = screen.getByRole("switch", { name: "Notify me" });
    await userEvent.click(phone);
    await expect.element(browser).toBeEnabled();
    await userEvent.click(browser);
    await expect.element(browser).toBeChecked();
    await userEvent.click(phone);
    await expect.element(phone).toBeChecked();
    await expect.element(browser).toBeChecked();
    await userEvent.click(browser);
    await expect.element(browser).not.toBeInTheDocument();
    expect(harness.pushUnsubscribes()).toHaveLength(1);
    expect(getActiveSubscription()).toBeNull();
  });

  it("disables device controls while the mailbox is offline", async () => {
    const harness = createSettingsHarness([session]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);
    const toggle = screen.getByRole("switch", { name: "Phone" });
    await expect.element(toggle).toBeEnabled();
    harness.disconnect(DESK);
    await expect.element(toggle).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Remove Phone" })).toBeDisabled();
    await expect.element(screen.getByText("The mailbox machine can't be reached.")).toBeVisible();
  });

  it("explains why a read-only connection cannot toggle a device and shows no key controls", async () => {
    const harness = createSettingsHarness([
      { ...session, scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);
    await expect.element(screen.getByRole("switch", { name: "Phone" })).toBeDisabled();
    await expect
      .element(screen.getByText("This connection can't change notifications on this machine."))
      .toBeVisible();
    expect(screen.getByRole("button", { name: "Add Apple push key" }).query()).toBeNull();
  });

  it("shows Add and Replace Apple push key disabled with a reason when a required permission is missing, enabled with all three, and hidden on read-only views", async () => {
    const reason =
      "This connection can't change the Apple push key on this machine. Open T3 Code on the mailbox machine or use a full-access connection.";

    const missingProviders = createSettingsHarness([
      {
        ...session,
        scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope, AuthAccessWriteScope],
        notifications: { hasApnsKey: false, devices: [] },
      },
    ]);
    {
      using _http = missingProviders.installHttp();
      await using screen = await renderMailboxSettings(missingProviders);
      await expect
        .element(screen.getByRole("button", { name: "Add Apple push key" }))
        .toBeDisabled();
      const locked = screen.getByRole("group", { name: "Notification devices" });
      await expect.element(locked).toHaveAttribute("aria-disabled", "true");
      await expect.element(locked).toHaveAttribute("aria-description", reason);
      await expect.element(screen.getByText(reason)).toBeVisible();
    }

    const missingSettingsReplace = createSettingsHarness([
      {
        ...session,
        scopes: [AuthOrchestrationReadScope, AuthAccessWriteScope, AuthProvidersManageScope],
        notifications: { hasApnsKey: true, devices: [] },
      },
    ]);
    {
      using _http = missingSettingsReplace.installHttp();
      await using screen = await renderMailboxSettings(missingSettingsReplace);
      await expect
        .element(screen.getByRole("button", { name: "Replace Apple push key" }))
        .toBeDisabled();
      expect(screen.getByRole("button", { name: "Remove Apple push key" }).query()).toBeNull();
      const locked = screen.getByRole("group", { name: "Notification devices" });
      await expect.element(locked).toHaveAttribute("aria-disabled", "true");
      await expect.element(locked).toHaveAttribute("aria-description", reason);
      await expect.element(screen.getByText(reason)).toBeVisible();
    }

    const readOnlyEmpty = createSettingsHarness([
      {
        ...session,
        scopes: [AuthOrchestrationReadScope],
        notifications: { hasApnsKey: true, devices: [] },
      },
    ]);
    {
      using _http = readOnlyEmpty.installHttp();
      await using screen = await renderMailboxSettings(readOnlyEmpty);
      expect(screen.getByRole("heading", { name: "Notification devices" }).query()).toBeNull();
      expect(screen.getByRole("button", { name: "Replace Apple push key" }).query()).toBeNull();
    }

    const readOnlyWithDevice = createSettingsHarness([
      {
        ...session,
        scopes: [AuthOrchestrationReadScope],
        notifications: { ...session.notifications, hasApnsKey: true },
      },
    ]);
    {
      using _http = readOnlyWithDevice.installHttp();
      await using screen = await renderMailboxSettings(readOnlyWithDevice);
      await expect.element(screen.getByRole("switch", { name: "Phone" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Replace Apple push key" }).query()).toBeNull();
      expect(screen.getByText(reason).query()).toBeNull();
    }

    const fullAccess = createSettingsHarness([
      {
        ...session,
        scopes: [
          AuthOrchestrationReadScope,
          AuthSettingsWriteScope,
          AuthAccessWriteScope,
          AuthProvidersManageScope,
        ],
        notifications: { hasApnsKey: true, devices: [] },
      },
    ]);
    {
      using _http = fullAccess.installHttp();
      await using screen = await renderMailboxSettings(fullAccess);
      const replace = screen.getByRole("button", { name: "Replace Apple push key" });
      await expect.element(replace).toBeEnabled();
      await expect
        .element(screen.getByRole("button", { name: "Remove Apple push key" }))
        .toBeEnabled();
      expect(screen.getByText(reason).query()).toBeNull();
      await userEvent.click(replace);
      await expect
        .element(page.getByRole("heading", { name: "Replace Apple push key" }))
        .toBeVisible();
    }
  });

  it("retries registration after 1, 2 and 4 seconds and reports a lock before the row arrives", async () => {
    const harness = createSettingsHarness([session], { refuse: 3, skipEcho: true });
    using _http = harness.installHttp();
    using _notification = stubGlobal("Notification", { permission: "granted" });
    await using screen = await renderMailboxSettings(harness);
    await expect.element(screen.getByRole("switch", { name: "Phone" })).toBeEnabled();
    let report = (_presence: DesktopMailPresence) => {};
    const presence = { name: "Studio", active: true };
    using _bridge = stubGlobal("desktopBridge", {
      onMailPresence: (listener: typeof report) => {
        report = listener;
        listener(presence);
        return () => {};
      },
    });
    using _timers = fakeTimers();
    const stop = startDesktopMailSync(screen.registry);
    try {
      for (const [i, delay] of [1_000, 2_000, 4_000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(harness.registrations).toHaveLength(i + 1);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(harness.registrations).toHaveLength(4);
      report({ ...presence, active: false });
      await vi.advanceTimersByTimeAsync(1);
      expect(harness.heartbeats).toEqual([{ id: harness.registrations[0]!.id, active: false }]);
    } finally {
      stop();
    }
  });

  it("sends a write-only Apple key and opens an empty form when replacing it", async () => {
    const harness = createSettingsHarness([
      {
        ...session,
        scopes: [...session.scopes, AuthAccessWriteScope, AuthProvidersManageScope],
      },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);
    await userEvent.click(screen.getByRole("button", { name: "Add Apple push key" }));
    const file = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const tooLarge = new File([new Uint8Array(8193)], "too-large.p8");
    using read = vi.spyOn(tooLarge, "text");
    await userEvent.upload(file, tooLarge);
    const keyId = page.getByLabelText("Key ID");
    const teamId = page.getByLabelText("Team ID");
    await keyId.fill("K".repeat(10));
    await teamId.fill("T".repeat(10));
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect
      .element(page.getByText("Could not save the Apple push key. Check the file and both IDs."))
      .toBeVisible();
    expect(harness.keys).toHaveLength(0);
    expect(read).not.toHaveBeenCalled();
    await userEvent.upload(file, new File(["example"], "example.p8"));
    await expect
      .element(page.getByText("Could not save the Apple push key. Check the file and both IDs."))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    const replace = screen.getByRole("button", { name: "Replace Apple push key" });
    await expect.element(replace).toBeVisible();
    expect(harness.keys).toHaveLength(1);
    expect(Object.values(harness.keys[0]!.key!).every(Redacted.isRedacted)).toBe(true);
    expect(screen.getByText("Needs a key").query()).toBeNull();
    await userEvent.click(replace);
    await expect.element(keyId).toHaveValue("");
    await expect.element(teamId).toHaveValue("");
    await expect.element(page.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("registers the install once and sends only presence on the next heartbeat", async () => {
    const harness = createSettingsHarness([session]);
    using _http = harness.installHttp();
    using _notification = stubGlobal("Notification", { permission: "granted" });
    await using screen = await renderMailboxSettings(harness);
    let report = (_presence: DesktopMailPresence) => {};
    const presence = { name: "Studio", active: true };
    using _bridge = stubGlobal("desktopBridge", {
      onMailPresence: (listener: typeof report) => {
        report = listener;
        listener(presence);
        return () => {};
      },
    });
    const stop = startDesktopMailSync(screen.registry);
    try {
      await expect.element(screen.getByRole("switch", { name: "Studio" })).toBeChecked();
      const id = harness.registrations[0]!.id;
      expect(screen.getByRole("button", { name: "Remove Studio" }).query()).toBeNull();
      expect(harness.registrations).toEqual([{ kind: "desktop", id, ...presence }]);
      report({ ...presence, active: false });
      await vi.waitFor(() => expect(harness.heartbeats).toEqual([{ id, active: false }]));
      expect(harness.registrations).toHaveLength(1);
      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [1, 2],
        opened: [2],
      });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: false,
          shown: [1, 2],
          opened: [2],
        }),
      );
      await runAtomCommand(screen.registry, removeDevice, { environmentId: DESK, input: { id } });
      await expect.element(screen.getByRole("switch", { name: "Studio" })).not.toBeInTheDocument();
      report(presence);
      await expect.element(screen.getByRole("switch", { name: "Studio" })).toBeChecked();
      expect(harness.registrations).toHaveLength(2);
      expect(harness.registrations[1]).toEqual(harness.registrations[0]);

      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [],
        unable: [7],
        alertsBlocked: true,
        attemptSeq: 2,
      });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          unable: [7],
          alertsBlocked: true,
          focused: expect.any(Boolean),
        }),
      );
      report({ ...presence, active: false });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: false,
          alertsBlocked: true,
          focused: expect.any(Boolean),
        }),
      );
      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [8],
        alertsBlocked: false,
        attemptSeq: 3,
      });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: false,
          shown: [8],
          alertsBlocked: false,
        }),
      );
      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [],
        unable: [6],
        alertsBlocked: true,
        attemptSeq: 1,
      });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: false,
          unable: [6],
        }),
      );
      report(presence);
      await vi.waitFor(() => expect(harness.heartbeats.at(-1)).toEqual({ id, active: true }));
    } finally {
      stop();
    }
  });

  it("reports focused changes only while blocked and clears alertsBlocked on recovery paths", async () => {
    const id = getDesktopId();
    const permission = { value: "granted" as NotificationPermission };
    using _notification = stubGlobal("Notification", {
      get permission() {
        return permission.value;
      },
    });
    let focused = false;
    using _focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    using _vis = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const openSystemSettings = vi.fn(async () => true);
    let report = (_presence: DesktopMailPresence) => {};
    const presence = { name: "Work Mac", active: true };
    using _bridge = stubGlobal("desktopBridge", {
      onMailPresence: (listener: typeof report) => {
        report = listener;
        listener(presence);
        return () => {};
      },
      getClientPlatform: () => "darwin",
      openSystemSettings,
    });
    const harness = createSettingsHarness([
      { ...session, notifications: { hasApnsKey: false, devices: [] } },
    ]);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness);
    const stop = startDesktopMailSync(screen.registry);
    try {
      await expect.element(screen.getByRole("switch", { name: "Work Mac" })).toBeChecked();
      focused = true;
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
      expect(harness.heartbeats).toHaveLength(0);

      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [],
        unable: [1],
        alertsBlocked: true,
        attemptSeq: 10,
      });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          unable: [1],
          alertsBlocked: true,
          focused: true,
        }),
      );

      focused = false;
      window.dispatchEvent(new Event("blur"));
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          alertsBlocked: true,
          focused: false,
        }),
      );

      harness.disconnect(DESK);
      await expect.element(screen.getByText("The mailbox machine can't be reached.")).toBeVisible();
      harness.reconnect(DESK);
      await vi.waitFor(() => expect(harness.registrations).toHaveLength(2));
      expect(harness.registrations[1]).toEqual({ kind: "desktop", id, ...presence });

      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [],
        unable: [2],
        alertsBlocked: true,
        attemptSeq: 20,
      });
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toMatchObject({
          id,
          unable: [2],
          alertsBlocked: true,
        }),
      );
      await userEvent.click(screen.getByRole("switch", { name: "Work Mac" }));
      await userEvent.click(screen.getByRole("switch", { name: "Work Mac" }));
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          alertsBlocked: false,
        }),
      );

      screen.registry.set(desktopMailShownAtom, {
        environmentId: DESK,
        shown: [],
        unable: [3],
        alertsBlocked: true,
        attemptSeq: 30,
      });
      await expect
        .element(screen.getByRole("button", { name: "Open System Settings" }))
        .toBeVisible();
      focused = true;
      await userEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          alertsBlocked: false,
        }),
      );
      await expect.element(screen.getByText("Notifications off")).not.toBeInTheDocument();

      focused = false;
      permission.value = "denied";
      report(presence);
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          alertsBlocked: true,
          focused: false,
        }),
      );
      permission.value = "granted";
      focused = true;
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() =>
        expect(harness.heartbeats.at(-1)).toEqual({
          id,
          active: true,
          alertsBlocked: false,
        }),
      );
    } finally {
      stop();
    }
  });

  it("reports alertsBlocked immediately on registration when browser notifications are denied", async () => {
    const harness = createSettingsHarness([session]);
    using _http = harness.installHttp();
    using _notification = stubGlobal("Notification", { permission: "denied" });
    await using screen = await renderMailboxSettings(harness);
    const presence = { name: "Studio", active: true };
    using _bridge = stubGlobal("desktopBridge", {
      onMailPresence: (listener: (value: DesktopMailPresence) => void) => {
        listener(presence);
        return () => {};
      },
    });
    const stop = startDesktopMailSync(screen.registry);
    try {
      await expect.element(screen.getByRole("switch", { name: "Studio" })).toBeChecked();
      const id = harness.registrations[0]!.id;
      expect(harness.registrations).toEqual([
        { kind: "desktop", id, ...presence, alertsBlocked: true, focused: expect.any(Boolean) },
      ]);
    } finally {
      stop();
    }
  });

  it("explains when notifications are off on this Mac, opens System Settings, and keeps browser push available remotely", async () => {
    const id = getDesktopId();
    const blockedMac = {
      id,
      kind: "desktop" as const,
      name: "Work Mac",
      active: true,
      connected: true,
      enabled: true,
      alertsBlocked: true,
    };

    {
      const openSystemSettings = vi.fn(async () => true);
      using _bridge = stubGlobal("desktopBridge", {
        onMailPresence: () => () => {},
        getClientPlatform: () => "darwin",
        openSystemSettings,
      });
      const harness = createSettingsHarness([
        { ...session, notifications: { hasApnsKey: false, devices: [blockedMac] } },
      ]);
      using _http = harness.installHttp();
      await using screen = await renderMailboxSettings(harness);
      await expect.element(screen.getByText("Notifications off")).toBeVisible();
      await expect
        .element(
          screen.getByText(
            "Notifications are off for T3 on this Mac. Turn on Allow Notifications for T3 Code in System Settings → Notifications.",
          ),
        )
        .toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
      expect(openSystemSettings).toHaveBeenCalledWith("notifications");
      await userEvent.click(screen.getByRole("switch", { name: "Work Mac" }));
      await expect.element(screen.getByText("Notifications off")).not.toBeInTheDocument();
    }

    {
      const harness = createSettingsHarness([
        { ...session, notifications: { hasApnsKey: false, devices: [blockedMac] } },
      ]);
      using _http = harness.installHttp();
      await using screen = await renderMailboxSettings(harness, makePushEnv().env);
      await expect.element(screen.getByText("Notifications off")).toBeVisible();
      await expect
        .element(
          screen.getByText(
            "Notifications are off for T3 on that computer. Allow notifications for T3 Code in its system settings.",
          ),
        )
        .toBeVisible();
      expect(screen.getByRole("button", { name: "Open System Settings" }).query()).toBeNull();
      await expect.element(screen.getByRole("heading", { name: "Notify me" })).toBeVisible();
      expect(screen.registry.get(canPushMailboxAtom)).toBe(true);
    }
  });
});

describe("MailboxSettings Notify me", () => {
  it("shows Notify me on a push-capable device, subscribes and unsubscribes on the mailbox machine", async () => {
    const harness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: false,
        mailboxPush: true,
      },
    ]);
    const { env, getActiveSubscription } = makePushEnv();
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness, env);

    await expect.element(screen.getByRole("heading", { name: "Mail" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Notify me" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Screened by" }).query()).toBeNull();

    const toggle = screen.getByRole("switch", { name: "Notify me" });
    await expect.element(toggle).toBeEnabled();
    await expect.element(toggle).not.toBeChecked();

    await userEvent.click(toggle);
    await expect.element(toggle).toBeChecked();
    expect(harness.pushSubscribes()).toHaveLength(1);
    expect(harness.pushSubscribes()[0]?.environmentId).toBe(DESK);
    expect(getActiveSubscription()?.endpoint).toBe("https://web.push.apple.com/QSettingsTest1");

    await userEvent.click(toggle);
    await expect.element(toggle).not.toBeChecked();
    expect(harness.pushUnsubscribes()).toEqual([
      {
        environmentId: DESK,
        input: { endpoint: "https://web.push.apple.com/QSettingsTest1" },
      },
    ]);
    expect(getActiveSubscription()).toBeNull();
  });

  it.each([
    [
      "not_home_screen",
      { standalone: false, pushManager: null, notificationPermission: null },
      "Add T3 Code to your Home Screen, then open it from there.",
    ],
    [
      "no_https",
      { isSecureContext: false, protocol: "http:", origin: "http://100.64.0.2:3780" },
      "Open T3 Code over HTTPS to turn on notifications.",
    ],
    [
      "permission_denied",
      { notificationPermission: "denied" as const },
      "Notifications are blocked. Allow them in your browser or system settings.",
    ],
  ] as const)("keeps Notify me visible with a hint for %s", async (_state, overrides, hint) => {
    const harness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: false,
        mailboxPush: true,
      },
    ]);
    const { env } = makePushEnv(overrides);
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness, env);

    await expect.element(screen.getByRole("switch", { name: "Notify me" })).toBeDisabled();
    await expect.element(screen.getByText(hint)).toBeVisible();
  });

  it("hides Notify me on desktop, unsupported browsers, and servers without mailboxPush", async () => {
    const pushReady = () =>
      createSettingsHarness([
        {
          environmentId: DESK,
          label: "Desk",
          primary: true,
          httpBaseUrl: window.location.origin,
          scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
          mailboxScreening: false,
          mailboxPush: true,
        },
      ]);

    const desktopHarness = pushReady();
    {
      const { env } = makePushEnv({ isDesktopApp: true, pushManager: null });
      using _http = desktopHarness.installHttp();
      await using screen = await renderMailboxSettings(desktopHarness, env);
      expect(screen.getByRole("heading", { name: "Notify me" }).query()).toBeNull();
      expect(screen.getByRole("heading", { name: "Mail" }).query()).toBeNull();
    }

    const unsupportedHarness = pushReady();
    {
      const { env } = makePushEnv({
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/135.0.0.0",
        platform: "Linux x86_64",
        maxTouchPoints: 0,
        standalone: false,
        pushManager: null,
      });
      using _http = unsupportedHarness.installHttp();
      await using screen = await renderMailboxSettings(unsupportedHarness, env);
      expect(screen.getByRole("heading", { name: "Notify me" }).query()).toBeNull();
      expect(screen.getByRole("heading", { name: "Mail" }).query()).toBeNull();
    }

    const oldServerHarness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: false,
        mailboxPush: false,
      },
    ]);
    {
      const { env } = makePushEnv();
      using _http = oldServerHarness.installHttp();
      await using screen = await renderMailboxSettings(oldServerHarness, env);
      expect(screen.getByRole("heading", { name: "Notify me" }).query()).toBeNull();
      expect(screen.getByRole("heading", { name: "Mail" }).query()).toBeNull();
    }
  });

  it("disables Notify me when the mailbox machine disconnects", async () => {
    const harness = createSettingsHarness([
      {
        environmentId: DESK,
        label: "Desk",
        primary: true,
        httpBaseUrl: window.location.origin,
        scopes: [AuthSettingsWriteScope, AuthOrchestrationOperateScope],
        mailboxScreening: false,
        mailboxPush: true,
      },
    ]);
    const { env } = makePushEnv();
    using _http = harness.installHttp();
    await using screen = await renderMailboxSettings(harness, env);

    const toggle = screen.getByRole("switch", { name: "Notify me" });
    await expect.element(toggle).toBeEnabled();

    harness.disconnect(DESK);
    await expect.element(toggle).toBeDisabled();
    await expect.element(screen.getByText("The mailbox machine can't be reached.")).toBeVisible();
  });
});
