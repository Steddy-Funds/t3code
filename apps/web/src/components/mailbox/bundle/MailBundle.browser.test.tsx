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
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { AssetUrlMinter } from "@t3tools/client-runtime/state/assets";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  AuthStandardClientScopes,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  type MailAddFileInput,
  type MailBundle,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailFile,
  MailFileHash,
  type MailHeldResult,
  MailId,
  type MailInput,
  MailMessageId,
  type MailMessageView,
  MailMovedOnError,
  MailNotFoundError,
  type MailReply,
  type MailReplyInput,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailSummary,
  type MailUndoInput,
  type MailboxSnapshot,
  type OpenMailQuestion,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  WS_METHODS,
  WsRpcGroup,
  type AttachmentCreateUploadUrlInput,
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
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as ConnectionStorage from "~/connection/storage";
import * as Runtime from "~/lib/runtime";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";

import { render } from "../../../../test/render";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { SidebarProvider } from "../../ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../ui/toast";
import { showMailQueue } from "../MailAnswered";
import { MailboxPage } from "../MailboxPage";
import { MailQueue } from "../MailQueue";
import { clearHeldMails } from "../mailSend";

const ENV_ID = EnvironmentId.make("bundle-browser-test-env");
const BASE_TIME = "2026-12-26T10:00:00.000Z";
const UNDO_TIME = "2026-12-26T10:00:10.000Z";

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESCRIPTOR_INPUT = {
  environmentId: ENV_ID,
  label: "Mailbox host",
  platform: { os: "linux", arch: "x64" },
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    mailbox: true,
    mailboxDelay: true,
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
    cwd: "/workspace/mailbox-bundle-test",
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
  label: "Mailbox host",
  httpBaseUrl: window.location.origin,
  wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
});

const PREPARED: PreparedConnection = {
  environmentId: ENV_ID,
  label: "Mailbox host",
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

const yesNoQuestion = (id: string, question: string): OpenMailQuestion => ({
  id,
  header: "Confirm",
  question,
  options: [
    { label: "Yes", value: "yes" },
    { label: "No", value: "no" },
  ],
});

interface StoredMail {
  detail: MailDetail;
  revision: number;
}

const makeStoredMail = ({
  id,
  title,
  agent,
  body,
  queuedAt,
  bundle,
  questions = [],
}: {
  readonly id: MailId;
  readonly title: string;
  readonly agent: string;
  readonly body: string;
  readonly queuedAt: string;
  readonly bundle?: MailBundle;
  readonly questions?: ReadonlyArray<OpenMailQuestion>;
}): StoredMail => {
  const origin = {
    arrivedOver: { via: "this_machine" as const, machine: "Mailbox host" },
    claimed: {
      environmentId: ENV_ID,
      machine: "Mailbox host",
      origin: "internal" as const,
      client: agent,
    },
  };
  const first: MailMessageView = {
    id: MailMessageId.make(id),
    seq: 1,
    at: queuedAt,
    by: "agent",
    body,
    ...(questions.length > 0 ? { questions: [...questions] } : {}),
    files: [],
  };
  const detail: MailDetail = {
    id,
    revision: 1,
    kind: "decision",
    title,
    originalTitle: title,
    origin,
    sentAt: queuedAt,
    queuedAt,
    ...(bundle === undefined ? {} : { bundle }),
    status: { state: "open" },
    opened: false,
    questionCount: questions.length,
    fileCount: 0,
    written: null,
    questions: [...questions],
    combined: [],
    actions: [],
    panel: null,
    predictions: {},
    draft: null,
    messages: [first],
    about: [],
    closing: null,
  };
  return { detail, revision: 1 };
};

const toSummary = ({ detail, revision }: StoredMail): MailSummary => ({
  id: detail.id,
  revision,
  kind: detail.kind,
  title: detail.title,
  origin: detail.origin,
  sentAt: detail.sentAt,
  ...(detail.queuedAt === undefined ? {} : { queuedAt: detail.queuedAt }),
  ...(detail.bundle === undefined ? {} : { bundle: detail.bundle }),
  status: detail.status,
  opened: detail.opened,
  questionCount: detail.questionCount,
  fileCount: detail.fileCount,
});

const stripAction = ({ action: _, ...reply }: MailReply): MailReply => reply;

function createBundleController() {
  const mails = new Map<MailId, StoredMail>();
  const subscribers = new Set<Queue.Queue<MailboxSnapshot>>();
  const pendingUploads = new Map<string, { name: string; mimeType: string; bytes: number }>();
  let closedRevision = 0;
  let undoWindowMs = 0;
  let uploadCounter = 0;
  let saveCounter = 0;
  let replyCalls: Array<MailReplyInput> = [];
  let doneCalls: Array<MailDoneInput> = [];
  let delayCalls: Array<MailDelayInput> = [];
  let undoCalls: Array<MailUndoInput> = [];
  let addFileCalls: Array<{ readonly input: MailAddFileInput; readonly returned: MailFile }> = [];
  let saveDraftCalls: Array<MailSaveDraftInput> = [];
  let movedOnOnce: { readonly mailId: MailId; readonly newBody: string } | null = null;

  const snapshot = (): MailboxSnapshot => {
    const active = [...mails.values()].filter(({ detail }) => detail.status.state !== "closed");
    return {
      now: BASE_TIME,
      mails: active.map(toSummary),
      newIcons: {},
      counts: {
        open: active.filter(({ detail }) => detail.status.state === "open").length,
        incoming: active.filter(({ detail }) => detail.status.state === "incoming").length,
      },
      closedRevision,
      stuck: [],
    };
  };

  const publish = () => {
    const next = snapshot();
    for (const queue of subscribers) Queue.offerUnsafe(queue, next);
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
      [WS_METHODS.mailboxReply]: (input: MailReplyInput) =>
        Effect.gen(function* () {
          replyCalls.push(input);
          if (movedOnOnce !== null) {
            const { mailId, newBody } = movedOnOnce;
            movedOnOnce = null;
            const stored = mails.get(mailId);
            if (stored !== undefined) {
              const nextSeq =
                stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
              stored.revision += 1;
              stored.detail = {
                ...stored.detail,
                revision: stored.revision,
                messages: [
                  ...stored.detail.messages,
                  {
                    id: MailMessageId.make(
                      `00000000-0000-4000-8000-${String(nextSeq).padStart(12, "0")}`,
                    ),
                    seq: nextSeq,
                    at: "2026-12-26T10:05:00.000Z",
                    by: "agent",
                    body: newBody,
                    files: [],
                  },
                ],
              };
              publish();
              return yield* new MailMovedOnError({ mailId, newest: nextSeq });
            }
          }

          for (const entry of input.mails) {
            const stored = mails.get(entry.mailId);
            if (stored === undefined) return yield* new MailNotFoundError({ mailId: entry.mailId });
            const newestAgent = stored.detail.messages
              .filter((m) => m.by === "agent")
              .reduce((max, { seq }) => Math.max(max, seq), 0);
            if (entry.lastSeen < newestAgent) {
              return yield* new MailMovedOnError({ mailId: entry.mailId, newest: newestAgent });
            }
          }

          const heldUntil = undoWindowMs > 0 ? UNDO_TIME : BASE_TIME;
          for (const entry of input.mails) {
            const stored = mails.get(entry.mailId)!;
            const nextSeq =
              stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
            const nextStatus =
              undoWindowMs > 0
                ? ({ state: "held", outcome: "answered", undoUntil: heldUntil } as const)
                : ({ state: "closed", outcome: "answered", closedAt: BASE_TIME } as const);
            stored.revision += 1;
            if (nextStatus.state === "closed") closedRevision += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              status: nextStatus,
              draft: null,
              messages: [
                ...stored.detail.messages,
                {
                  id: entry.messageId,
                  seq: nextSeq,
                  at: BASE_TIME,
                  by: "user",
                  lastSeen: entry.lastSeen,
                  surface: input.surface,
                  reply: entry.reply,
                  ...(undoWindowMs > 0 ? { undoUntil: heldUntil } : {}),
                  delivery: { reached: "not_yet" },
                },
              ],
            };
          }
          publish();
          const held: MailHeldResult = { now: BASE_TIME, undoUntil: heldUntil };
          return held;
        }),
      [WS_METHODS.mailboxDone]: (input: MailDoneInput) =>
        Effect.sync(() => {
          doneCalls.push(input);
          const heldUntil = undoWindowMs > 0 ? UNDO_TIME : BASE_TIME;
          for (const { mailId } of input.mails) {
            const stored = mails.get(mailId);
            if (stored === undefined) continue;
            stored.revision += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              status:
                undoWindowMs > 0
                  ? { state: "held", outcome: "done", undoUntil: heldUntil }
                  : { state: "closed", outcome: "done", closedAt: BASE_TIME },
            };
            if (undoWindowMs === 0) closedRevision += 1;
          }
          publish();
          const held: MailHeldResult = { now: BASE_TIME, undoUntil: heldUntil };
          return held;
        }),
      [WS_METHODS.mailboxDelay]: (input: MailDelayInput) =>
        Effect.sync(() => {
          delayCalls.push(input);
          for (const mailId of input.mailIds) {
            const stored = mails.get(mailId);
            if (stored === undefined) continue;
            stored.revision += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              status:
                input.until === null ? { state: "open" } : { state: "delayed", until: input.until },
            };
          }
          publish();
        }),
      [WS_METHODS.mailboxUndo]: (input: MailUndoInput) =>
        Effect.sync(() => {
          undoCalls.push(input);
          for (const { mailId, messageId } of input.mails) {
            const stored = mails.get(mailId);
            if (stored === undefined) continue;
            stored.revision += 1;
            if (messageId === null) {
              stored.detail = {
                ...stored.detail,
                revision: stored.revision,
                status: { state: "open" },
              };
              continue;
            }
            const target = stored.detail.messages.find((msg) => msg.id === messageId);
            const remaining = stored.detail.messages.filter((msg) => msg.id !== messageId);
            const [first, ...rest] = remaining;
            if (first === undefined || target === undefined || target.by !== "user") continue;
            saveCounter += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              status: { state: "open" },
              messages: [first, ...rest],
              draft: {
                reply: stripAction(target.reply),
                savedAt: `2026-12-26T10:00:${String(saveCounter).padStart(2, "0")}.000Z`,
              },
            };
          }
          publish();
        }),
      [WS_METHODS.mailboxSaveDraft]: (input: MailSaveDraftInput) =>
        Effect.suspend(() => {
          saveDraftCalls.push(input);
          const stored = mails.get(input.mailId);
          if (stored === undefined) {
            return Effect.fail(new MailNotFoundError({ mailId: input.mailId }));
          }
          const lastUserSeq = stored.detail.messages
            .filter((msg) => msg.by === "user")
            .reduce((max, { seq }) => Math.max(max, seq), 0);
          const { draft: current } = stored.detail;
          const answered = (outcome: MailSaveDraftResult["outcome"]) =>
            Effect.succeed({
              outcome,
              draft: stored.detail.draft,
            } satisfies MailSaveDraftResult);
          if (input.newest < lastUserSeq) return answered("already_sent");
          if (
            input.basedOn !== undefined &&
            current !== null &&
            current.savedAt !== input.basedOn
          ) {
            return answered("newer_draft");
          }
          saveCounter += 1;
          stored.detail = {
            ...stored.detail,
            draft: {
              reply: stripAction(input.reply),
              savedAt: `2026-12-26T10:00:${String(saveCounter).padStart(2, "0")}.000Z`,
            },
          };
          return answered("saved");
        }),
      [WS_METHODS.attachmentsCreateUploadUrl]: (input: AttachmentCreateUploadUrlInput) =>
        Effect.sync(() => {
          uploadCounter += 1;
          const attachmentId = `bundle-upload-${uploadCounter}`;
          pendingUploads.set(attachmentId, {
            name: input.name,
            mimeType: input.mimeType,
            bytes: input.sizeBytes,
          });
          return {
            attachmentId,
            relativeUrl: `/test-bundle-upload/${attachmentId}`,
            expiresAt: 4_000_000_000_000,
          };
        }),
      [WS_METHODS.attachmentsDelete]: () => Effect.void,
      [WS_METHODS.mailboxAddFile]: (input: MailAddFileInput) =>
        Effect.sync(() => {
          const pending = pendingUploads.get(input.attachmentId);
          const index = addFileCalls.length + 1;
          const returned: MailFile = {
            sha256: MailFileHash.make(index.toString(16).padStart(64, "0")),
            name: input.name,
            mimeType: pending?.mimeType ?? "text/plain",
            bytes: pending?.bytes ?? 12,
          };
          addFileCalls.push({ input, returned });
          return returned;
        }),
      [WS_METHODS.mailboxOpened]: () => Effect.void,
      [WS_METHODS.mailboxLeft]: () => Effect.void,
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
    const realOpen = XMLHttpRequest.prototype.open;
    const openSpy = vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      return (realOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
    });
    const statusSpy = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
    const sendSpy = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
      this: XMLHttpRequest,
    ) {
      queueMicrotask(() => {
        this.dispatchEvent(new ProgressEvent("load"));
      });
    });

    return {
      [Symbol.dispose]: () => {
        sendSpy.mockRestore();
        statusSpy.mockRestore();
        openSpy.mockRestore();
        fetchSpy.mockRestore();
      },
    };
  };

  return {
    layer,
    start(initial: ReadonlyArray<StoredMail>, options?: { readonly undoWindowMs?: number }) {
      clearHeldMails();
      showMailQueue();
      window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
      window.localStorage.removeItem("t3code:mail-drafts:v1");
      mails.clear();
      pendingUploads.clear();
      undoWindowMs = options?.undoWindowMs ?? 0;
      closedRevision = 0;
      uploadCounter = 0;
      saveCounter = 0;
      replyCalls = [];
      doneCalls = [];
      delayCalls = [];
      undoCalls = [];
      addFileCalls = [];
      saveDraftCalls = [];
      movedOnOnce = null;
      for (const stored of initial) mails.set(stored.detail.id, stored);
      publish();
      const http = installHttp();
      return {
        addMail: (stored: StoredMail) => {
          mails.set(stored.detail.id, stored);
          publish();
        },
        closeMail: (mailId: MailId) => {
          const stored = mails.get(mailId);
          if (!stored) return;
          stored.revision += 1;
          closedRevision += 1;
          stored.detail = {
            ...stored.detail,
            revision: stored.revision,
            status: { state: "closed", outcome: "withdrawn", closedAt: BASE_TIME },
          };
          publish();
        },
        failNextReplyMovedOn: (mailId: MailId, newBody: string) => {
          movedOnOnce = { mailId, newBody };
        },
        replyCalls: () => replyCalls,
        doneCalls: () => doneCalls,
        delayCalls: () => delayCalls,
        undoCalls: () => undoCalls,
        addFileCalls: () => addFileCalls,
        saveDraftCalls: () => saveDraftCalls,
        [Symbol.dispose]: () => {
          http[Symbol.dispose]();
          clearHeldMails();
          showMailQueue();
          window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
          window.localStorage.removeItem("t3code:mail-drafts:v1");
        },
      };
    },
  };
}

const controller = createBundleController();
const INITIAL_VALUES = [[connectionAtomRuntime.layer, controller.layer]] as const;

function ConnectionSetup({ children }: { readonly children: ReactNode }) {
  useAtomInitialValues(INITIAL_VALUES);
  return children;
}

function makeRouter(initialPath: string, withQueue = false) {
  const rootRoute = createRootRoute({
    component: () => (
      <SharedTooltipProvider>
        <SidebarProvider defaultOpen={false}>
          <AnchoredToastProvider>
            <ToastProvider>
              <div className="flex h-screen w-screen overflow-hidden">
                {withQueue ? (
                  <div className="flex w-72 shrink-0 flex-col border-e border-border">
                    <MailQueue />
                  </div>
                ) : null}
                <div className="flex min-w-0 flex-1 flex-col">
                  <Outlet />
                </div>
              </div>
            </ToastProvider>
          </AnchoredToastProvider>
        </SidebarProvider>
      </SharedTooltipProvider>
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
      return <MailboxPage mailId={mailId as MailId} />;
    },
  });
  return createRouter({
    routeTree: rootRoute.addChildren([mailboxIndexRoute, mailRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

async function openBundleScreen(initialPath: string, withQueue = false) {
  const router = makeRouter(initialPath, withQueue);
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

const rowOf = (screen: { readonly container: HTMLElement }, mailId: MailId) => {
  const el = screen.container.querySelector(`[data-mail-bundle-item="${mailId}"]`);
  if (el === null) throw new Error(`Missing bundle row ${mailId}`);
  return page.elementLocator(el);
};

const rowFileInput = (screen: { readonly container: HTMLElement }, mailId: MailId) => {
  const input = screen.container.querySelector<HTMLInputElement>(
    `[data-mail-bundle-item="${mailId}"] input[type="file"]`,
  );
  if (input === null) throw new Error(`Missing file input for bundle row ${mailId}`);
  return input;
};

const makeCaseIds = (caseNum: number) => {
  const prefix = String(caseNum).padStart(2, "0");
  return {
    m1: MailId.make(`${prefix}111111-1111-4111-8111-111111111111`),
    m2: MailId.make(`${prefix}222222-2222-4222-8222-222222222222`),
    m3: MailId.make(`${prefix}333333-3333-4333-8333-333333333333`),
    m4: MailId.make(`${prefix}444444-4444-4444-8444-444444444444`),
    bundle: (
      title = "Deploy checks",
      message: string | undefined = "Sign off on these three before pushing.",
    ): MailBundle => ({
      id: `deploy-checks-${caseNum}`,
      title,
      ...(message === undefined ? {} : { message }),
    }),
  };
};

describe("mailbox bundles", () => {
  it("collapses bundled open mails into one queue row and falls back to single mail when one remains", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(1);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy web",
        agent: "Deploy bot",
        body: "Ready to deploy web.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Deploy web?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "Ready to run CI.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Run CI?")],
      }),
      makeStoredMail({
        id: m3,
        title: "Standalone invoice",
        agent: "Billing",
        body: "Approve invoice?",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
    const list = opened.screen.getByRole("list", { name: "Mail waiting for you" });
    await expect.element(list.getByText("Deploy checks")).toBeVisible();
    await expect.element(list.getByText("2 asks")).toBeVisible();
    await expect.element(list.getByText("Standalone invoice")).toBeVisible();
    expect(list.getByRole("listitem").elements()).toHaveLength(2);

    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Keep this draft");

    env.closeMail(m2);

    await expect.element(opened.screen.getByRole("heading", { name: "Deploy web" })).toBeVisible();
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Deploy bot" }))
      .toHaveValue("Keep this draft");
  });

  it("routes each row answer, row comment, expanded text comment, and file strictly to its own sender while broadcasting composer words", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(2);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API bundle is green.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Deploy API?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI checks ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Run CI?")],
      }),
      makeStoredMail({
        id: m3,
        title: "Schema check",
        agent: "Schema bot",
        body: "Apply index migration to orders table.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composer).toBeEnabled();

    await rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }).click();
    await rowOf(opened.screen, m2).getByRole("button", { name: "No", exact: true }).click();

    await rowOf(opened.screen, m2).getByRole("button", { name: "Comment for CI watcher" }).click();
    await rowOf(opened.screen, m2)
      .getByRole("textbox", { name: "Note for CI watcher" })
      .fill("Wait for staging smoke");

    const logFile = new File(["ok"], "logs.txt", { type: "text/plain" });
    await userEvent.upload(rowFileInput(opened.screen, m2), logFile);
    await expect.element(opened.screen.getByText("logs.txt")).toBeVisible();

    await rowOf(opened.screen, m3)
      .getByRole("button", { name: /Schema check/u })
      .click();
    await expect
      .element(rowOf(opened.screen, m3).getByText("Apply index migration to orders table."))
      .toBeVisible();

    await rowOf(opened.screen, m3).getByRole("button", { name: "Comment for Schema bot" }).click();
    await rowOf(opened.screen, m3)
      .getByRole("textbox", { name: "Note for Schema bot" })
      .fill("Run concurrently");

    await composer.fill("Proceed carefully");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.addFileCalls()).toHaveLength(1);
    expect(env.addFileCalls()[0]!.input.mailId).toBe(m2);

    const posted = env.replyCalls()[0]!;
    expect(posted.mails.map(({ mailId }) => mailId)).toEqual([m1, m2, m3]);
    expect(new Set(posted.mails.map(({ messageId }) => messageId)).size).toBe(3);

    const [sent1, sent2, sent3] = posted.mails;
    expect(sent1!.reply.text).toBe("Proceed carefully");
    expect(sent1!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    expect(sent1!.reply.comments).toEqual([]);
    expect(sent1!.reply.files).toEqual([]);

    expect(sent2!.reply.text).toBe("Proceed carefully");
    expect(sent2!.reply.answers).toEqual({ proceed: { picked: ["no"] } });
    expect(sent2!.reply.comments).toHaveLength(1);
    expect(sent2!.reply.comments[0]).toMatchObject({
      seq: 1,
      text: "Wait for staging smoke",
      on: { what: "question", question: "proceed" },
    });
    expect(sent2!.reply.files.map(({ name }) => name)).toEqual(["logs.txt"]);

    expect(sent3!.reply.text).toBe("Proceed carefully");
    expect(sent3!.reply.answers).toEqual({});
    expect(sent3!.reply.comments).toHaveLength(1);
    expect(sent3!.reply.comments[0]).toMatchObject({
      seq: 1,
      text: "Run concurrently",
      on: { what: "text", file: null },
    });
    expect(sent3!.reply.files).toEqual([]);
  });

  it("shows which mail moved on, reveals its new message, preserves every typed word and answer, and sends cleanly on retry", async () => {
    const { m1, m2, bundle } = makeCaseIds(3);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Deploy API?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Run CI?")],
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    await rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }).click();
    await rowOf(opened.screen, m2).getByRole("button", { name: "No", exact: true }).click();
    await rowOf(opened.screen, m1).getByRole("button", { name: "Comment for Deploy bot" }).click();
    await rowOf(opened.screen, m1)
      .getByRole("textbox", { name: "Note for Deploy bot" })
      .fill("Keep canary small");
    await composer.fill("Ship once green");

    env.failNextReplyMovedOn(m2, "CI just failed on lint.");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    await expect.element(opened.screen.getByText('CI watcher wrote in "Run CI"')).toBeVisible();
    await expect.element(opened.screen.getByRole("button", { name: "View row 2" })).toBeVisible();
    await expect
      .element(rowOf(opened.screen, m2).getByText("CI just failed on lint."))
      .toBeVisible();

    await expect.element(composer).toHaveValue("Ship once green");
    await expect
      .element(opened.screen.getByRole("complementary").getByText("Keep canary small"))
      .toBeVisible();
    await expect
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Keep canary small");

    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
    const retried = env.replyCalls()[1]!;
    expect(retried.mails[0]!.lastSeen).toBe(1);
    expect(retried.mails[1]!.lastSeen).toBe(2);
    expect(retried.mails[0]!.reply.text).toBe("Ship once green");
    expect(retried.mails[0]!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    expect(retried.mails[0]!.reply.comments[0]?.text).toBe("Keep canary small");
    expect(retried.mails[1]!.reply.answers).toEqual({ proceed: { picked: ["no"] } });
  });

  it("supports Yes to remaining and whole-bundle Undo restoring composer words and answers", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(4);
    const deployBundle = bundle();
    using env = controller.start(
      [
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Deploy API?")],
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Run CI?")],
        }),
        makeStoredMail({
          id: m3,
          title: "Flush CDN",
          agent: "Edge bot",
          body: "CDN ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Flush CDN?")],
        }),
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composer).toBeEnabled();
    await expect.element(opened.screen.getByRole("button", { name: "Yes to all 3" })).toBeVisible();

    await rowOf(opened.screen, m2).getByRole("button", { name: "No", exact: true }).click();

    const yesRemaining = opened.screen.getByRole("button", { name: "Yes to remaining 2" });
    await expect.element(yesRemaining).toBeVisible();
    await composer.fill("Go ahead");
    await yesRemaining.click();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    const sent = env.replyCalls()[0]!;
    expect(sent.mails.map(({ reply }) => reply.answers.proceed)).toEqual([
      { picked: ["yes"] },
      { picked: ["no"] },
      { picked: ["yes"] },
    ]);
    expect(sent.mails.every(({ reply }) => reply.text === "Go ahead")).toBe(true);

    await expect.element(opened.screen.getByText('Sent "Yes to remaining 2"')).toBeVisible();
    await opened.screen.getByRole("button", { name: "Undo", exact: true }).click();

    await vi.waitFor(() => expect(env.undoCalls()).toHaveLength(1));
    expect(env.undoCalls()[0]).toEqual({
      mails: sent.mails.map(({ mailId, messageId }) => ({ mailId, messageId })),
    });
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 3" }))
      .toHaveValue("Go ahead");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(rowOf(opened.screen, m2).getByRole("button", { name: "No", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(rowOf(opened.screen, m3).getByRole("button", { name: "Yes", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("keeps typed words and answers when a new mail joins and updates the bundle title", async () => {
    const { m1, m2, m4, bundle } = makeCaseIds(5);
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: bundle("Two checks", undefined),
        questions: [yesNoQuestion("proceed", "Deploy API?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: bundle("Two checks", undefined),
        questions: [yesNoQuestion("proceed", "Run CI?")],
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    await rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }).click();
    await composer.fill("Hold off on prod");

    env.addMail(
      makeStoredMail({
        id: m4,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:04:00.000Z",
        bundle: bundle("Three checks", undefined),
        questions: [yesNoQuestion("proceed", "Purge cache?")],
      }),
    );

    await expect
      .element(opened.screen.getByRole("heading", { name: "Three checks" }))
      .toBeVisible();
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 3" }))
      .toHaveValue("Hold off on prod");

    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails.map(({ mailId }) => mailId)).toEqual([m1, m2, m4]);
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    expect(env.replyCalls()[0]!.mails.every(({ reply }) => reply.text === "Hold off on prod")).toBe(
      true,
    );
  });

  it("closes all rows in one Done call and undoes them together", async () => {
    const { m1, m2, bundle } = makeCaseIds(6);
    const deployBundle = bundle();
    using env = controller.start(
      [
        makeStoredMail({
          id: m1,
          title: "Deploy summary",
          agent: "Deploy bot",
          body: "Deployed cleanly.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "CI summary",
          agent: "CI watcher",
          body: "CI passed.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const done = opened.screen.getByRole("button", { name: "Done", exact: true });
    await expect.element(done).toBeVisible();
    await done.click();

    await vi.waitFor(() => expect(env.doneCalls()).toHaveLength(1));
    expect(env.doneCalls()[0]).toEqual({
      mails: [
        { mailId: m1, lastSeen: 1 },
        { mailId: m2, lastSeen: 1 },
      ],
      surface: "web",
    });

    await expect.element(opened.screen.getByText("Done (2)")).toBeVisible();
    await opened.screen.getByRole("button", { name: "Undo", exact: true }).click();
    await vi.waitFor(() => expect(env.undoCalls()).toHaveLength(1));
    expect(env.undoCalls()[0]).toEqual({
      mails: [
        { mailId: m1, messageId: null },
        { mailId: m2, messageId: null },
      ],
    });
  });

  it("delays all open mails in a bundle in one call and undoes them together", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(1280, 800);
    await using _desktop = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
    vi.setSystemTime(new Date(BASE_TIME));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const { m1, m2, m3, bundle } = makeCaseIds(7);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Deploy API?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Run CI?")],
      }),
      makeStoredMail({
        id: m3,
        title: "Standalone invoice",
        agent: "Billing",
        body: "Approve invoice?",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();
    await rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }).click();
    await composer.fill("Keep this note");

    await opened.screen.getByRole("button", { name: "Put off" }).click();
    await page.getByRole("menuitem", { name: /In 1 hour/ }).click();

    await vi.waitFor(() => expect(env.delayCalls()).toHaveLength(1));
    expect(env.delayCalls()[0]).toEqual({
      mailIds: [m1, m2],
      until: "2026-12-26T11:00:00.000Z",
    });

    await expect
      .element(opened.screen.getByRole("heading", { name: "Standalone invoice" }))
      .toBeVisible();
    await expect.element(opened.screen.getByRole("button", { name: /Delayed\s*2/ })).toBeVisible();
    await expect.element(opened.screen.getByText(/Put off until/)).toBeVisible();

    await opened.screen.getByRole("button", { name: "Undo", exact: true }).click();
    await vi.waitFor(() => expect(env.delayCalls()).toHaveLength(2));
    expect(env.delayCalls()[1]).toEqual({
      mailIds: [m1, m2],
      until: null,
    });

    await expect
      .element(opened.screen.getByRole("heading", { name: "Deploy checks" }))
      .toBeVisible();
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toHaveValue("Keep this note");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
  });
});
