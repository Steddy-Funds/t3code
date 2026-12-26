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
import { Persistence } from "@t3tools/client-runtime/platform";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { AssetUrlMinter } from "@t3tools/client-runtime/state/assets";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
import { EMPTY_MAIL_REPLY } from "@t3tools/client-runtime/state/mailReply";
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
  type MailSummary,
  type MailboxSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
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
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as Runtime from "~/lib/runtime";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import { MailboxPage } from "./MailboxPage";
import { clearHeldMails, getHeldMailIds } from "./mailSend";

const ENV_ID = EnvironmentId.make("mailbox-policy-question-test-env");
const OTHER_ENV_ID = EnvironmentId.make("mailbox-policy-question-other-env");
const BASE_TIME = "2026-12-25T20:00:00.000Z";
const UNDO_TIME = "2026-12-25T20:00:10.000Z";
const FUTURE_TIME = "2099-01-01T00:00:00.000Z";
const MOVED_THREAD_ID = ThreadId.make("thread-policy-moved");

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESCRIPTOR_INPUT = {
  environmentId: ENV_ID,
  label: "Office",
  platform: { os: "linux", arch: "x64" },
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    mailbox: true,
    mailboxScreening: true,
  },
} as const;

const ENCODED_DESCRIPTOR = Schema.encodeSync(ExecutionEnvironmentDescriptor)(
  Schema.decodeSync(ExecutionEnvironmentDescriptor)(DESCRIPTOR_INPUT),
);

const SERVER_CONFIG: ServerConfig = {
  ...Schema.decodeSync(ServerConfig)({
    environment: DESCRIPTOR_INPUT,
    auth: AUTH,
    cwd: "/workspace/policy-test",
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
  label: "Office",
  httpBaseUrl: window.location.origin,
  wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
});

const PREPARED: PreparedConnection = {
  environmentId: ENV_ID,
  label: "Office",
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

const toSummary = (detail: MailDetail): MailSummary => ({
  id: detail.id,
  revision: detail.revision,
  kind: detail.kind,
  title: detail.title,
  origin: detail.origin,
  sentAt: detail.sentAt,
  ...(detail.queuedAt === undefined ? {} : { queuedAt: detail.queuedAt }),
  status: detail.status,
  opened: detail.opened,
  questionCount: detail.questionCount,
  fileCount: detail.fileCount,
  ...(detail.risk === undefined ? {} : { risk: detail.risk }),
  ...(detail.amount === undefined ? {} : { amount: detail.amount }),
});

function makeMail(id: MailId, overrides: Partial<MailDetail> = {}): MailDetail {
  return {
    id,
    revision: 1,
    kind: "decision",
    title: "External staging token?",
    originalTitle: "External staging token?",
    origin: {
      arrivedOver: { via: "this_machine", machine: "Office" },
      claimed: {
        environmentId: ENV_ID,
        machine: "Office",
        origin: "external",
        client: "meridian-audit",
        project: { title: "northstar-api" },
      },
    },
    sentAt: BASE_TIME,
    queuedAt: BASE_TIME,
    status: { state: "open" },
    opened: true,
    questionCount: 0,
    fileCount: 0,
    written: null,
    questions: [],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [
      {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000501"),
        seq: 1,
        at: BASE_TIME,
        by: "agent",
        body: "Please approve staging access for Q4 evidence.",
        files: [],
      },
    ],
    about: [],
    closing: null,
    ...overrides,
  };
}

function createController() {
  const mails = new Map<MailId, MailDetail>();
  const subscribers = new Set<Queue.Queue<MailboxSnapshot>>();
  let replyCalls: MailReplyInput[] = [];
  let guidelinesText: string | null = null;
  let assetUrl: string | null = null;
  let closedRevision = 0;

  const snapshot = (): MailboxSnapshot => {
    const active = [...mails.values()].filter(({ status }) => status.state !== "closed");
    return {
      now: BASE_TIME,
      mails: active.map(toSummary),
      newIcons: {},
      counts: {
        open: active.filter(({ status }) => status.state === "open").length,
        incoming: active.filter(({ status }) => status.state === "incoming").length,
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
        const detail = mails.get(mailId);
        return detail === undefined
          ? Effect.fail(new MailNotFoundError({ mailId }))
          : Effect.succeed(detail);
      }),
    [WS_METHODS.mailboxReply]: (input: MailReplyInput) =>
      Effect.sync(() => {
        replyCalls.push(input);
        const [entry] = input.mails;
        const current = mails.get(entry.mailId)!;
        const policyOnly = isPolicyOnlyReply(current.messages, entry.reply);
        const nextSeq = current.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
        const userMessage: MailMessageView = {
          id: entry.messageId,
          seq: nextSeq,
          at: BASE_TIME,
          by: "user",
          lastSeen: entry.lastSeen,
          surface: input.surface,
          reply: entry.reply,
          undoUntil: UNDO_TIME,
          delivery: { reached: "not_yet" },
        };
        const nextStatus = policyOnly
          ? current.status
          : ({ state: "held", outcome: "answered", undoUntil: UNDO_TIME } as const);
        mails.set(entry.mailId, {
          ...current,
          revision: current.revision + 1,
          status: nextStatus,
          draft: null,
          messages: [...current.messages, userMessage],
        });
        publish();
        return { now: BASE_TIME, undoUntil: UNDO_TIME };
      }),
    [WS_METHODS.mailboxSaveDraft]: () => Effect.succeed({ outcome: "saved" as const, draft: null }),
    [WS_METHODS.mailboxOpened]: () => Effect.void,
    [WS_METHODS.mailboxLeft]: () => Effect.void,
    [WS_METHODS.mailboxGuidelines]: () =>
      Effect.sync(() => ({ text: guidelinesText, path: guidelinesText ? "spend.md" : null })),
    [WS_METHODS.assetsCreateUrl]: () =>
      Effect.suspend(() =>
        assetUrl === null
          ? Effect.never
          : Effect.succeed({ relativeUrl: assetUrl, expiresAt: 4102444800000 }),
      ),
  };

  const client = new Proxy(handlers, {
    get: (target, method: string) =>
      target[method] ??
      (() => {
        const rpc = WsRpcGroup.requests.get(method);
        return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
      }),
  }) as unknown as WsRpcProtocolClient;

  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed(SERVER_CONFIG),
    subscribeServerConfig: subscribeConfig,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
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
      const sessionRef = yield* SubscriptionRef.make(Option.some(session));
      const preparedRef = yield* SubscriptionRef.make(Option.some(PREPARED));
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
  const cachedServerConfigs = new Map<EnvironmentId, ServerConfig>();
  const cacheLayer = Layer.succeed(Persistence.EnvironmentCacheStore, {
    loadServerConfig: (environmentId: EnvironmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(cachedServerConfigs.get(environmentId))),
    saveServerConfig: (environmentId: EnvironmentId, config: ServerConfig) =>
      Effect.sync(() => {
        cachedServerConfigs.set(environmentId, config);
      }),
  } as unknown as Persistence.EnvironmentCacheStore["Service"]);
  const layer = Layer.mergeAll(
    Runtime.layer,
    cacheLayer,
    sessionsLayer,
    AssetUrlMinter.layer,
    EnvironmentServers.layer({}).pipe(
      Layer.provide(Layer.mergeAll(registryLayer, cacheLayer, sessionsLayer)),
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
    return {
      [Symbol.dispose]: () => {
        fetchSpy.mockRestore();
      },
    };
  };

  return {
    layer,
    start(
      initialMails: ReadonlyArray<MailDetail>,
      options?: { readonly guidelines?: string; readonly assetUrl?: string },
    ) {
      window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
      window.localStorage.removeItem("t3code:mail-drafts:v1");
      clearHeldMails();
      mails.clear();
      replyCalls = [];
      guidelinesText = options?.guidelines ?? null;
      assetUrl = options?.assetUrl ?? null;
      closedRevision = 0;
      for (const detail of initialMails) {
        mails.set(detail.id, detail);
      }
      publish();
      const http = installHttp();
      return {
        replyCalls: () => replyCalls,
        [Symbol.dispose]: () => {
          http[Symbol.dispose]();
          clearHeldMails();
          window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
          window.localStorage.removeItem("t3code:mail-drafts:v1");
        },
      };
    },
  };
}

const controller = createController();
const INITIAL_VALUES = [[connectionAtomRuntime.layer, controller.layer]] as const;

function ConnectionSetup({ children }: { readonly children: ReactNode }) {
  useAtomInitialValues(INITIAL_VALUES);
  return children;
}

function makeMailboxRouter(initialPath: string) {
  const rootRoute = createRootRoute({
    component: () => (
      <SidebarProvider defaultOpen={false}>
        <AnchoredToastProvider>
          <ToastProvider>
            <Outlet />
          </ToastProvider>
        </AnchoredToastProvider>
      </SidebarProvider>
    ),
  });
  const chatRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_chat",
    component: () => <Outlet />,
  });
  const mailboxIndexRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: "/mailbox",
    component: () => <MailboxPage />,
  });
  const mailRoute = createRoute({
    getParentRoute: () => chatRoute,
    path: "/mailbox/$mailId",
    component: function MailDetailRoute() {
      const { mailId } = mailRoute.useParams();
      return <MailboxPage mailId={mailId as MailId} />;
    },
  });
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: () => <div>Thread</div>,
  });
  const connectionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/connections",
    component: () => <div>Connections</div>,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([
      chatRoute.addChildren([mailboxIndexRoute, mailRoute]),
      threadRoute,
      connectionsRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

async function openMail(mailId: MailId) {
  const router = makeMailboxRouter(`/mailbox/${mailId}`);
  await router.load();
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <ConnectionSetup>
          <RouterProvider router={router} />
        </ConnectionSetup>
      </AppAtomRegistryProvider>,
      { router: false },
    ),
  );
  const owned = stack.move();
  return {
    screen,
    router,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

describe("Policy agent questions, money guidelines, and policy delivery notices", () => {
  it("separates the policy agent's question into its own region and omits a duplicate Policy agent heading", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000601");
    const agentQ1 = {
      id: "ip-pin",
      header: "IP pin",
      question: "Pin token to 198.51.100.42/32?",
      options: [{ label: "Yes" }, { label: "No" }],
    };
    const agentQ2 = {
      id: "ttl",
      header: "Expiry",
      question: "Expire automatically after 24 hours?",
      options: [{ label: "Yes" }, { label: "No" }],
    };
    const policyQ = {
      id: "policy-rule",
      header: "Policy agent",
      question: "Let read-only staging tokens pass without asking next time?",
      options: [{ label: "Always" }, { label: "Ask me" }],
      askedBy: "policy_agent" as const,
    };
    const detail = makeMail(mailId, {
      questionCount: 3,
      questions: [agentQ1, agentQ2, policyQ],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000611"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Please confirm the staging token parameters.",
          questions: [agentQ1, agentQ2, policyQ],
          files: [],
        },
      ],
    });

    using _run = controller.start([detail]);
    await using view = await openMail(mailId);

    const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
    await expect.element(policyRegion).toBeVisible();
    await expect
      .element(policyRegion.getByText("Goes to your policy thread, not meridian-audit"))
      .toBeVisible();
    await expect
      .element(
        policyRegion.getByText("Let read-only staging tokens pass without asking next time?"),
      )
      .toBeVisible();
    await expect.element(policyRegion.getByRole("button", { name: "Always" })).toBeVisible();
    expect(policyRegion.element().querySelector('[data-slot="toggle-group"]')).toBeNull();
    expect(policyRegion.getByText("Policy agent", { exact: true }).elements()).toHaveLength(1);

    await expect.element(view.screen.getByText("Pin token to 198.51.100.42/32?")).toBeVisible();
    await expect
      .element(view.screen.getByText("Expire automatically after 24 hours?"))
      .toBeVisible();
    expect(view.screen.container.querySelectorAll('[data-slot="toggle-group"]')).toHaveLength(2);
    expect(policyRegion.getByText("Pin token to 198.51.100.42/32?").query()).toBeNull();
  });

  it("keeps the mail open when answering only the policy agent's question", async () => {
    const firstId = MailId.make("00000000-0000-4000-8000-000000000602");
    const nextId = MailId.make("00000000-0000-4000-8000-000000000603");
    const agentQ = {
      id: "grant-token",
      header: "Staging token",
      question: "Grant the 24-hour staging token?",
      options: [{ label: "Approve" }, { label: "Deny" }],
    };
    const policyQ = {
      id: "standing-rule",
      header: "Standing rule",
      question: "Approve read-only staging tokens automatically next time?",
      options: [{ label: "Always allow" }, { label: "Keep asking" }],
      askedBy: "policy_agent" as const,
    };
    const firstMail = makeMail(firstId, {
      questionCount: 2,
      questions: [agentQ, policyQ],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000612"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Requesting staging token.",
          questions: [agentQ, policyQ],
          files: [],
        },
      ],
    });
    const nextMail = makeMail(nextId, {
      title: "Second queued mail",
      originalTitle: "Second queued mail",
    });

    using run = controller.start([firstMail, nextMail]);
    await using view = await openMail(firstId);

    const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
    await expect.element(policyRegion).toBeVisible();

    await userEvent.click(policyRegion.getByRole("button", { name: "Always allow" }));
    const sendButton = view.screen.getByRole("button", { name: "Send", exact: true });
    await expect.element(sendButton).toBeEnabled();
    await userEvent.click(sendButton);

    await vi.waitFor(() => {
      expect(run.replyCalls()).toHaveLength(1);
    });
    expect(run.replyCalls()[0]?.mails[0]?.reply.answers).toEqual({
      "standing-rule": { picked: ["Always allow"] },
    });

    expect(view.router.state.location.pathname).toBe(`/mailbox/${firstId}`);
    expect(getHeldMailIds().has(firstId)).toBe(false);

    const conversation = view.screen.getByRole("list", { name: "Conversation" });
    await expect.element(conversation.getByText("Policy agent · Standing rule")).toBeVisible();
    await expect.element(conversation.getByText("Always allow")).toBeVisible();
    await expect.element(conversation.getByRole("button", { name: "Undo" })).toBeVisible();
    expect(view.screen.getByRole("status").query()).toBeNull();

    await expect.element(policyRegion.getByText("Always allow")).toBeVisible();
    expect(policyRegion.getByRole("button", { name: "Always allow" }).query()).toBeNull();
    await expect.element(view.screen.getByRole("button", { name: "Approve" })).toBeEnabled();
  });

  it("shows spend guidelines when a non-money mail carries an amount", async () => {
    const withAmountId = MailId.make("00000000-0000-4000-8000-000000000604");
    const withoutAmountId = MailId.make("00000000-0000-4000-8000-000000000605");
    const withAmount = makeMail(withAmountId, {
      kind: "decision",
      amount: "$420",
      title: "Renew staging WAF tier",
    });
    const withoutAmount = makeMail(withoutAmountId, {
      kind: "decision",
      title: "Rename staging endpoint",
    });

    using _run = controller.start([withAmount, withoutAmount], {
      guidelines: "Anything over $250 needs written sign-off.",
    });

    {
      await using view = await openMail(withAmountId);
      const trigger = view.screen.getByRole("button", { name: /Spend guidelines/u });
      await expect.element(trigger).toBeVisible();
      await userEvent.click(trigger);
      await expect
        .element(view.screen.getByText("Anything over $250 needs written sign-off."))
        .toBeVisible();
    }

    {
      await using view = await openMail(withoutAmountId);
      await expect
        .element(view.screen.getByRole("heading", { level: 1, name: "Rename staging endpoint" }))
        .toBeVisible();
      expect(view.screen.getByRole("button", { name: /Spend guidelines/u }).query()).toBeNull();
    }
  });

  it("shows policyAnswer delivery outcomes without duplicating lines on policy-only replies", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000606");
    const agentQ = {
      id: "approve",
      header: "Approval",
      question: "Approve request?",
      options: [{ label: "Yes" }, { label: "No" }],
    };
    const policyQ1 = {
      id: "rule-1",
      header: "Rule one",
      question: "Auto-allow rule one?",
      options: [{ label: "Yes" }, { label: "No" }],
      askedBy: "policy_agent" as const,
    };
    const policyQ2 = {
      id: "rule-2",
      header: "Rule two",
      question: "Auto-allow rule two?",
      options: [{ label: "Yes" }, { label: "No" }],
      askedBy: "policy_agent" as const,
    };
    const policyQ3 = {
      id: "rule-3",
      header: "Rule three",
      question: "Auto-allow rule three?",
      options: [{ label: "Yes" }, { label: "No" }],
      askedBy: "policy_agent" as const,
    };
    const policyQ4 = {
      id: "rule-4",
      header: "Rule four",
      question: "Auto-allow rule four?",
      options: [{ label: "Yes" }, { label: "No" }],
      askedBy: "policy_agent" as const,
    };
    const detail = makeMail(mailId, {
      status: { state: "closed", outcome: "answered", closedAt: BASE_TIME },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000621"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Review request.",
          questions: [agentQ, policyQ1, policyQ2, policyQ3, policyQ4],
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000622"),
          seq: 2,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: { [policyQ1.id]: { picked: ["Yes"] } },
          },
          delivery: { reached: "nobody", at: BASE_TIME, reason: "thread_deleted" },
          policyAnswer: { reached: "nobody", at: BASE_TIME, reason: "thread_deleted" },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000623"),
          seq: 3,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: { [policyQ2.id]: { picked: ["No"] } },
          },
          delivery: {
            reached: "moved_thread",
            at: BASE_TIME,
            thread: { environmentId: ENV_ID, threadId: MOVED_THREAD_ID },
          },
          policyAnswer: {
            reached: "moved_thread",
            at: BASE_TIME,
            thread: { environmentId: ENV_ID, threadId: MOVED_THREAD_ID },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000624"),
          seq: 4,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            text: "Go ahead.",
            answers: {
              [agentQ.id]: { picked: ["Yes"] },
              [policyQ3.id]: { picked: ["Yes"] },
            },
          },
          delivery: { reached: "nobody", at: BASE_TIME, reason: "thread_deleted" },
          policyAnswer: { reached: "nobody", at: BASE_TIME, reason: "thread_deleted" },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000625"),
          seq: 5,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            text: "Approved for today.",
            answers: { [policyQ4.id]: { picked: ["No"] } },
          },
          delivery: { reached: "thread", at: BASE_TIME },
          policyAnswer: { reached: "nobody", at: BASE_TIME, reason: "thread_deleted" },
        },
      ],
    });

    using _run = controller.start([detail]);
    await using view = await openMail(mailId);

    const items = view.screen.getByRole("list", { name: "Conversation" }).getByRole("listitem");
    const policyOnlyNobody = items.nth(0);
    await expect
      .element(
        policyOnlyNobody.getByText(
          "Your answer to the policy agent reached nobody: its thread was deleted",
        ),
      )
      .toBeVisible();
    expect(
      policyOnlyNobody
        .getByText("Your answer to the policy agent reached nobody: its thread was deleted")
        .elements(),
    ).toHaveLength(1);
    expect(
      policyOnlyNobody.getByText("This reached nobody: its thread was deleted").query(),
    ).toBeNull();

    const policyOnlyMoved = items.nth(1);
    await expect
      .element(
        policyOnlyMoved.getByRole("link", {
          name: "Your answer to the policy agent went to its thread's new place",
        }),
      )
      .toBeVisible();

    const mixedBothNobody = items.nth(2);
    await expect
      .element(mixedBothNobody.getByText("This reached nobody: its thread was deleted"))
      .toBeVisible();
    await expect
      .element(
        mixedBothNobody.getByText(
          "Your answer to the policy agent reached nobody: its thread was deleted",
        ),
      )
      .toBeVisible();

    const mixedPolicyOnlyNobody = items.nth(3);
    await expect
      .element(
        mixedPolicyOnlyNobody.getByText(
          "Your answer to the policy agent reached nobody: its thread was deleted",
        ),
      )
      .toBeVisible();
    expect(
      mixedPolicyOnlyNobody.getByText("This reached nobody: its thread was deleted").query(),
    ).toBeNull();
  });

  it("shows a withdrawal reason attributed to the agent and omits it when absent", async () => {
    const withReasonId = MailId.make("00000000-0000-4000-8000-000000000607");
    const withoutReasonId = MailId.make("00000000-0000-4000-8000-000000000608");
    const withReason = makeMail(withReasonId, {
      status: { state: "closed", outcome: "withdrawn", closedAt: BASE_TIME },
      closing: {
        outcome: "withdrawn",
        closedAt: BASE_TIME,
        reason: "CI check failed on commit a4f91c",
      },
    });
    const withoutReason = makeMail(withoutReasonId, {
      status: { state: "closed", outcome: "withdrawn", closedAt: BASE_TIME },
      closing: {
        outcome: "withdrawn",
        closedAt: BASE_TIME,
      },
    });

    using _run = controller.start([withReason, withoutReason]);

    {
      await using view = await openMail(withReasonId);
      const alert = view.screen.getByRole("alert");
      await expect.element(alert).toBeVisible();
      await expect.element(alert.getByText(/Withdrawn by meridian-audit/u)).toBeVisible();
      await expect
        .element(alert.getByText('Agent\'s note: "CI check failed on commit a4f91c"'))
        .toBeVisible();
    }

    {
      await using view = await openMail(withoutReasonId);
      const alert = view.screen.getByRole("alert");
      await expect.element(alert).toBeVisible();
      await expect.element(alert.getByText(/Withdrawn by meridian-audit/u)).toBeVisible();
      expect(alert.getByText(/Agent's note:/u).query()).toBeNull();
    }
  });

  it("shows link-access waits immediately with thread and Connections links", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000609");
    const policyQ = {
      id: "rule-wait",
      header: "Rule",
      question: "Allow next time?",
      options: [{ label: "Yes" }, { label: "No" }],
      askedBy: "policy_agent" as const,
    };
    const detail = makeMail(mailId, {
      status: { state: "closed", outcome: "answered", closedAt: FUTURE_TIME },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000631"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Waiting on link access.",
          questions: [policyQ],
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000632"),
          seq: 2,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: { ...EMPTY_MAIL_REPLY, text: "First reply" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "link_access",
              thread: { environmentId: ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000633"),
          seq: 3,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: { ...EMPTY_MAIL_REPLY, text: "Second reply" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "link_access",
              thread: { environmentId: OTHER_ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000634"),
          seq: 4,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: { [policyQ.id]: { picked: ["Yes"] } },
          },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "link_access",
              thread: { environmentId: ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
          policyAnswer: { reached: "not_yet" },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000635"),
          seq: 5,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: { ...EMPTY_MAIL_REPLY, text: "Plain pending reply" },
          delivery: { reached: "not_yet" },
        },
      ],
    });

    using _run = controller.start([detail]);
    await using view = await openMail(mailId);

    const items = view.screen.getByRole("list", { name: "Conversation" }).getByRole("listitem");

    const knownMachineWait = items.nth(0);
    await expect
      .element(knownMachineWait.getByText(/Waiting: the link to Office refused this answer/u))
      .toBeVisible();
    await expect.element(knownMachineWait.getByRole("link", { name: "Thread" })).toBeVisible();
    await expect.element(knownMachineWait.getByRole("link", { name: "Connections" })).toBeVisible();

    const unknownMachineWait = items.nth(1);
    await expect
      .element(unknownMachineWait.getByText(/Waiting: another machine's link refused this answer/u))
      .toBeVisible();
    expect(unknownMachineWait.getByRole("link", { name: "Thread" }).query()).toBeNull();
    await expect
      .element(unknownMachineWait.getByRole("link", { name: "Connections" }))
      .toBeVisible();

    const policyOnlyWait = items.nth(2);
    await expect
      .element(
        policyOnlyWait.getByText(
          /Your answer to the policy agent waits: the link to Office refused it/u,
        ),
      )
      .toBeVisible();
    await expect.element(policyOnlyWait.getByRole("link", { name: "Thread" })).toBeVisible();
    await expect.element(policyOnlyWait.getByRole("link", { name: "Connections" })).toBeVisible();

    const plainPending = items.nth(3);
    await expect.element(plainPending.getByText("Plain pending reply")).toBeVisible();
    expect(plainPending.getByText(/Goes to Office when it's back/u).query()).toBeNull();
  });

  it("shows both a policy agent question and a composer panel, keeping the panel open after a policy-only reply", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000610");
    const panel = { title: "Pick slot", height: 140, page: { file: "slots.html" } };
    const policyQ = {
      id: "auto-slot",
      header: "Standing rule",
      question: "Allow off-peak slot picks without asking next time?",
      options: [{ label: "Always allow" }, { label: "Keep asking" }],
      askedBy: "policy_agent" as const,
    };
    const detail = makeMail(mailId, {
      questionCount: 1,
      questions: [policyQ],
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000641"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Pick a deployment slot.",
          questions: [policyQ],
          panel,
          files: [
            {
              name: panel.page.file,
              sha256: "c".repeat(64),
              bytes: 240,
              mimeType: "text/html",
              state: "here",
              page: { title: panel.title, height: panel.height },
            },
          ],
        },
      ],
    });
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body>
        <button type="button" onclick="window.t3Fill('Slot B')">Slot B</button>
      </body></html>`,
      { composerPanel: true },
    );
    const { url: panelPath } = (await (
      await fetch("/__test-panel/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ html }),
      })
    ).json()) as { url: string };
    const panelUrl = new URL(panelPath, window.location.href).href;

    using run = controller.start([detail], { assetUrl: panelUrl });
    await using view = await openMail(mailId);

    const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
    await expect.element(policyRegion).toBeVisible();
    await expect
      .element(policyRegion.getByText("Allow off-peak slot picks without asking next time?"))
      .toBeVisible();

    const frame = page.getByTitle("Pick slot", { exact: true });
    await expect.element(frame).toBeVisible();

    await userEvent.click(policyRegion.getByRole("button", { name: "Always allow" }));
    const sendButton = view.screen.getByRole("button", { name: "Send", exact: true });
    await expect.element(sendButton).toBeEnabled();
    await userEvent.click(sendButton);

    await vi.waitFor(() => {
      expect(run.replyCalls()).toHaveLength(1);
    });
    expect(run.replyCalls()[0]?.mails[0]?.reply.answers).toEqual({
      "auto-slot": { picked: ["Always allow"] },
    });
    expect(view.router.state.location.pathname).toBe(`/mailbox/${mailId}`);
    expect(getHeldMailIds().has(mailId)).toBe(false);

    await expect.element(frame).toBeVisible();
    const picker = page.frameLocator(page.frameLocator(frame).getByTitle("Pick slot", { exact: true }));
    await picker.getByRole("button", { name: "Slot B", exact: true }).click();
    const editor = view.screen.getByRole("textbox", { name: /Reply to/u });
    await expect.element(editor).toHaveValue("Slot B");

    await userEvent.click(sendButton);
    await vi.waitFor(() => {
      expect(run.replyCalls()).toHaveLength(2);
    });
    expect(run.replyCalls()[1]?.mails[0]?.reply.text).toBe("Slot B");
  });
});
