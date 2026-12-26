import { useAtomInitialValues } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { AssetUrlMinter } from "@t3tools/client-runtime/state/assets";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  MailId,
  MailMessageId,
  MailNotFoundError,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type MailDetail,
  type MailInput,
  type MailMessageView,
  type MailReplyInput,
  type MailSetScopeInput,
  type MailSummary,
  type MailboxSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcSchema } from "effect/rpc";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as ConnectionStorage from "~/connection/storage";
import * as Runtime from "~/lib/runtime";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useThreadWaitingMailCount, useWaitingMailCount } from "~/state/mailbox";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import { MailQueue } from "./MailQueue";
import { MailboxPage } from "./MailboxPage";
import { ThreadMailboxPanel } from "./ThreadMailboxPanel";

const ENV_ID = EnvironmentId.make("root-thread-mailbox-test-env");
const BASE_TIME = "2026-12-25T20:00:00.000Z";
const ROOT_THREAD_ID = ThreadId.make("thread-checkout-refactor");
const OTHER_ROOT_ID = ThreadId.make("thread-billing-migration");
const CHILD_THREAD_ID = ThreadId.make("thread-parser-subagent");
const GLOBAL_MAIL_ID = MailId.make("11111111-1111-4111-8111-111111111111");
const THREAD_MAIL_ID = MailId.make("22222222-2222-4222-8222-222222222222");
const ESCALATED_MAIL_ID = MailId.make("33333333-3333-4333-8333-333333333333");

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESCRIPTOR_INPUT = {
  environmentId: ENV_ID,
  label: "Workstation",
  platform: { os: "linux", arch: "x64" },
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    mailbox: true,
    fileAttachments: { maxUploadBytes: 10_000_000 },
  },
} as const;

const ENCODED_DESCRIPTOR = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeSync(ExecutionEnvironmentDescriptor)(DESCRIPTOR_INPUT),
);

const SERVER_CONFIG: ServerConfig = {
  ...Schema.decodeSync(ServerConfig)({
    environment: DESCRIPTOR_INPUT,
    auth: AUTH,
    cwd: "/workspace/acme",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/.t3/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
    },
    settings: {
      mailbox: {
        environmentId: null,
        screenerThreadId: null,
        spendGuidelinesPath: null,
      },
    },
    threadSnapshotPagination: true,
    threadResumeCompletionMarker: true,
    shellResumeCompletionMarker: true,
  }),
  keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
};

const TARGET = new PrimaryConnectionTarget({
  environmentId: ENV_ID,
  label: "Workstation",
  httpBaseUrl: window.location.origin,
  wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
});

const PREPARED: PreparedConnection = {
  environmentId: ENV_ID,
  label: "Workstation",
  httpBaseUrl: window.location.origin,
  socketUrl: window.location.origin.replace(/^http/, "ws"),
  httpAuthorization: null,
  target: TARGET,
};

const CATALOG_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const ROOT_THREAD = {
  environmentId: ENV_ID,
  threadId: ROOT_THREAD_ID,
  title: "Checkout refactor",
};

const OTHER_ROOT_THREAD = {
  environmentId: ENV_ID,
  threadId: OTHER_ROOT_ID,
  title: "Billing migration",
};

interface StoredMail {
  detail: MailDetail;
  revision: number;
}

const makeMail = (input: {
  readonly id: MailId;
  readonly title: string;
  readonly body: string;
  readonly scope: "global" | "thread";
  readonly senderThreadId: ThreadId;
  readonly senderTitle: string;
  readonly rootThread?: typeof ROOT_THREAD;
  readonly escalation?: {
    readonly at: string;
    readonly by: "agent" | "user";
    readonly reason?: string;
  };
  readonly queuedAt: string;
}): StoredMail => {
  const firstMessage: MailMessageView = {
    id: MailMessageId.make(input.id),
    seq: 1,
    at: input.queuedAt,
    by: "agent",
    body: input.body,
    files: [],
  };
  return {
    revision: 1,
    detail: {
      id: input.id,
      revision: 1,
      kind: "decision",
      scope: input.scope,
      ...(input.rootThread === undefined ? {} : { rootThread: input.rootThread }),
      ...(input.escalation === undefined ? {} : { escalation: input.escalation }),
      title: input.title,
      originalTitle: input.title,
      origin: {
        arrivedOver: { via: "this_machine", machine: "Workstation" },
        claimed: {
          environmentId: ENV_ID,
          machine: "Workstation",
          origin: "internal",
          thread: { threadId: input.senderThreadId, title: input.senderTitle },
        },
      },
      sentAt: input.queuedAt,
      queuedAt: input.queuedAt,
      status: { state: "open" },
      opened: false,
      questionCount: 0,
      fileCount: 0,
      written: null,
      questions: [],
      combined: [],
      actions: [],
      panel: null,
      predictions: {},
      draft: null,
      messages: [firstMessage],
      about: [],
      closing: null,
    },
  };
};

const toSummary = ({ detail, revision }: StoredMail): MailSummary => ({
  id: detail.id,
  revision,
  kind: detail.kind,
  ...(detail.scope === undefined ? {} : { scope: detail.scope }),
  ...(detail.rootThread === undefined ? {} : { rootThread: detail.rootThread }),
  ...(detail.escalation === undefined ? {} : { escalation: detail.escalation }),
  title: detail.title,
  origin: detail.origin,
  sentAt: detail.sentAt,
  ...(detail.queuedAt === undefined ? {} : { queuedAt: detail.queuedAt }),
  status: detail.status,
  opened: detail.opened,
  questionCount: detail.questionCount,
  fileCount: detail.fileCount,
});

function createScopedMailboxController() {
  const mails = new Map<MailId, StoredMail>();
  const subscribers = new Set<Queue.Queue<MailboxSnapshot>>();
  let closedRevision = 0;
  let scopeCalls: Array<MailSetScopeInput> = [];
  let replyCalls: Array<MailReplyInput> = [];

  const snapshot = (): MailboxSnapshot => {
    const active = [...mails.values()].filter(({ detail }) => detail.status.state !== "closed");
    const globalMails = active
      .filter(({ detail }) => (detail.scope ?? "global") === "global")
      .map(toSummary);
    const threadMails = active.filter(({ detail }) => detail.scope === "thread").map(toSummary);
    return {
      now: BASE_TIME,
      mails: globalMails,
      threadMails,
      newIcons: {},
      counts: {
        open: globalMails.filter(({ status }) => status.state === "open").length,
        incoming: globalMails.filter(({ status }) => status.state === "incoming").length,
      },
      closedRevision,
      stuck: [],
    };
  };

  const publish = () => {
    const next = snapshot();
    for (const queue of subscribers) {
      Queue.offerUnsafe(queue, next);
    }
  };

  const makeSession = (): RpcSession => {
    const subscribeConfig = () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config: SERVER_CONFIG }),
        Stream.never,
      );

    const handlers: Record<string, (input: never) => unknown> = {
      [WS_METHODS.subscribeServerConfig]: subscribeConfig,
      [WS_METHODS.mailboxSubscribe]: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<MailboxSnapshot>();
            yield* Queue.offer(queue, snapshot());
            subscribers.add(queue);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                subscribers.delete(queue);
              }),
            );
            return Stream.fromQueue(queue);
          }),
        ),
      [WS_METHODS.mailboxGet]: ({ mailId }: MailInput) =>
        Effect.suspend(() => {
          const stored = mails.get(mailId);
          return stored === undefined
            ? Effect.fail(new MailNotFoundError({ mailId }))
            : Effect.succeed(stored.detail);
        }),
      [WS_METHODS.mailboxSetScope]: (input: MailSetScopeInput) =>
        Effect.suspend(() => {
          scopeCalls.push(input);
          const stored = mails.get(input.mailId);
          if (stored === undefined) {
            return Effect.fail(new MailNotFoundError({ mailId: input.mailId }));
          }
          const escalation =
            input.scope === "global"
              ? {
                  at: "2026-12-25T20:05:00.000Z",
                  by: "user" as const,
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                }
              : null;
          stored.revision += 1;
          const { escalation: _, ...rest } = stored.detail;
          stored.detail = {
            ...rest,
            revision: stored.revision,
            scope: input.scope,
            ...(escalation === null ? {} : { escalation }),
          };
          publish();
          return Effect.succeed({
            scope: input.scope,
            changed: true,
            escalation,
          });
        }),
      [WS_METHODS.mailboxReply]: (input: MailReplyInput) =>
        Effect.suspend(() => {
          replyCalls.push(input);
          const [entry] = input.mails;
          const stored = mails.get(entry.mailId);
          if (stored === undefined) {
            return Effect.fail(new MailNotFoundError({ mailId: entry.mailId }));
          }
          stored.revision += 1;
          closedRevision += 1;
          stored.detail = {
            ...stored.detail,
            revision: stored.revision,
            status: { state: "closed", outcome: "answered", closedAt: BASE_TIME },
            messages: [
              ...stored.detail.messages,
              {
                id: entry.messageId,
                seq: 2,
                at: BASE_TIME,
                by: "user",
                lastSeen: entry.lastSeen,
                surface: input.surface,
                reply: entry.reply,
                delivery: { reached: "thread", at: BASE_TIME },
              },
            ],
          };
          publish();
          return Effect.succeed({ now: BASE_TIME, undoUntil: BASE_TIME });
        }),
      [WS_METHODS.mailboxClosed]: () => Effect.succeed({ mails: [], icons: {}, nextCursor: null }),
      [WS_METHODS.mailboxOpened]: () => Effect.void,
      [WS_METHODS.mailboxLeft]: () => Effect.void,
      [WS_METHODS.mailboxSaveDraft]: () => Effect.void,
      [WS_METHODS.mailboxGuidelines]: () => Effect.succeed({ text: null }),
    };

    const client = new Proxy(handlers, {
      get: (target, method: string) =>
        target[method] ??
        (() => {
          const rpc = WsRpcGroup.requests.get(method);
          return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
        }),
    }) as unknown as WsRpcProtocolClient;

    return {
      client,
      initialConfig: Effect.succeed(SERVER_CONFIG),
      subscribeServerConfig: subscribeConfig,
      ready: Effect.void,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    };
  };

  const registryLayer = Layer.effect(
    EnvironmentRegistry.EnvironmentRegistry,
    Effect.gen(function* () {
      const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
      });
      const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        Option.some(makeSession()),
      );
      const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some(PREPARED),
      );
      const entriesRef = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map([[ENV_ID, CATALOG_ENTRY]]));
      const networkRef = yield* SubscriptionRef.make<"online" | "offline">("online");
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: stateRef,
        session: sessionRef,
        prepared: preparedRef,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const provideStream = <A, E, R>(_id: unknown, stream: Stream.Stream<A, E, R>) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      return EnvironmentRegistry.EnvironmentRegistry.of({
        entries: entriesRef,
        networkStatus: networkRef,
        run: <A, E, R>(_id: unknown, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        runStream: provideStream,
        followStream: provideStream,
        stateChanges: () => SubscriptionRef.changes(stateRef),
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    }),
  );

  const sessionsLayer = EnvironmentSessions.layer.pipe(Layer.provide(registryLayer));
  const layer = Layer.mergeAll(
    Runtime.layer,
    AssetUrlMinter.layer,
    ConnectionStorage.layer,
    sessionsLayer,
    EnvironmentServers.layer().pipe(
      Layer.provide(Layer.mergeAll(registryLayer, ConnectionStorage.layer, sessionsLayer)),
    ),
    registryLayer,
  );

  const installHttp = (): Disposable => {
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (url.origin !== window.location.origin) return realFetch(input, init);
      if (url.pathname === "/.well-known/t3/environment") {
        return new Response(JSON.stringify(ENCODED_DESCRIPTOR), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/auth/session") {
        return new Response(
          JSON.stringify({
            authenticated: true,
            auth: AUTH,
            scopes: AuthStandardClientScopes,
            sessionMethod: "browser-session-cookie",
            expiresAt: "2099-01-01T00:00:00.000Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });
    return { [Symbol.dispose]: () => fetchSpy.mockRestore() };
  };

  return {
    layer,
    start() {
      window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
      window.localStorage.removeItem("t3code:mail-drafts:v1");
      mails.clear();
      scopeCalls = [];
      replyCalls = [];
      mails.set(
        GLOBAL_MAIL_ID,
        makeMail({
          id: GLOBAL_MAIL_ID,
          title: "Approve billing rate limit",
          body: "Should we raise the webhook retry cap?",
          scope: "global",
          senderThreadId: OTHER_ROOT_ID,
          senderTitle: "Billing migration",
          rootThread: OTHER_ROOT_THREAD,
          queuedAt: "2026-12-25T19:50:00.000Z",
        }),
      );
      mails.set(
        THREAD_MAIL_ID,
        makeMail({
          id: THREAD_MAIL_ID,
          title: "Keep legacy parser fallback?",
          body: "Two edge cases still hit the fallback tokenizer.",
          scope: "thread",
          senderThreadId: CHILD_THREAD_ID,
          senderTitle: "Parser subagent",
          rootThread: ROOT_THREAD,
          queuedAt: "2026-12-25T19:55:00.000Z",
        }),
      );
      mails.set(
        ESCALATED_MAIL_ID,
        makeMail({
          id: ESCALATED_MAIL_ID,
          title: "Cutover needs payment key sign-off",
          body: "Ready to switch the checkout webhook endpoint.",
          scope: "global",
          senderThreadId: CHILD_THREAD_ID,
          senderTitle: "Parser subagent",
          rootThread: ROOT_THREAD,
          escalation: {
            at: "2026-12-25T19:58:00.000Z",
            by: "agent",
            reason: "Blocks checkout cutover",
          },
          queuedAt: "2026-12-25T19:58:00.000Z",
        }),
      );
      publish();
      const http = installHttp();
      return {
        scopeCalls: () => scopeCalls,
        replyCalls: () => replyCalls,
        [Symbol.dispose]: () => {
          http[Symbol.dispose]();
          window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
          window.localStorage.removeItem("t3code:mail-drafts:v1");
        },
      };
    },
  };
}

const controller = createScopedMailboxController();
const INITIAL_VALUES = [[connectionAtomRuntime.layer, controller.layer]] as const;

function Setup({ children }: { readonly children: ReactNode }) {
  useAtomInitialValues(INITIAL_VALUES);
  return children;
}

function CountProbe() {
  const globalCount = useWaitingMailCount();
  const threadCount = useThreadWaitingMailCount(scopeThreadRef(ENV_ID, ROOT_THREAD_ID));
  return (
    <div data-testid="count-probe">
      <span>{`Global:${globalCount}`}</span>
      <span>{`Thread:${threadCount}`}</span>
    </div>
  );
}

function makeRouter(initialPath: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <SidebarProvider defaultOpen={false}>
        <AnchoredToastProvider>
          <ToastProvider>
            <CountProbe />
            <Outlet />
          </ToastProvider>
        </AnchoredToastProvider>
      </SidebarProvider>
    ),
  });
  const mailboxIndexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/mailbox",
    component: () => <MailboxPage />,
  });
  const mailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/mailbox/$mailId",
    component: function MailDetailRoute() {
      const { mailId } = mailRoute.useParams();
      return (
        <div className="flex h-[640px] w-[1100px]">
          <aside className="flex w-72 shrink-0 flex-col border-e">
            <MailQueue />
          </aside>
          <div className="min-w-0 flex-1">
            <MailboxPage mailId={mailId as MailId} />
          </div>
        </div>
      );
    },
  });
  const threadPanelRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/thread-panel",
    component: () => (
      <div className="h-[640px] w-[420px]">
        <ThreadMailboxPanel threadRef={scopeThreadRef(ENV_ID, ROOT_THREAD_ID)} />
      </div>
    ),
  });
  const threadStubRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: () => <div>Thread view</div>,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([
      mailboxIndexRoute,
      mailRoute,
      threadPanelRoute,
      threadStubRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

describe("root-thread mailbox UI separation and scope transitions", () => {
  it("shows thread-scoped mail in ThreadMailboxPanel without inflating global count and escalates in place", async () => {
    using mailbox = controller.start();
    const router = makeRouter("/thread-panel");
    await router.load();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={router} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect.element(screen.getByText("Global:2")).toBeVisible();
    await expect.element(screen.getByText("Thread:1")).toBeVisible();
    await expect.element(screen.getByText("Keep legacy parser fallback?")).toBeVisible();
    expect(screen.getByText("Approve billing rate limit").query()).toBeNull();

    await screen.getByText("Keep legacy parser fallback?").click();
    await expect
      .element(screen.getByText("Two edge cases still hit the fallback tokenizer."))
      .toBeVisible();

    await screen.getByRole("button", { name: "Escalate to global" }).click();

    await vi.waitFor(() => expect(mailbox.scopeCalls()).toHaveLength(1));
    expect(mailbox.scopeCalls()[0]).toEqual({
      mailId: THREAD_MAIL_ID,
      scope: "global",
    });
    await expect.element(screen.getByText("Global:3")).toBeVisible();
    await expect.element(screen.getByText("Thread:0")).toBeVisible();
  });

  it("shows escalated root-thread provenance, quiet thread jump section, and demotion in Global Mailbox", async () => {
    using mailbox = controller.start();
    const router = makeRouter(`/mailbox/${ESCALATED_MAIL_ID}`);
    await router.load();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={router} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect.element(screen.getByText("Global:2")).toBeVisible();
    await expect.element(screen.getByText("Thread:1")).toBeVisible();
    await expect
      .element(screen.getByText("Cutover needs payment key sign-off").first())
      .toBeVisible();
    await expect.element(screen.getByText("Approve billing rate limit")).toBeVisible();
    expect(screen.getByText("Keep legacy parser fallback?").query()).toBeNull();

    await expect.element(screen.getByText("Thread mailboxes")).toBeVisible();
    await expect
      .element(
        screen
          .getByRole("region", { name: "Thread mailboxes" })
          .getByRole("button", { name: /Checkout refactor/u }),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Checkout refactor" })).toBeVisible();

    await screen.getByRole("button", { name: /Move to Checkout refactor mailbox/u }).click();

    await vi.waitFor(() => expect(mailbox.scopeCalls()).toHaveLength(1));
    expect(mailbox.scopeCalls()[0]).toEqual({
      mailId: ESCALATED_MAIL_ID,
      scope: "thread",
    });
    await expect.element(screen.getByText("Global:1")).toBeVisible();
    await expect.element(screen.getByText("Thread:2")).toBeVisible();
  });
});
