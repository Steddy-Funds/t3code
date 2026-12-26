import { RegistryProvider } from "@effect/atom-react";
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
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  EMPTY_SHELL_STATE,
  EnvironmentShells,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  ProviderInstanceId,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type AuthEnvironmentScope,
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
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcSchema } from "effect/rpc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as ConnectionStorage from "~/connection/storage";
import * as Runtime from "~/lib/runtime";

import { render } from "../../../test/render";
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

function createSettingsHarness(specs: ReadonlyArray<TestEnvironmentInput>) {
  const updates: Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }> = [];
  const scopesByOrigin = new Map<string, ReadonlyArray<AuthEnvironmentScope>>();
  const shellsByEnv = new Map<EnvironmentId, EnvironmentShellState>();
  let disconnectQueue: Queue.Queue<EnvironmentId> | null = null;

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

        const handlers: Record<string, (input: never) => unknown> = {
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

        const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
          Option.some(session),
        );
        sessionRefs.set(spec.environmentId, sessionRef);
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
      const queue = yield* Queue.unbounded<EnvironmentId>();
      disconnectQueue = queue;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (disconnectQueue === queue) disconnectQueue = null;
        }),
      );
      yield* Stream.fromQueue(queue).pipe(
        Stream.runForEach((id) => {
          const stateRef = stateRefs.get(id);
          const sessionRef = sessionRefs.get(id);
          if (stateRef === undefined || sessionRef === undefined) return Effect.void;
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
  const shellsLayer = Layer.succeed(EnvironmentShells.EnvironmentShells, {
    changes: (environmentId: EnvironmentId) =>
      Stream.concat(Stream.make(shellsByEnv.get(environmentId) ?? EMPTY_SHELL_STATE), Stream.never),
  });

  const layer = Layer.mergeAll(
    Runtime.layer,
    ConnectionStorage.layer,
    sessionsLayer,
    EnvironmentServers.layer().pipe(
      Layer.provide(Layer.mergeAll(registryLayer, ConnectionStorage.layer, sessionsLayer)),
    ),
    shellsLayer,
    registryLayer,
  );

  const installHttp = (): Disposable => {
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
            scopes,
            sessionMethod: "browser-session-cookie",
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
      },
    };
  };

  return {
    layer,
    updates: () => updates,
    disconnect: (id: EnvironmentId) => {
      if (disconnectQueue !== null) Queue.offerUnsafe(disconnectQueue, id);
    },
    installHttp,
  };
}

function renderMailboxSettings(harness: ReturnType<typeof createSettingsHarness>) {
  return render(
    <RegistryProvider initialValues={[[connectionAtomRuntime.layer, harness.layer as never]]}>
      <TooltipProvider>
        <ToastProvider>
          <AnchoredToastProvider>
            <MailboxSettings />
          </AnchoredToastProvider>
        </ToastProvider>
      </TooltipProvider>
    </RegistryProvider>,
  );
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
