import { mailSigningFixture } from "./mailSigning.testkit";
import { useAtomInitialValues } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { Persistence } from "@t3tools/client-runtime/platform";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AssetUrlMinter } from "@t3tools/client-runtime/state/assets";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  askedMailQuestion,
  isPolicyAgentQuestion,
  isPolicyOnlyReply,
} from "@t3tools/client-runtime/state/mailQuestions";
import { EMPTY_MAIL_REPLY, isUsersTurn } from "@t3tools/client-runtime/state/mailReply";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  MailFileHash,
  MailId,
  MailMessageId,
  MailNotFoundError,
  MailNotYourTurnError,
  MessageId,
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
  type MailUndoInput,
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

import { DAY_AND_TIME, openPanel } from "../../../test/composerPanel";
import { render } from "../../../test/render";
import { clearThreadMessageJump, pendingThreadMessageJump } from "../chat/threadMessageJump";
import { SidebarProvider } from "../ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import { MailboxPage } from "./MailboxPage";
import { clearHeldMails, getHeldMailIds } from "./mailSend";

const ENV_ID = EnvironmentId.make("mailbox-policy-question-test-env");
const STUDIO_ENV_ID = EnvironmentId.make("mailbox-policy-question-studio-env");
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
    mailboxSignedReplies: true,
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

const STUDIO_SERVER_CONFIG: ServerConfig = {
  ...SERVER_CONFIG,
  environment: Schema.decodeSync(ExecutionEnvironmentDescriptor)({
    ...DESCRIPTOR_INPUT,
    environmentId: STUDIO_ENV_ID,
    label: "Studio",
  }),
  settings: {
    ...SERVER_CONFIG.settings,
    mailbox: {
      environmentId: ENV_ID,
      screenerThreadId: null,
      spendGuidelinesPath: null,
    },
  },
};

const STUDIO_TARGET = new BearerConnectionTarget({
  environmentId: STUDIO_ENV_ID,
  label: "Studio",
  connectionId: "studio-conn",
});

const STUDIO_PREPARED: PreparedConnection = {
  environmentId: STUDIO_ENV_ID,
  label: "Studio",
  httpBaseUrl: window.location.origin,
  socketUrl: window.location.origin.replace(/^http/, "ws"),
  httpAuthorization: null,
  target: STUDIO_TARGET,
};

const STUDIO_CATALOG_ENTRY: ConnectionCatalogEntry = {
  target: STUDIO_TARGET,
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

const LONG_WORDS = Array.from(
  { length: 8 },
  (_, till) => `Till ${till + 1} gets the new receipt once the one before it ran a full day.`,
).join(" ");

function textNodeWith(root: Element, words: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const { currentNode } = walker;
    if (currentNode instanceof Text && currentNode.data.includes(words)) return currentNode;
  }
  throw new Error(`No text with "${words}"`);
}

function leftOf(text: Text, index: number): number {
  const range = document.createRange();
  range.setStart(text, index);
  range.setEnd(text, index + 1);
  return range.getBoundingClientRect().left;
}

function makeReturnedMail(id: MailId, overrides: Partial<MailDetail> = {}): MailDetail {
  return makeMail(id, {
    status: { state: "closed", outcome: "returned", closedAt: BASE_TIME },
    closing: {
      outcome: "returned",
      closedAt: BASE_TIME,
      policyAgentWords: "The user already said.",
    },
    ...overrides,
  });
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
      Effect.suspend(() => {
        const [entry] = input.mails;
        const current = mails.get(entry.mailId)!;
        const policyOnly = isPolicyOnlyReply(current.messages, entry.reply);
        const hasAgentAnswer = Object.keys(entry.reply.answers).some(
          (id) => !isPolicyAgentQuestion(askedMailQuestion(current.messages, id)),
        );
        const takesTurn = entry.reply.action !== undefined || hasAgentAnswer;
        if (takesTurn && !isUsersTurn(current)) {
          return Effect.fail(new MailNotYourTurnError({ mailId: entry.mailId }));
        }
        replyCalls.push(input);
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
        if (current.status.state === "closed" || nextStatus.state === "closed") {
          closedRevision += 1;
        }
        publish();
        return Effect.succeed({ now: BASE_TIME, undoUntil: UNDO_TIME });
      }),
    [WS_METHODS.mailboxUndo]: (input: MailUndoInput) =>
      Effect.sync(() => {
        for (const { mailId, messageId } of input.mails) {
          const current = mails.get(mailId);
          if (current === undefined) continue;
          const removed = current.messages.find((message) => message.id === messageId);
          const policyOnly =
            removed?.by === "user" && isPolicyOnlyReply(current.messages, removed.reply);
          const nextStatus = policyOnly ? current.status : ({ state: "open" } as const);
          const [first, ...rest] = current.messages.filter((message) => message.id !== messageId);
          if (first === undefined) continue;
          mails.set(mailId, {
            ...current,
            revision: current.revision + 1,
            status: nextStatus,
            messages: [first, ...rest],
          });
          if (current.status.state === "closed" || nextStatus.state === "closed") {
            closedRevision += 1;
          }
        }
        publish();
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

  const subscribeStudioConfig = () =>
    Stream.concat(
      Stream.make({ version: 1 as const, type: "snapshot" as const, config: STUDIO_SERVER_CONFIG }),
      Stream.never,
    );

  const studioClient = new Proxy(
    { [WS_METHODS.subscribeServerConfig]: subscribeStudioConfig } as Record<
      string,
      (input: never) => unknown
    >,
    {
      get: (target, method: string) =>
        target[method] ??
        (() => {
          const rpc = WsRpcGroup.requests.get(method);
          return rpc && RpcSchema.isStreamSchema(rpc.successSchema) ? Stream.never : Effect.never;
        }),
    },
  ) as unknown as WsRpcProtocolClient;

  const studioSession: RpcSession = {
    client: studioClient,
    initialConfig: Effect.succeed(STUDIO_SERVER_CONFIG),
    subscribeServerConfig: subscribeStudioConfig,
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
      const studioSessionRef = yield* SubscriptionRef.make(Option.some(studioSession));
      const studioPreparedRef = yield* SubscriptionRef.make(Option.some(STUDIO_PREPARED));
      const entriesRef = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(
        new Map([
          [ENV_ID, CATALOG_ENTRY],
          [STUDIO_ENV_ID, STUDIO_CATALOG_ENTRY],
        ]),
      );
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
      const studioSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: STUDIO_TARGET,
        state: stateRef,
        session: studioSessionRef,
        prepared: studioPreparedRef,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const supervisorFor = (id: unknown) => (id === STUDIO_ENV_ID ? studioSupervisor : supervisor);
      const provideStream = <A, E, R>(id: unknown, stream: Stream.Stream<A, E, R>) =>
        Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisorFor(id),
        );
      return EnvironmentRegistry.EnvironmentRegistry.of({
        entries: entriesRef,
        networkStatus: networkRef,
        run: <A, E, R>(id: unknown, effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisorFor(id),
          ),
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
    mailSigningFixture().layer,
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
        updateMail: (detail: MailDetail) => {
          mails.set(detail.id, detail);
          if (detail.status.state === "closed") closedRevision += 1;
          publish();
        },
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
  const identityRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/identity",
    component: () => <div>Identity</div>,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([
      chatRoute.addChildren([mailboxIndexRoute, mailRoute]),
      threadRoute,
      connectionsRoute,
      identityRoute,
    ]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

async function desktopViewport() {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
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
    const policyThreadId = ThreadId.make("policy-original-asker");
    const firstMail = makeMail(firstId, {
      policyTarget: { questionId: policyQ.id, threadId: policyThreadId },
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
    const answer = run.replyCalls()[0]!.mails[0];
    expect(answer.reply.answers).toEqual({
      "standing-rule": { picked: ["Always allow"] },
    });
    expect(answer.signature).toBeUndefined();
    expect(answer.policySignature?.statement).toMatchObject({
      id: `mail-reply:policy-agent:${answer.messageId}`,
      kind: "mail-reply",
      to: { environmentId: ENV_ID, threadId: policyThreadId },
      files: [],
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

  it("says a returned mail was answered with the user's words and links to their message", async () => {
    await using _viewport = await desktopViewport();
    const mailId = MailId.make("00000000-0000-4000-8000-000000000671");
    const words = "Till 4 first, then the rest";
    const saidIn = {
      environmentId: STUDIO_ENV_ID,
      threadId: ThreadId.make("thread-till-rollout"),
      messageId: MessageId.make("message-till-4"),
    };
    using run = controller.start([
      makeReturnedMail(mailId, {
        returnedWith: {
          userWords: words,
          message: words,
          at: BASE_TIME,
          saidIn,
          threadTitle: "Till rollout",
          machine: "Studio",
        },
      }),
    ]);
    await using view = await openMail(mailId);
    const alert = view.screen.getByRole("alert");
    await expect
      .element(
        alert.getByText(
          /Answered by your policy agent, with your words: "Till 4 first, then the rest" · [^·]+ ago · Till rollout$/u,
        ),
      )
      .toBeVisible();
    await expect.element(alert.getByRole("button", { name: "Dismiss" })).toBeVisible();
    expect(alert.getByRole("button", { name: "Show more" }).query()).toBeNull();

    await view.screen.getByRole("textbox").fill("No, till 2 first");
    await view.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() =>
      expect(run.replyCalls().map(({ mails }) => mails[0].reply.text)).toEqual([
        "No, till 2 first",
      ]),
    );
  });

  it("jumps to the message where the user said the words", async () => {
    await using _viewport = await desktopViewport();
    const mailId = MailId.make("00000000-0000-4000-8000-000000000672");
    const saidIn = {
      environmentId: STUDIO_ENV_ID,
      threadId: ThreadId.make("thread-till-rollout"),
      messageId: MessageId.make("message-till-4"),
    };
    using _run = controller.start([
      makeReturnedMail(mailId, {
        returnedWith: {
          userWords: "Till 4 first",
          message: "Till 4 first",
          at: BASE_TIME,
          saidIn,
          threadTitle: "Till rollout",
          machine: "Studio",
        },
      }),
    ]);
    await using view = await openMail(mailId);
    await view.screen.getByRole("alert").getByRole("link", { name: "Till rollout" }).click();
    await expect.element(view.screen.getByText("Thread", { exact: true })).toBeVisible();
    expect(view.router.state.location.pathname).toBe(`/${STUDIO_ENV_ID}/${saidIn.threadId}`);
    expect(pendingThreadMessageJump(scopedThreadKey(saidIn))?.messageId).toBe(saidIn.messageId);
    clearThreadMessageJump();
  });

  it("folds long words and opens the whole message with the policy agent's note, over the summary and the original", async () => {
    await using _viewport = await desktopViewport();
    const mailId = MailId.make("00000000-0000-4000-8000-000000000673");
    const words = LONG_WORDS;
    const message = `About the receipts.\n\n${words}\n\nAsk me before the shop in the station.`;
    using _run = controller.start([
      makeReturnedMail(mailId, {
        title: "Order of the tills",
        written: {
          title: "Order of the tills",
          message: "Which till goes first?",
          writtenBy: "haiku",
        },
        returnedWith: {
          userWords: words,
          message,
          at: BASE_TIME,
          saidIn: {
            environmentId: OTHER_ENV_ID,
            threadId: ThreadId.make("thread-elsewhere"),
            messageId: MessageId.make("message-elsewhere"),
          },
          threadTitle: "Receipts",
          machine: "Shop laptop",
          note: "The station shop isn't in this order.",
        },
      }),
    ]);
    await using view = await openMail(mailId);
    const alert = view.screen.getByRole("alert");
    const line = alert.getByText(`Answered by your policy agent, with your words: "${words}"`);
    const isCut = () => line.element().scrollHeight > line.element().clientHeight + 1;
    await expect.element(line).toBeVisible();
    expect(isCut()).toBe(true);
    await expect.element(alert.getByText(/[^·]+ ago · Shop laptop/u)).toBeVisible();
    expect(alert.getByRole("link").query()).toBeNull();
    expect(alert.element().textContent).not.toContain("Ask me before the shop in the station.");

    await view.screen.getByRole("button", { name: "Request details" }).click();
    await page.getByRole("button", { name: "Original message" }).click();
    await expect.element(view.screen.getByText("Showing original message")).toBeVisible();
    await expect.element(line).toBeVisible();

    await alert.getByRole("button", { name: "Show more" }).click();
    expect(isCut()).toBe(false);
    expect(alert.element().textContent).toContain(message);
    await expect
      .element(alert.getByText("Policy agent's note: \"The station shop isn't in this order.\""))
      .toBeVisible();

    await alert.getByRole("button", { name: "Show less" }).click();
    expect(isCut()).toBe(true);
    expect(alert.element().textContent).not.toContain("Policy agent's note");
  });

  it("shows what the user quoted or was asked quieter than their own words", async () => {
    await using _viewport = await desktopViewport();
    const mailId = MailId.make("00000000-0000-4000-8000-000000000675");
    const message = [
      "Q: Which till goes first?",
      "",
      "Till 2 is at the entrance.",
      "A: Till 4 first",
      "",
      "> Till 2 sees the most customers.",
      "Not that one. See ⟦receipt.png⟧ for why.",
    ].join("\n");
    using _run = controller.start([
      makeReturnedMail(mailId, {
        returnedWith: {
          userWords: "Till 4 first",
          message,
          at: BASE_TIME,
          saidIn: {
            environmentId: STUDIO_ENV_ID,
            threadId: ThreadId.make("thread-till-rollout"),
            messageId: MessageId.make("message-till-4"),
          },
          threadTitle: "",
          machine: "Studio",
        },
      }),
    ]);
    await using view = await openMail(mailId);
    const alert = view.screen.getByRole("alert");
    await expect.element(alert.getByRole("link", { name: "Open message" })).toBeVisible();
    await alert.getByRole("button", { name: "Show more" }).click();
    const whole = alert.getByText(/^Q: Which till goes first\?.*for why\.$/su);
    await expect.element(whole).toBeVisible();
    expect(whole.element().textContent).toBe(message);
    const quiet = getComputedStyle(whole.element()).color;
    const parts = Array.from(whole.element().children, (part) => ({
      text: part.textContent.trim(),
      isQuiet: getComputedStyle(part).color === quiet,
    })).filter(({ text }) => text !== "");
    expect(parts).toEqual([
      { text: "Q: Which till goes first?", isQuiet: true },
      { text: "Till 2 is at the entrance.", isQuiet: true },
      { text: "A: Till 4 first", isQuiet: false },
      { text: "> Till 2 sees the most customers.", isQuiet: true },
      { text: "Not that one. See", isQuiet: false },
      { text: "⟦receipt.png⟧", isQuiet: true },
      { text: "for why.", isQuiet: false },
    ]);
  });

  it("keeps an override character in the words, the machine or the note from turning the rest", async () => {
    await using _viewport = await desktopViewport();
    const mailId = MailId.make("00000000-0000-4000-8000-000000000678");
    using _run = controller.start([
      makeReturnedMail(mailId, {
        returnedWith: {
          userWords: "Till 4 \u202Efirst",
          message: "Till 4 \u202Efirst",
          at: BASE_TIME,
          saidIn: {
            environmentId: OTHER_ENV_ID,
            threadId: ThreadId.make("thread-elsewhere"),
            messageId: MessageId.make("message-elsewhere"),
          },
          threadTitle: "Receipts",
          machine: "Shop \u202Elaptop",
          note: "Only \u202Etill 4",
        },
      }),
    ]);
    await using view = await openMail(mailId);
    const alert = view.screen.getByRole("alert");
    await alert.getByRole("button", { name: "Show more" }).click();
    await expect.element(alert.getByText(/^Policy agent's note: /u)).toBeVisible();
    expect(alert.element().textContent.split("Till 4")).toHaveLength(2);
    const time = textNodeWith(alert.element(), " ago");
    expect(leftOf(time, 0)).toBeLessThan(leftOf(time, time.data.length - 1));
    const words = textNodeWith(alert.element(), "Till 4");
    expect(leftOf(words, words.data.length - 1)).toBeLessThan(
      leftOf(words, words.data.indexOf("f")),
    );
    expect(leftOf(words, 0)).toBeLessThan(leftOf(time, 0));
  });

  it("offers no pick, action or panel once an open mail is returned, only a reply in words", async () => {
    await using _viewport = await desktopViewport();
    const mailId = MailId.make("00000000-0000-4000-8000-000000000676");
    const question = {
      id: "first-till",
      header: "First till",
      question: "Which till goes first?",
      options: [{ label: "Till 2" }, { label: "Till 4" }],
    };
    const actions = [{ id: "hold", label: "Hold all tills" }];
    const panel = {
      title: "Till order",
      height: 160,
      page: { file: "tills.html" },
    };
    const asks = {
      questionCount: 1,
      questions: [question],
      actions,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000677"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Two tills are ready.",
          questions: [question],
          actions,
          panel,
          files: [
            {
              name: panel.page.file,
              sha256: MailFileHash.make("d".repeat(64)),
              bytes: 240,
              mimeType: "text/html",
              state: "here",
              page: { title: panel.title, height: panel.height },
            },
          ],
        },
      ],
    } satisfies Partial<MailDetail>;
    using run = controller.start([makeMail(mailId, asks)]);
    await using view = await openMail(mailId);
    const option = view.screen.getByRole("button", { name: "Till 4" });
    const action = view.screen.getByRole("button", { name: "Hold all tills" });
    const agentPanel = view.screen.getByRole("region", { name: "Till order" });
    await expect.element(action).toBeVisible();
    await expect.element(agentPanel).toBeVisible();
    await option.click();
    await expect.element(option).toHaveAttribute("aria-pressed", "true");

    run.updateMail(makeReturnedMail(mailId, { ...asks, revision: 2 }));
    await expect
      .element(view.screen.getByRole("alert").getByText(/^Answered by your policy agent · /u))
      .toBeVisible();
    await expect.element(option).toBeDisabled();
    expect(action.query()).toBeNull();
    expect(agentPanel.query()).toBeNull();
    expect(view.screen.getByRole("button", { name: "Done", exact: true }).query()).toBeNull();

    await view.screen.getByRole("textbox").fill("No, till 2 first");
    await view.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() =>
      expect(run.replyCalls().map(({ mails }) => mails[0].reply)).toEqual([
        { ...EMPTY_MAIL_REPLY, text: "No, till 2 first" },
      ]),
    );
  });

  it("says who answered a returned mail that came without the words", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000674");
    using _run = controller.start([makeReturnedMail(mailId)]);
    await using view = await openMail(mailId);
    const alert = view.screen.getByRole("alert");
    await expect
      .element(alert.getByText(/^Answered by your policy agent · [^·]+ ago$/u))
      .toBeVisible();
    expect(alert.getByRole("button", { name: "Show more" }).query()).toBeNull();
    await expect.element(alert.getByRole("button", { name: "Dismiss" })).toBeVisible();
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

  it("shows signed-only waits across plain, policy, T3, and closed mails, links when openable, and clears on delivery", async () => {
    const plainMailId = MailId.make("00000000-0000-4000-8000-000000000680");
    const closedMailId = MailId.make("00000000-0000-4000-8000-000000000681");
    const t3MailId = MailId.make("00000000-0000-4000-8000-000000000682");
    const agentQ = {
      id: "deploy-go",
      header: "Deploy",
      question: "Ship to staging?",
      options: [{ label: "Ship" }, { label: "Hold" }],
    };
    const policyQ = {
      id: "rule-signed-only",
      header: "Rule",
      question: "Allow next time?",
      options: [{ label: "Yes" }, { label: "No" }],
      askedBy: "policy_agent" as const,
    };
    const plainDetail = makeMail(plainMailId, {
      status: { state: "open" },
      questions: [agentQ, policyQ],
      questionCount: 2,
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000683"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Waiting on signed-only settings.",
          questions: [agentQ, policyQ],
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000684"),
          seq: 2,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: { ...EMPTY_MAIL_REPLY, text: "Known machine reply" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000685"),
          seq: 3,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: { ...EMPTY_MAIL_REPLY, text: "Unknown machine reply" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: OTHER_ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000686"),
          seq: 4,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: { [policyQ.id]: { picked: ["Yes"] } },
          },
          delivery: { reached: "thread", at: BASE_TIME },
          policyAnswer: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: STUDIO_ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000687"),
          seq: 5,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: {
              [agentQ.id]: { picked: ["Ship"] },
              [policyQ.id]: { picked: ["No"] },
            },
          },
          delivery: { reached: "thread", at: BASE_TIME },
          policyAnswer: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: OTHER_ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
      ],
    });
    const closedDetail = makeMail(closedMailId, {
      status: { state: "closed", outcome: "answered", closedAt: FUTURE_TIME },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000688"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Closed mail with waiting answer.",
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000689"),
          seq: 2,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: { ...EMPTY_MAIL_REPLY, text: "Approved release" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: STUDIO_ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
      ],
    });
    const t3Detail = makeMail(t3MailId, {
      status: { state: "closed", outcome: "answered", closedAt: FUTURE_TIME },
      origin: {
        arrivedOver: { via: "this_machine", machine: "Office" },
        claimed: {
          environmentId: ENV_ID,
          machine: "Office",
          origin: "t3",
        },
      },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000690"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Scheduled run paused.",
          actions: [
            { id: "reply-thread", label: "Continue thread" },
            { id: "pause-schedule", label: "Pause schedule" },
            { id: "resume-limit", label: "Go on" },
          ],
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000691"),
          seq: 2,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            action: { id: "reply-thread", label: "Continue thread" },
          },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: ENV_ID, threadId: MOVED_THREAD_ID },
            },
          },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000692"),
          seq: 3,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            action: { id: "pause-schedule", label: "Pause schedule" },
          },
          delivery: { reached: "thread", at: BASE_TIME },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000693"),
          seq: 4,
          at: FUTURE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            action: { id: "resume-limit", label: "Go on" },
          },
          delivery: { reached: "not_yet" },
        },
      ],
    });

    using run = controller.start([plainDetail, closedDetail, t3Detail]);

    {
      await using view = await openMail(plainMailId);
      const items = view.screen.getByRole("list", { name: "Conversation" }).getByRole("listitem");

      const knownMachineWait = items.nth(0);
      await expect
        .element(knownMachineWait.getByText(/Waiting: Office takes only signed messages/u))
        .toBeVisible();
      await expect.element(knownMachineWait.getByRole("link", { name: "Thread" })).toBeVisible();
      const signedOnlyLink = knownMachineWait.getByRole("link", { name: "Signed only" });
      await expect.element(signedOnlyLink).toBeVisible();
      expect(signedOnlyLink.element().getAttribute("href")).toBe(
        "/settings/identity#identity-machines",
      );

      const unknownMachineWait = items.nth(1);
      await expect
        .element(
          unknownMachineWait.getByText(/Waiting: another machine takes only signed messages/u),
        )
        .toBeVisible();
      expect(unknownMachineWait.getByRole("link", { name: "Thread" }).query()).toBeNull();
      expect(unknownMachineWait.getByRole("link", { name: "Signed only" }).query()).toBeNull();

      const policyKnownWait = items.nth(2);
      await expect
        .element(
          policyKnownWait.getByText(
            /Your answer to the policy agent waits: Studio takes only signed messages/u,
          ),
        )
        .toBeVisible();
      const policyThreadLink = policyKnownWait.getByRole("link", { name: "Thread" });
      await expect.element(policyThreadLink).toBeVisible();
      expect(policyThreadLink.element().getAttribute("href")).toContain(STUDIO_ENV_ID);
      await expect
        .element(policyKnownWait.getByRole("link", { name: "Signed only" }))
        .toBeVisible();

      const mixedPolicyUnknownWait = items.nth(3);
      await expect
        .element(
          mixedPolicyUnknownWait.getByText(
            /Your answer to the policy agent waits: another machine takes only signed messages/u,
          ),
        )
        .toBeVisible();
      expect(mixedPolicyUnknownWait.getByRole("link", { name: "Thread" }).query()).toBeNull();
      expect(mixedPolicyUnknownWait.getByRole("link", { name: "Signed only" }).query()).toBeNull();

      await userEvent.click(signedOnlyLink);
      await expect.element(view.screen.getByText("Identity")).toBeVisible();
      expect(view.router.state.location.pathname).toBe("/settings/identity");
      expect(view.router.state.location.hash).toBe("identity-machines");
    }

    {
      await using view = await openMail(closedMailId);
      const item = view.screen
        .getByRole("list", { name: "Conversation" })
        .getByRole("listitem")
        .nth(0);
      await expect
        .element(item.getByText(/Waiting: Studio takes only signed messages/u))
        .toBeVisible();
      await expect.element(item.getByRole("link", { name: "Signed only" })).toBeVisible();

      const [first, waiting] = closedDetail.messages;
      if (waiting?.by !== "user") {
        throw new Error("Expected closed mail reply message");
      }
      run.updateMail({
        ...closedDetail,
        revision: closedDetail.revision + 1,
        messages: [
          first,
          {
            ...waiting,
            delivery: { reached: "thread", at: FUTURE_TIME },
          },
        ],
      });

      await expect.element(item.getByText(/takes only signed messages/u)).not.toBeInTheDocument();
      expect(item.getByRole("link", { name: "Signed only" }).query()).toBeNull();
    }

    {
      await using view = await openMail(t3MailId);
      const items = view.screen.getByRole("list", { name: "Conversation" }).getByRole("listitem");

      const waitingClick = items.nth(0);
      await expect
        .element(waitingClick.getByText(/Waiting: Office takes only signed messages/u))
        .toBeVisible();
      await expect.element(waitingClick.getByRole("link", { name: "Thread" })).toBeVisible();
      await expect.element(waitingClick.getByRole("link", { name: "Signed only" })).toBeVisible();

      const t3OnlyDone = items.nth(1);
      await expect.element(t3OnlyDone.getByText("Pause schedule")).toBeVisible();
      expect(t3OnlyDone.getByText(/takes only signed messages/u).query()).toBeNull();
      expect(t3OnlyDone.getByRole("link", { name: "Signed only" }).query()).toBeNull();

      const t3OnlyPending = items.nth(2);
      await expect.element(t3OnlyPending.getByText("Go on")).toBeVisible();
      expect(t3OnlyPending.getByText(/takes only signed messages/u).query()).toBeNull();
      expect(t3OnlyPending.getByRole("link", { name: "Signed only" }).query()).toBeNull();
    }
  });

  it("keeps policy questions answerable off the user's turn while locking agent questions and chips", async () => {
    const reopenedId = MailId.make("00000000-0000-4000-8000-000000000641");
    const draftedId = MailId.make("00000000-0000-4000-8000-000000000642");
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
    const reopenedMail = makeMail(reopenedId, {
      status: { state: "closed", outcome: "answered", closedAt: BASE_TIME },
      questionCount: 2,
      questions: [agentQ, policyQ],
      actions: [{ id: "approve", label: "Approve" }],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000651"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Requesting staging token.",
          questions: [agentQ, policyQ],
          actions: [{ id: "approve", label: "Approve" }],
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000652"),
          seq: 2,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            action: { id: "approve", label: "Approve" },
          },
          delivery: { reached: "thread", at: BASE_TIME },
        },
      ],
    });
    const draftedMail = makeMail(draftedId, {
      questionCount: 2,
      questions: [agentQ, policyQ],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000653"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Requesting another staging token.",
          questions: [agentQ, policyQ],
          files: [],
        },
      ],
    });

    using run = controller.start([reopenedMail, draftedMail]);

    {
      await using view = await openMail(reopenedId);
      const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
      await expect.element(policyRegion).toBeVisible();
      await expect.element(view.screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      await expect.element(view.screen.getByRole("button", { name: "Deny" })).toBeDisabled();
      expect(view.screen.getByRole("button", { name: "Done", exact: true }).query()).toBeNull();
      await expect.element(view.screen.getByRole("button", { name: "0/1 question" })).toBeVisible();

      const alwaysButton = policyRegion.getByRole("button", { name: /Always allow/u });
      await expect.element(alwaysButton).toBeEnabled();
      await userEvent.click(alwaysButton);
      await expect.element(view.screen.getByRole("button", { name: "1/1 question" })).toBeVisible();

      const sendButton = view.screen.getByRole("button", { name: "Send", exact: true });
      await expect.element(sendButton).toBeEnabled();
      await userEvent.click(sendButton);

      await vi.waitFor(() => {
        expect(run.replyCalls()).toHaveLength(1);
      });
      expect(run.replyCalls()[0]?.mails[0]?.reply.answers).toEqual({
        [policyQ.id]: { picked: ["Always allow"] },
      });
      await expect
        .element(view.screen.getByRole("list", { name: "Conversation" }).getByText("Always allow"))
        .toBeVisible();
    }

    {
      await using view = await openMail(draftedId);
      const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
      await expect.element(policyRegion).toBeVisible();
      await userEvent.click(view.screen.getByRole("button", { name: "Approve" }));
      await userEvent.click(policyRegion.getByRole("button", { name: "Always allow" }));

      run.updateMail({
        ...draftedMail,
        revision: 2,
        status: { state: "held", outcome: "answered", undoUntil: UNDO_TIME },
        messages: [
          ...draftedMail.messages,
          {
            id: MailMessageId.make("00000000-0000-4000-8000-000000000654"),
            seq: 2,
            at: BASE_TIME,
            by: "user",
            lastSeen: 1,
            surface: "desktop",
            reply: { ...EMPTY_MAIL_REPLY, text: "Handled on desktop" },
            delivery: { reached: "not_yet" },
          },
        ],
      });

      await expect.element(view.screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      const alwaysButton = policyRegion.getByRole("button", { name: /Always allow/u });
      await expect.element(alwaysButton).toBeEnabled();
      await expect.element(alwaysButton).toHaveAttribute("aria-pressed", "true");
      await expect.element(view.screen.getByRole("textbox", { name: /Reply to/u })).toBeEnabled();

      const sendButton = view.screen.getByRole("button", { name: "Send", exact: true });
      await expect.element(sendButton).toBeEnabled();
      await userEvent.click(sendButton);

      await vi.waitFor(() => {
        expect(run.replyCalls()).toHaveLength(2);
      });
      expect(run.replyCalls()[1]?.mails[0]?.reply.answers).toEqual({
        [policyQ.id]: { picked: ["Always allow"] },
      });
    }
  });

  it("keeps closed and withdrawn mails locked even when a policy question is open", async () => {
    const withdrawnId = MailId.make("00000000-0000-4000-8000-000000000643");
    const doneId = MailId.make("00000000-0000-4000-8000-000000000644");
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
    const draft = {
      reply: {
        ...EMPTY_MAIL_REPLY,
        answers: { [policyQ.id]: { picked: ["Always allow"] } },
      },
      savedAt: BASE_TIME,
    };
    const withdrawnMail = makeMail(withdrawnId, {
      status: { state: "closed", outcome: "withdrawn", closedAt: BASE_TIME },
      closing: { outcome: "withdrawn", closedAt: BASE_TIME },
      questionCount: 2,
      questions: [agentQ, policyQ],
      draft,
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000655"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Withdrawn request.",
          questions: [agentQ, policyQ],
          files: [],
        },
      ],
    });
    const doneMail = makeMail(doneId, {
      status: { state: "closed", outcome: "done", closedAt: BASE_TIME },
      closing: { outcome: "done", closedAt: BASE_TIME, surface: "desktop" },
      questionCount: 1,
      questions: [policyQ],
      draft,
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000656"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Done request.",
          questions: [policyQ],
          files: [],
        },
      ],
    });

    using _run = controller.start([withdrawnMail, doneMail]);

    {
      await using view = await openMail(withdrawnId);
      const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
      await expect.element(view.screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      const alwaysButton = policyRegion.getByRole("button", { name: "Always allow" });
      await expect.element(alwaysButton).toBeDisabled();
      await expect.element(alwaysButton).toHaveAttribute("aria-pressed", "false");
      await expect
        .element(view.screen.getByRole("button", { name: "Send", exact: true }))
        .toBeDisabled();
      expect(view.screen.getByRole("button", { name: /\d+\/\d+ question/u }).query()).toBeNull();
    }

    {
      await using view = await openMail(doneId);
      const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
      const alwaysButton = policyRegion.getByRole("button", { name: "Always allow" });
      await expect.element(alwaysButton).toBeDisabled();
      await expect.element(alwaysButton).toHaveAttribute("aria-pressed", "false");
      await expect
        .element(view.screen.getByRole("button", { name: "Send", exact: true }))
        .toBeDisabled();
    }
  });

  it("never quotes a policy answer in the closed notice and keeps the closing surface after a policy-only reply", async () => {
    const wordsAndPolicyId = MailId.make("00000000-0000-4000-8000-000000000645");
    const agentAndPolicyId = MailId.make("00000000-0000-4000-8000-000000000646");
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
    const policyQ2 = {
      id: "audit-rule",
      header: "Audit rule",
      question: "Log future staging grants automatically?",
      options: [{ label: "Log all" }, { label: "Skip" }],
      askedBy: "policy_agent" as const,
    };
    const wordsMail = makeMail(wordsAndPolicyId, {
      questionCount: 2,
      questions: [agentQ, policyQ],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000657"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Requesting staging token.",
          questions: [agentQ, policyQ],
          files: [],
        },
      ],
    });
    const bothMail = makeMail(agentAndPolicyId, {
      questionCount: 3,
      questions: [agentQ, policyQ, policyQ2],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000658"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Requesting staging token.",
          questions: [agentQ, policyQ, policyQ2],
          files: [],
        },
      ],
    });

    using run = controller.start([wordsMail, bothMail]);

    {
      await using view = await openMail(wordsAndPolicyId);
      await expect.element(view.screen.getByRole("region", { name: "Policy agent" })).toBeVisible();

      run.updateMail({
        ...wordsMail,
        revision: 2,
        status: { state: "held", outcome: "answered", undoUntil: UNDO_TIME },
        messages: [
          ...wordsMail.messages,
          {
            id: MailMessageId.make("00000000-0000-4000-8000-000000000659"),
            seq: 2,
            at: BASE_TIME,
            by: "user",
            lastSeen: 1,
            surface: "desktop",
            reply: {
              ...EMPTY_MAIL_REPLY,
              text: "Go ahead for 24h",
              answers: { [policyQ.id]: { picked: ["Always allow"] } },
            },
            delivery: { reached: "not_yet" },
          },
        ],
      });

      const alert = view.screen.getByRole("alert");
      await expect.element(alert).toBeVisible();
      await expect.element(alert.getByText(/Answered in the desktop app/u)).toBeVisible();
      expect(alert.element().textContent).not.toContain("Always allow");
    }

    {
      await using view = await openMail(agentAndPolicyId);
      await expect.element(view.screen.getByRole("region", { name: "Policy agent" })).toBeVisible();

      const answeredMessages: MailDetail["messages"] = [
        ...bothMail.messages,
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000660"),
          seq: 2,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "desktop",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: {
              [agentQ.id]: { picked: ["Approve"] },
              [policyQ.id]: { picked: ["Always allow"] },
            },
          },
          delivery: { reached: "not_yet" },
        },
      ];
      run.updateMail({
        ...bothMail,
        revision: 2,
        status: { state: "held", outcome: "answered", undoUntil: UNDO_TIME },
        messages: answeredMessages,
      });

      const alert = view.screen.getByRole("alert");
      await expect.element(alert).toBeVisible();
      await expect
        .element(alert.getByText(/Answered in the desktop app · "Approve"/u))
        .toBeVisible();
      expect(alert.element().textContent).not.toContain("Always allow");

      run.updateMail({
        ...bothMail,
        revision: 3,
        status: { state: "held", outcome: "answered", undoUntil: UNDO_TIME },
        messages: [
          ...answeredMessages,
          {
            id: MailMessageId.make("00000000-0000-4000-8000-000000000661"),
            seq: 3,
            at: BASE_TIME,
            by: "user",
            lastSeen: 1,
            surface: "mobile",
            reply: {
              ...EMPTY_MAIL_REPLY,
              answers: { [policyQ2.id]: { picked: ["Log all"] } },
            },
            delivery: { reached: "not_yet" },
          },
        ],
      });

      await expect
        .element(alert.getByText(/Answered in the desktop app · "Approve"/u))
        .toBeVisible();
      expect(alert.element().textContent).not.toContain("Answered on your phone");
      expect(alert.element().textContent).not.toContain("Log all");
    }
  });

  it("renders the shield in the sent bubble only for askedBy policy_agent, not an agent question headed Policy agent", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000647");
    const lookalikeAgentQ = {
      id: "agent-lookalike",
      header: "Policy agent",
      question: "Use the staging policy profile?",
      options: [{ label: "Yes" }, { label: "No" }],
    };
    const realPolicyQ = {
      id: "real-policy",
      header: "Standing rule",
      question: "Approve staging profiles automatically next time?",
      options: [{ label: "Always allow" }, { label: "Keep asking" }],
      askedBy: "policy_agent" as const,
    };
    const detail = makeMail(mailId, {
      status: { state: "closed", outcome: "answered", closedAt: BASE_TIME },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000662"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Confirm policy profile.",
          questions: [lookalikeAgentQ, realPolicyQ],
          files: [],
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000663"),
          seq: 2,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "web",
          reply: {
            ...EMPTY_MAIL_REPLY,
            answers: {
              [lookalikeAgentQ.id]: { picked: ["Yes"] },
              [realPolicyQ.id]: { picked: ["Always allow"] },
            },
          },
          delivery: { reached: "thread", at: BASE_TIME },
        },
      ],
    });

    using _run = controller.start([detail]);
    await using view = await openMail(mailId);

    const conversation = view.screen.getByRole("list", { name: "Conversation" });
    await expect.element(conversation).toBeVisible();
    const terms = [...conversation.element().querySelectorAll("dt")];
    const agentTerm = terms.find((el) => el.textContent?.trim() === "Policy agent");
    const policyTerm = terms.find(
      (el) => el.textContent?.trim() === "Policy agent · Standing rule",
    );
    expect(agentTerm).toBeDefined();
    expect(policyTerm).toBeDefined();
    expect(agentTerm?.querySelector("svg")).toBeNull();
    expect(policyTerm?.querySelector("svg")).not.toBeNull();
  });

  it("clears an earlier mail's Sent Undo toast after sending a policy-only reply in another mail", async () => {
    await using _desktop = await desktopViewport();
    const firstId = MailId.make("00000000-0000-4000-8000-000000000648");
    const secondId = MailId.make("00000000-0000-4000-8000-000000000649");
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
      title: "First staging mail",
      originalTitle: "First staging mail",
      actions: [{ id: "approve", label: "Approve" }],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000664"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Approve the first request.",
          actions: [{ id: "approve", label: "Approve" }],
          files: [],
        },
      ],
    });
    const secondMail = makeMail(secondId, {
      title: "Second staging mail",
      originalTitle: "Second staging mail",
      questionCount: 2,
      questions: [agentQ, policyQ],
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000665"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "Approve the second request.",
          questions: [agentQ, policyQ],
          files: [],
        },
      ],
    });

    using run = controller.start([firstMail, secondMail]);
    await using view = await openMail(firstId);

    await userEvent.click(view.screen.getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => {
      expect(view.router.state.location.pathname).toBe(`/mailbox/${secondId}`);
    });

    const toast = view.screen.getByRole("status");
    await expect.element(toast).toBeVisible();
    await expect.element(toast.getByText('Sent "Approve"')).toBeVisible();

    const policyRegion = view.screen.getByRole("region", { name: "Policy agent" });
    await userEvent.click(policyRegion.getByRole("button", { name: "Always allow" }));
    await userEvent.click(view.screen.getByRole("button", { name: "Send", exact: true }));

    await vi.waitFor(() => {
      expect(run.replyCalls()).toHaveLength(2);
    });
    expect(view.router.state.location.pathname).toBe(`/mailbox/${secondId}`);
    expect(view.screen.getByRole("status").query()).toBeNull();

    const conversation = view.screen.getByRole("list", { name: "Conversation" });
    const inlineUndo = conversation.getByRole("button", { name: "Undo" });
    await expect.element(inlineUndo).toBeVisible();
    await userEvent.click(inlineUndo);

    await expect.element(policyRegion.getByRole("button", { name: "Always allow" })).toBeVisible();
    expect(view.screen.getByRole("status").query()).toBeNull();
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
              sha256: MailFileHash.make("c".repeat(64)),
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

    await expect.element(page.getByRole("button", { name: "Open Pick slot" })).toBeVisible();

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

    const picker = await openPanel("Pick slot");
    await picker.getByRole("button", { name: "Slot B", exact: true }).click();
    const editor = view.screen.getByRole("textbox", { name: /Reply to/u });
    await expect.element(editor).toHaveValue("Slot B");

    await userEvent.click(sendButton);
    await vi.waitFor(() => {
      expect(run.replyCalls()).toHaveLength(2);
    });
    expect(run.replyCalls()[1]?.mails[0]?.reply.text).toBe("Slot B");
  });

  it("gives an undone reply its picks back, and starts the panel anew once the agent has answered", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000611");
    const panel = { title: "Pick slot", height: 140, page: { file: "slots.html" } };
    const file = {
      name: panel.page.file,
      sha256: MailFileHash.make("d".repeat(64)),
      bytes: 240,
      mimeType: "text/html",
      state: "here",
      page: { title: panel.title, height: panel.height },
    } as const;
    const detail = makeMail(mailId, {
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000642"),
          seq: 1,
          at: BASE_TIME,
          by: "agent",
          body: "When shall we meet?",
          panel,
          files: [file],
        },
      ],
    });
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body>${DAY_AND_TIME}</body></html>`,
      { composerPanel: true },
    );
    const registered = await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ html }),
    });
    const { url } = (await registered.json()) as { url: string };
    using run = controller.start([detail], { assetUrl: new URL(url, location.href).href });
    await using view = await openMail(mailId);
    const editor = view.screen.getByRole("textbox", { name: /Reply to/u });
    const send = view.screen.getByRole("button", { name: "Send", exact: true });

    await (await openPanel("Pick slot")).getByRole("button", { name: "Friday" }).click();
    await expect.element(editor).toHaveValue("Friday");
    await send.click();
    await view.screen.getByRole("button", { name: "Undo", exact: true }).first().click();
    await expect.element(editor).toHaveValue("Friday");
    await (await openPanel("Pick slot")).getByRole("button", { name: "09:00" }).click();
    await expect.element(editor).toHaveValue("Friday at 09:00");

    run.updateMail({
      ...detail,
      revision: 9,
      messages: [
        ...detail.messages,
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000643"),
          seq: 2,
          at: BASE_TIME,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: { ...EMPTY_MAIL_REPLY, text: "Friday at 09:00" },
          delivery: { reached: "not_yet" },
        },
        {
          id: MailMessageId.make("00000000-0000-4000-8000-000000000644"),
          seq: 3,
          at: BASE_TIME,
          by: "agent",
          body: "Friday is full.",
          files: [],
        },
      ],
    });
    await editor.fill("");
    await expect.element(view.screen.getByText("Friday is full.")).toBeVisible();
    await (await openPanel("Pick slot")).getByRole("button", { name: "09:00" }).click();
    await expect.element(editor).toHaveValue("at 09:00");
  });
});
