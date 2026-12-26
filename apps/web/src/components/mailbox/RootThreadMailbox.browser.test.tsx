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
import { EnvironmentShells, type EnvironmentShellState } from "@t3tools/client-runtime/state/shell";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  MailId,
  MailMessageId,
  MailNotFoundError,
  ORCHESTRATION_PROTOCOL_VERSION,
  ProjectId,
  ProviderInstanceId,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type MailClosedInput,
  type MailClosedPage,
  type MailDetail,
  type MailDoneInput,
  type MailInput,
  type MailMessageView,
  type MailReplyInput,
  type MailSetScopeInput,
  type MailSummary,
  type MailUndoInput,
  type MailboxSnapshot,
  type OrchestrationV2ThreadShell,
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
import * as DateTime from "effect/DateTime";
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
import { useThreadShell } from "~/state/entities";
import { useThreadWaitingMailCount, useWaitingMailCount } from "~/state/mailbox";

import { render } from "../../../test/render";
import { SidebarRowMarks } from "../sidebar/SidebarRowMarks";
import { SidebarProvider } from "../ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import { MailQueue } from "./MailQueue";
import { MailboxPage } from "./MailboxPage";
import { ThreadMailboxPanel } from "./ThreadMailboxPanel";

const ENV_ID = EnvironmentId.make("root-thread-mailbox-test-env");
const BASE_TIME = "2026-12-25T20:00:00.000Z";
const BASE_DATE_TIME = DateTime.makeUnsafe(BASE_TIME);
const PROJECT_ID = ProjectId.make("project-acme");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const ROOT_THREAD_ID = ThreadId.make("thread-checkout-refactor");
const OTHER_ROOT_ID = ThreadId.make("thread-billing-migration");
const CHILD_THREAD_ID = ThreadId.make("thread-parser-subagent");
const FORK_THREAD_ID = ThreadId.make("thread-checkout-fork");
const FORK_CHILD_ID = ThreadId.make("thread-checkout-fork-child");
const DELETED_ROOT_ID = ThreadId.make("thread-deleted-root");
const ORPHAN_CHILD_ID = ThreadId.make("thread-orphan-child");
const GLOBAL_MAIL_ID = MailId.make("11111111-1111-4111-8111-111111111111");
const THREAD_MAIL_ID = MailId.make("22222222-2222-4222-8222-222222222222");
const ESCALATED_MAIL_ID = MailId.make("33333333-3333-4333-8333-333333333333");
const FORK_MAIL_ID = MailId.make("44444444-4444-4444-8444-444444444444");
const DELETED_ROOT_MAIL_ID = MailId.make("55555555-5555-4555-8555-555555555555");
const ORPHAN_CHILD_MAIL_ID = MailId.make("66666666-6666-4666-8666-666666666666");
const CLOSED_MAIL_1_ID = MailId.make("77777777-7777-4777-8777-777777777777");
const CLOSED_MAIL_2_ID = MailId.make("88888888-8888-4888-8888-888888888888");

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

const FORK_THREAD = {
  environmentId: ENV_ID,
  threadId: FORK_THREAD_ID,
  title: "Checkout fork",
};

const DELETED_ROOT_THREAD = {
  environmentId: ENV_ID,
  threadId: DELETED_ROOT_ID,
  title: "Deleted root thread",
};

const ORPHAN_CHILD_THREAD = {
  environmentId: ENV_ID,
  threadId: ORPHAN_CHILD_ID,
  title: "Surviving child",
};

const makeThreadShell = (input: {
  readonly id: ThreadId;
  readonly title: string;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
  readonly relationshipToParent?: "subagent" | "fork" | null;
  readonly sideChat?: true;
}): OrchestrationV2ThreadShell => ({
  id: input.id,
  projectId: PROJECT_ID,
  title: input.title,
  providerInstanceId: PROVIDER_INSTANCE_ID,
  modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    rootThreadId: input.rootThreadId ?? input.id,
    parentThreadId: input.parentThreadId ?? null,
    relationshipToParent: input.relationshipToParent ?? null,
    ...(input.sideChat === true ? { sideChat: true as const } : {}),
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  latestRunId: null,
  activeRunId: null,
  status: "idle",
  pendingRuntimeRequest: null,
  latestVisibleMessage: null,
  latestUserMessageAt: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: BASE_DATE_TIME,
  updatedAt: BASE_DATE_TIME,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const DEFAULT_THREAD_SHELLS: ReadonlyArray<OrchestrationV2ThreadShell> = [
  makeThreadShell({ id: ROOT_THREAD_ID, title: "Checkout refactor" }),
  makeThreadShell({ id: OTHER_ROOT_ID, title: "Billing migration" }),
  makeThreadShell({
    id: CHILD_THREAD_ID,
    title: "Parser subagent",
    parentThreadId: ROOT_THREAD_ID,
    rootThreadId: ROOT_THREAD_ID,
    relationshipToParent: "subagent",
  }),
];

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
  const shellSubscribers = new Set<Queue.Queue<EnvironmentShellState>>();
  let threads: ReadonlyArray<OrchestrationV2ThreadShell> = DEFAULT_THREAD_SHELLS;
  let closedPages = new Map<string, MailClosedPage>();
  let undoDelayMs = 0;
  let closedRevision = 0;
  let shellSequence = 1;
  let scopeCalls: Array<MailSetScopeInput> = [];
  let replyCalls: Array<MailReplyInput> = [];

  const shellState = (): EnvironmentShellState => ({
    snapshot: Option.some({
      schemaVersion: 1,
      snapshotSequence: shellSequence,
      projects: [],
      threads,
      archivedThreads: [],
    }),
    status: "live",
    error: Option.none(),
    generation: shellSequence,
    removedAt: new Map(),
  });

  const publishShells = () => {
    shellSequence += 1;
    const next = shellState();
    for (const queue of shellSubscribers) {
      Queue.offerUnsafe(queue, next);
    }
  };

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

  const undoUntilIso = () => new Date(Date.parse(BASE_TIME) + undoDelayMs).toISOString();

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
          return Effect.succeed({ now: BASE_TIME, undoUntil: undoUntilIso() });
        }),
      [WS_METHODS.mailboxDone]: (input: MailDoneInput) =>
        Effect.suspend(() => {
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
            status:
              undoDelayMs > 0
                ? {
                    state: "held",
                    outcome: "done",
                    undoUntil: undoUntilIso(),
                  }
                : {
                    state: "closed",
                    outcome: "done",
                    closedAt: BASE_TIME,
                  },
          };
          publish();
          return Effect.succeed({ now: BASE_TIME, undoUntil: undoUntilIso() });
        }),
      [WS_METHODS.mailboxUndo]: (input: MailUndoInput) =>
        Effect.suspend(() => {
          for (const entry of input.mails) {
            const stored = mails.get(entry.mailId);
            if (stored === undefined) continue;
            stored.revision += 1;
            closedRevision += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              status: { state: "open" },
            };
          }
          publish();
          return Effect.void;
        }),
      [WS_METHODS.mailboxClosed]: (input: MailClosedInput) =>
        Effect.succeed(
          closedPages.get(input.cursor ?? "") ?? { mails: [], icons: {}, nextCursor: null },
        ),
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

  const shellsLayer = Layer.succeed(
    EnvironmentShells.EnvironmentShells,
    EnvironmentShells.EnvironmentShells.of({
      changes: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<EnvironmentShellState>();
            yield* Queue.offer(queue, shellState());
            shellSubscribers.add(queue);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                shellSubscribers.delete(queue);
              }),
            );
            return Stream.fromQueue(queue);
          }),
        ),
    }),
  );

  const sessionsLayer = EnvironmentSessions.layer.pipe(Layer.provide(registryLayer));
  const layer = Layer.mergeAll(
    Runtime.layer,
    AssetUrlMinter.layer,
    ConnectionStorage.layer,
    sessionsLayer,
    shellsLayer,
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
    start(options?: {
      readonly mails?: ReadonlyArray<StoredMail>;
      readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly closedPages?: ReadonlyMap<string, MailClosedPage>;
      readonly undoDelayMs?: number;
    }) {
      window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
      window.localStorage.removeItem("t3code:mail-drafts:v1");
      mails.clear();
      scopeCalls = [];
      replyCalls = [];
      threads = options?.threads ?? DEFAULT_THREAD_SHELLS;
      closedPages = new Map(options?.closedPages ?? []);
      undoDelayMs = options?.undoDelayMs ?? 0;
      const initialMails = options?.mails ?? [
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
      ];
      for (const stored of initialMails) {
        mails.set(stored.detail.id, stored);
      }
      publishShells();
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

function SidebarMarksProbe({ threadId }: { readonly threadId: ThreadId }) {
  const shell = useThreadShell(scopeThreadRef(ENV_ID, threadId));
  return shell === null ? null : <SidebarRowMarks thread={shell} />;
}

function makeRouter(initialPath: string, panelThreadId: ThreadId = ROOT_THREAD_ID) {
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
        <SidebarMarksProbe threadId={panelThreadId} />
        <ThreadMailboxPanel threadRef={scopeThreadRef(ENV_ID, panelThreadId)} />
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

  it("anchors a non-side-chat fork and its subagent to the fork's own mailbox and sidebar chip", async () => {
    const forkThreads = [
      ...DEFAULT_THREAD_SHELLS,
      makeThreadShell({
        id: FORK_THREAD_ID,
        title: "Checkout fork",
        parentThreadId: ROOT_THREAD_ID,
        rootThreadId: ROOT_THREAD_ID,
        relationshipToParent: "fork",
      }),
      makeThreadShell({
        id: FORK_CHILD_ID,
        title: "Fork subagent",
        parentThreadId: FORK_THREAD_ID,
        rootThreadId: ROOT_THREAD_ID,
        relationshipToParent: "subagent",
      }),
    ];
    const forkMail = makeMail({
      id: FORK_MAIL_ID,
      title: "Fork-specific approval",
      body: "Confirm the fork migration flag.",
      scope: "thread",
      senderThreadId: FORK_CHILD_ID,
      senderTitle: "Fork subagent",
      rootThread: FORK_THREAD,
      queuedAt: "2026-12-25T19:56:00.000Z",
    });

    using _mailbox = controller.start({ threads: forkThreads, mails: [forkMail] });
    const forkRouter = makeRouter("/thread-panel", FORK_THREAD_ID);
    await forkRouter.load();
    await using forkScreen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={forkRouter} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect.element(forkScreen.getByText("Fork-specific approval")).toBeVisible();
    await expect
      .element(forkScreen.getByRole("button", { name: "Thread mailbox, 1 waiting" }))
      .toBeVisible();

    const childRouter = makeRouter("/thread-panel", FORK_CHILD_ID);
    await childRouter.load();
    await using childScreen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={childRouter} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect.element(childScreen.getByText("Fork-specific approval")).toBeVisible();
  });

  it("opens thread mail in /mailbox/$mailId when its root thread is deleted and resolves surviving child panel to itself", async () => {
    const deletedRootMail = makeMail({
      id: DELETED_ROOT_MAIL_ID,
      title: "Mail from deleted root",
      body: "Still waiting after root deletion.",
      scope: "thread",
      senderThreadId: DELETED_ROOT_ID,
      senderTitle: "Deleted root thread",
      rootThread: DELETED_ROOT_THREAD,
      queuedAt: "2026-12-25T19:57:00.000Z",
    });
    const orphanChildMail = makeMail({
      id: ORPHAN_CHILD_MAIL_ID,
      title: "Mail from surviving child",
      body: "Anchored to the surviving child.",
      scope: "thread",
      senderThreadId: ORPHAN_CHILD_ID,
      senderTitle: "Surviving child",
      rootThread: ORPHAN_CHILD_THREAD,
      queuedAt: "2026-12-25T19:58:00.000Z",
    });
    const survivingThreads = [
      makeThreadShell({
        id: ORPHAN_CHILD_ID,
        title: "Surviving child",
        parentThreadId: DELETED_ROOT_ID,
        rootThreadId: DELETED_ROOT_ID,
        relationshipToParent: "subagent",
      }),
    ];

    using _mailbox = controller.start({
      threads: survivingThreads,
      mails: [deletedRootMail, orphanChildMail],
    });

    const queueRouter = makeRouter(`/mailbox/${ORPHAN_CHILD_MAIL_ID}`);
    await queueRouter.load();
    await using queueScreen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={queueRouter} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await queueScreen
      .getByRole("region", { name: "Thread mailboxes" })
      .getByRole("button", { name: /Deleted root thread/u })
      .click();
    await vi.waitFor(() => {
      expect(queueRouter.state.location.pathname).toBe(`/mailbox/${DELETED_ROOT_MAIL_ID}`);
    });
    await expect.element(queueScreen.getByText("Still waiting after root deletion.")).toBeVisible();

    const childRouter = makeRouter("/thread-panel", ORPHAN_CHILD_ID);
    await childRouter.load();
    await using childScreen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={childRouter} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect.element(childScreen.getByText("Mail from surviving child")).toBeVisible();
  });

  it("keeps Undo inside the thread panel instead of navigating to /mailbox/$mailId", async () => {
    using _mailbox = controller.start({ undoDelayMs: 10_000 });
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

    await screen.getByText("Keep legacy parser fallback?").click();
    await expect
      .element(screen.getByText("Two edge cases still hit the fallback tokenizer."))
      .toBeVisible();

    await screen.getByRole("button", { name: "Done" }).click();
    const undoButton = screen.getByRole("button", { name: "Undo" });
    await expect.element(undoButton).toBeVisible();
    await undoButton.click();

    await expect
      .element(screen.getByText("Two edge cases still hit the fallback tokenizer."))
      .toBeVisible();
    expect(router.state.location.pathname).toBe("/thread-panel");
  });

  it("shows Thread mailboxes on /mailbox when global queue is empty and sidebar is hidden", async () => {
    const onlyThreadMail = makeMail({
      id: THREAD_MAIL_ID,
      title: "Keep legacy parser fallback?",
      body: "Two edge cases still hit the fallback tokenizer.",
      scope: "thread",
      senderThreadId: CHILD_THREAD_ID,
      senderTitle: "Parser subagent",
      rootThread: ROOT_THREAD,
      queuedAt: "2026-12-25T19:55:00.000Z",
    });
    using _mailbox = controller.start({ mails: [onlyThreadMail] });
    const router = makeRouter("/mailbox");
    await router.load();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Setup>
          <RouterProvider router={router} />
        </Setup>
      </AppAtomRegistryProvider>,
      { router: false },
    );

    await expect.element(screen.getByRole("region", { name: "Thread mailboxes" })).toBeVisible();
    await expect
      .element(
        screen
          .getByRole("region", { name: "Thread mailboxes" })
          .getByRole("button", { name: /Checkout refactor/u }),
      )
      .toBeVisible();
    expect(screen.getByText("Mailbox empty").query()).toBeNull();
  });

  it("paginates answered thread mail past the first page in ThreadMailboxPanel", async () => {
    const closedFirst = toSummary({
      ...makeMail({
        id: CLOSED_MAIL_1_ID,
        title: "First answered thread mail",
        body: "First closed body.",
        scope: "thread",
        senderThreadId: CHILD_THREAD_ID,
        senderTitle: "Parser subagent",
        rootThread: ROOT_THREAD,
        queuedAt: "2026-12-25T19:40:00.000Z",
      }),
      detail: {
        ...makeMail({
          id: CLOSED_MAIL_1_ID,
          title: "First answered thread mail",
          body: "First closed body.",
          scope: "thread",
          senderThreadId: CHILD_THREAD_ID,
          senderTitle: "Parser subagent",
          rootThread: ROOT_THREAD,
          queuedAt: "2026-12-25T19:40:00.000Z",
        }).detail,
        status: { state: "closed", outcome: "answered", closedAt: "2026-12-25T19:45:00.000Z" },
      },
    });
    const closedSecond = toSummary({
      ...makeMail({
        id: CLOSED_MAIL_2_ID,
        title: "Older answered thread mail",
        body: "Second closed body.",
        scope: "thread",
        senderThreadId: CHILD_THREAD_ID,
        senderTitle: "Parser subagent",
        rootThread: ROOT_THREAD,
        queuedAt: "2026-12-25T19:30:00.000Z",
      }),
      detail: {
        ...makeMail({
          id: CLOSED_MAIL_2_ID,
          title: "Older answered thread mail",
          body: "Second closed body.",
          scope: "thread",
          senderThreadId: CHILD_THREAD_ID,
          senderTitle: "Parser subagent",
          rootThread: ROOT_THREAD,
          queuedAt: "2026-12-25T19:30:00.000Z",
        }).detail,
        status: { state: "closed", outcome: "answered", closedAt: "2026-12-25T19:35:00.000Z" },
      },
    });
    using _mailbox = controller.start({
      closedPages: new Map<string, MailClosedPage>([
        ["", { mails: [closedFirst], icons: {}, nextCursor: "page-2" }],
        ["page-2", { mails: [closedSecond], icons: {}, nextCursor: null }],
      ]),
    });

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

    await screen.getByRole("button", { name: "Answered" }).click();
    await expect.element(screen.getByText("First answered thread mail")).toBeVisible();
    const showMore = screen.getByRole("button", { name: "Show more" });
    await expect.element(showMore).toBeVisible();
    await showMore.click();

    await expect.element(screen.getByText("Older answered thread mail")).toBeVisible();
    await expect.element(screen.getByText("First answered thread mail")).toBeVisible();
    expect(screen.getByRole("button", { name: "Show more" }).query()).toBeNull();
  });
});
