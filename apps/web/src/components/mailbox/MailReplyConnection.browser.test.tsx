import { uploadMailFile } from "./mailUpload";
import { mailSigningFixture } from "./mailSigning.testkit";
import { sha256Hex } from "@t3tools/shared/signedText";
import { RegistryProvider, useAtomInitialValues } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { AssetUrlMinter } from "@t3tools/client-runtime/state/assets";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  AuthStandardClientScopes,
  type ComposerAction,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  MailFile,
  MailFileHash,
  MailId,
  MailMessageId,
  MailMessageIdReusedError,
  MailMovedOnError,
  mailNeedsAttention,
  MailNotFoundError,
  ORCHESTRATION_PROTOCOL_VERSION,
  type OpenMailQuestion,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type AssetCreateUrlInput,
  type AttachmentCreateUploadUrlInput,
  type MailAddFileInput,
  type MailDetail,
  type MailHeldResult,
  type MailInput,
  type MailMessageView,
  type MailReply,
  type MailReplyInput,
  type MailReplyKind,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailSummary,
  type MailUndoInput,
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { RpcClientError, RpcSchema } from "effect/rpc";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { APP_VERSION } from "~/branding";
import { connectionAtomRuntime } from "~/connection/runtime";
import * as ConnectionStorage from "~/connection/storage";
import * as Runtime from "~/lib/runtime";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { useWaitingMailCount } from "~/state/mailbox";

import { act, fakeTimers, render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider } from "../ui/toast";
import { SidebarProvider } from "../ui/sidebar";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { MailboxPage } from "./MailboxPage";
import { MailQueue } from "./MailQueue";
import { MailSigningBanner } from "./MailSigningBanner";

const MAILBOX_ENV_ID = EnvironmentId.make("mailbox-connection-test-env");
const BASE_TIME = "2026-12-25T20:00:00.000Z";
const UNDO_TIME = "2026-12-25T20:00:10.000Z";
const CART_SHA = MailFileHash.make("a".repeat(64));
const AGENT_THREAD_ID = ThreadId.make("thread-release-check");

const AUTH = {
  policy: "loopback-browser",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["browser-session-cookie"],
  sessionCookieName: "t3_session",
} as const;

const DESCRIPTOR_INPUT = {
  environmentId: MAILBOX_ENV_ID,
  label: "Mailbox host",
  platform: { os: "linux", arch: "x64" },
  serverVersion: APP_VERSION,
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: {
    mailbox: true,
    mailboxDelay: true,
    mailboxSignedReplies: true,
    signedMessages: true,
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
    cwd: "/workspace/mailbox-test",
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
  environmentId: MAILBOX_ENV_ID,
  label: "Mailbox host",
  httpBaseUrl: window.location.origin,
  wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
});

const PREPARED: PreparedConnection = {
  environmentId: MAILBOX_ENV_ID,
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

const makePictureDataUrl = (): string => {
  const canvas = document.createElement("canvas");
  canvas.width = 240;
  canvas.height = 160;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#dbeafe";
  context.fillRect(0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png");
};

const stripAction = ({ action: _, ...reply }: MailReply): MailReply => reply;

const lostTransportError = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "socket closed",
      cause: new Error("socket closed"),
    }),
  });

type ReplyBehavior =
  | "ok"
  | "cut_before"
  | "cut_after"
  | { readonly kind: "moved_on"; readonly body: string };

interface RecordedReplyCall {
  readonly input: MailReplyInput;
  readonly outcome: "ok" | "cut_before" | "cut_after" | "moved_on" | "duplicate" | "reused_error";
}

interface StoredTestMail {
  detail: MailDetail;
  revision: number;
  undoWindowMs: number;
  readonly resultsByMessageId: Map<
    MailMessageId,
    { readonly reply: MailReply; readonly result: MailHeldResult }
  >;
  readonly undoneIds: Set<MailMessageId>;
}

const makeInitialMail = (
  mailId: MailId,
  options?: {
    readonly title?: string;
    readonly body?: string;
    readonly actions?: ReadonlyArray<ComposerAction>;
    readonly questions?: ReadonlyArray<OpenMailQuestion>;
    readonly extraMessages?: ReadonlyArray<MailMessageView>;
    readonly undoWindowMs?: number;
  },
): StoredTestMail => {
  const actions = options?.actions ?? [];
  const questions = options?.questions ?? [];
  const origin = {
    arrivedOver: { via: "this_machine" as const, machine: "Mailbox host" },
    claimed: {
      environmentId: MAILBOX_ENV_ID,
      machine: "Mailbox host",
      origin: "internal" as const,
      thread: { threadId: AGENT_THREAD_ID, title: "Release check" },
    },
  };
  const firstMessage: MailMessageView = {
    id: MailMessageId.make(mailId),
    seq: 1,
    at: BASE_TIME,
    by: "agent",
    body: options?.body ?? "Check the cart picture before we ship.",
    ...(actions.length > 0 ? { actions: [...actions] } : {}),
    ...(questions.length > 0 ? { questions: [...questions] } : {}),
    files: [
      {
        sha256: CART_SHA,
        name: "cart.png",
        caption: "Cart",
        mimeType: "image/png",
        bytes: 120,
        state: "here",
      },
    ],
  };
  const detail: MailDetail = {
    id: mailId,
    supportsReplyKind: true,
    revision: 1,
    kind: "decision",
    title: options?.title ?? "Release review",
    originalTitle: options?.title ?? "Release review",
    origin,
    sentAt: BASE_TIME,
    queuedAt: BASE_TIME,
    status: { state: "open" },
    opened: false,
    questionCount: questions.length,
    fileCount: 1,
    written: null,
    questions: [...questions],
    combined: [],
    actions: [...actions],
    panel: null,
    predictions: {},
    draft: null,
    messages: [firstMessage, ...(options?.extraMessages ?? [])],
    about: [],
    closing: null,
  };
  return {
    detail,
    revision: 1,
    undoWindowMs: options?.undoWindowMs ?? 0,
    resultsByMessageId: new Map(),
    undoneIds: new Set(),
  };
};

const toSummary = ({ detail, revision }: StoredTestMail): MailSummary => ({
  id: detail.id,
  revision,
  kind: detail.kind,
  title: detail.title,
  origin: detail.origin,
  sentAt: detail.sentAt,
  ...(detail.queuedAt === undefined ? {} : { queuedAt: detail.queuedAt }),
  status: detail.status,
  opened: detail.opened,
  questionCount: detail.questionCount,
  fileCount: detail.fileCount,
});

function createMailboxController() {
  const mails = new Map<MailId, StoredTestMail>();
  const subscribers = new Set<Queue.Queue<MailboxSnapshot>>();
  const pendingUploads = new Map<
    string,
    { readonly name: string; readonly mimeType: string; bytes: number; body?: Blob }
  >();
  let closedRevision = 0;
  let uploadCounter = 0;
  let saveCounter = 0;
  let generation = 1;
  let signedOnly = false;
  let mismatchedHash = false;
  let disconnectBeforeSnapshot = false;
  let nextReplyBehavior: ReplyBehavior = "ok";
  let replyCalls: RecordedReplyCall[] = [];
  let undoCalls: MailUndoInput[] = [];
  let saveDraftCalls: MailSaveDraftInput[] = [];
  let verdict: Effect.Effect<MailReplyKind["is"] | null> = Effect.succeed(null);
  let addFileCalls: Array<{ readonly input: MailAddFileInput; readonly returned: MailFile }> = [];
  let uploadUrlCalls = 0;
  let getCalls: MailId[] = [];
  let getGate: Deferred.Deferred<void> | null = null;
  let pictureDataUrl = "";
  let online = true;

  type ConnectionTransition =
    | { readonly kind: "disconnect"; readonly phase: "backoff" | "offline" }
    | { readonly kind: "reconnect" };

  let transitionQueue: Queue.Queue<ConnectionTransition> | null = null;
  let initialOnline = true;

  const snapshot = (): MailboxSnapshot => {
    const active = [...mails.values()].filter(({ detail }) => detail.status.state !== "closed");
    return {
      now: BASE_TIME,
      mails: active.map(toSummary),
      newIcons: {},
      counts: {
        open: active.filter(({ detail }) => mailNeedsAttention(detail)).length,
        incoming: active.filter(({ detail }) => detail.status.state === "incoming").length,
      },
      closedRevision,
      stuck: [],
    };
  };

  const publishSnapshot = () => {
    const next = snapshot();
    for (const queue of subscribers) {
      Queue.offerUnsafe(queue, next);
    }
  };

  const commitReply = (
    stored: StoredTestMail,
    entry: MailReplyInput["mails"][number],
    surface: MailReplyInput["surface"],
  ): MailHeldResult => {
    const heldUntil = stored.undoWindowMs > 0 ? UNDO_TIME : BASE_TIME;
    const nextSeq = stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
    const userMessage: MailMessageView = {
      id: entry.messageId,
      seq: nextSeq,
      at: BASE_TIME,
      by: "user",
      lastSeen: entry.lastSeen,
      surface,
      reply: entry.reply,
      ...(entry.kind === undefined ? {} : { kind: entry.kind }),
      ...(stored.undoWindowMs > 0 ? { undoUntil: heldUntil } : {}),
      delivery: { reached: "not_yet" },
    };
    const nextStatus: MailDetail["status"] =
      entry.kind?.is === "chat"
        ? { state: "open", waitingOnAgent: BASE_TIME }
        : stored.undoWindowMs > 0
          ? ({ state: "held", outcome: "answered", undoUntil: heldUntil } as const)
          : ({ state: "closed", outcome: "answered", closedAt: BASE_TIME } as const);
    stored.revision += 1;
    if (nextStatus.state === "closed") closedRevision += 1;
    stored.detail = {
      ...stored.detail,
      revision: stored.revision,
      status: nextStatus,
      draft:
        entry.basedOn === undefined ||
        (stored.detail.draft !== null &&
          (stored.detail.draft.savedAt === entry.basedOn ||
            Equal.equals(stored.detail.draft.reply, stripAction(entry.reply))))
          ? null
          : stored.detail.draft,
      messages: [...stored.detail.messages, userMessage],
    };
    const result: MailHeldResult = { now: BASE_TIME, undoUntil: heldUntil };
    stored.resultsByMessageId.set(entry.messageId, { reply: entry.reply, result });
    return result;
  };

  const putDraft = (stored: StoredTestMail, reply: MailReply) => {
    saveCounter += 1;
    stored.detail = {
      ...stored.detail,
      draft: {
        reply: stripAction(reply),
        savedAt: `2026-12-25T20:00:${String(saveCounter).padStart(2, "0")}.000Z`,
      },
    };
  };

  const disconnect = (phase: "backoff" | "offline") => {
    online = false;
    initialOnline = false;
    if (transitionQueue !== null) {
      Queue.offerUnsafe(transitionQueue, { kind: "disconnect", phase });
    }
  };

  const reconnect = () => {
    online = true;
    initialOnline = true;
    if (transitionQueue !== null) {
      Queue.offerUnsafe(transitionQueue, { kind: "reconnect" });
    }
  };

  const makeSession = (): RpcSession => {
    const config = {
      ...SERVER_CONFIG,
      settings: { ...SERVER_CONFIG.settings, signedMessagesOnly: signedOnly },
    };
    const subscribeConfig = () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config }),
        Stream.never,
      );

    const handlers: Record<string, (input: never) => unknown> = {
      [WS_METHODS.subscribeServerConfig]: subscribeConfig,
      [WS_METHODS.mailboxSubscribe]: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (disconnectBeforeSnapshot) {
              disconnectBeforeSnapshot = false;
              disconnect("offline");
              return Stream.never;
            }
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
        Effect.gen(function* () {
          getCalls.push(mailId);
          const gate = getGate;
          if (gate !== null) yield* Deferred.await(gate);
          const stored = mails.get(mailId);
          return stored === undefined ? yield* new MailNotFoundError({ mailId }) : stored.detail;
        }),
      [WS_METHODS.mailboxReply]: (input: MailReplyInput) =>
        Effect.gen(function* () {
          const [entry] = input.mails;
          const stored = mails.get(entry.mailId);
          if (stored === undefined) {
            return yield* new MailNotFoundError({ mailId: entry.mailId });
          }
          const behavior = nextReplyBehavior;
          if (behavior === "cut_before") {
            nextReplyBehavior = "ok";
            replyCalls.push({ input, outcome: "cut_before" });
            disconnect("backoff");
            return yield* lostTransportError();
          }
          if (behavior === "cut_after") {
            nextReplyBehavior = "ok";
            commitReply(stored, entry, input.surface);
            replyCalls.push({ input, outcome: "cut_after" });
            disconnect("backoff");
            return yield* lostTransportError();
          }
          if (typeof behavior === "object" && behavior.kind === "moved_on") {
            nextReplyBehavior = "ok";
            const nextSeq =
              stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
            const agentMessage: MailMessageView = {
              id: MailMessageId.make(
                `aabbccdd-0000-4000-8000-${String(nextSeq).padStart(12, "0")}`,
              ),
              seq: nextSeq,
              at: UNDO_TIME,
              by: "agent",
              body: behavior.body,
              files: [],
            };
            stored.revision += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              messages: [...stored.detail.messages, agentMessage],
            };
            replyCalls.push({ input, outcome: "moved_on" });
            return yield* new MailMovedOnError({ mailId: entry.mailId, newest: nextSeq });
          }
          const existing = stored.resultsByMessageId.get(entry.messageId);
          if (existing !== undefined) {
            if (Equal.equals(existing.reply, entry.reply)) {
              replyCalls.push({ input, outcome: "duplicate" });
              return existing.result;
            }
            replyCalls.push({ input, outcome: "reused_error" });
            return yield* new MailMessageIdReusedError({
              mailId: entry.mailId,
              messageId: entry.messageId,
            });
          }
          const result = commitReply(stored, entry, input.surface);
          replyCalls.push({ input, outcome: "ok" });
          publishSnapshot();
          return result;
        }),
      [WS_METHODS.mailboxUndo]: (input: MailUndoInput) =>
        Effect.suspend(() => {
          undoCalls.push(input);
          for (const { mailId, messageId } of input.mails) {
            const stored = mails.get(mailId);
            if (stored === undefined || messageId === null) continue;
            const target = stored.detail.messages.find((msg) => msg.id === messageId);
            if (target === undefined || target.by !== "user") continue;
            const remaining = stored.detail.messages.filter((msg) => msg.id !== messageId);
            const [first, ...rest] = remaining;
            if (first === undefined) continue;
            stored.undoneIds.add(messageId);
            stored.revision += 1;
            saveCounter += 1;
            stored.detail = {
              ...stored.detail,
              revision: stored.revision,
              status: { state: "open" },
              messages: [first, ...rest],
              draft: {
                reply: stripAction(target.reply),
                savedAt: `2026-12-25T20:00:${String(saveCounter).padStart(2, "0")}.000Z`,
              },
            };
          }
          publishSnapshot();
          return Effect.void;
        }),
      [WS_METHODS.mailboxSaveDraft]: (input: MailSaveDraftInput) =>
        Effect.suspend(() => {
          saveDraftCalls.push(input);
          const stored = mails.get(input.mailId);
          if (stored === undefined)
            return Effect.fail(new MailNotFoundError({ mailId: input.mailId }));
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
          putDraft(stored, input.reply);
          return answered("saved");
        }),
      [WS_METHODS.mailboxDraftVerdict]: () => verdict,
      [WS_METHODS.attachmentsCreateUploadUrl]: (input: AttachmentCreateUploadUrlInput) =>
        Effect.sync(() => {
          uploadUrlCalls += 1;
          uploadCounter += 1;
          const attachmentId = `mail-upload-${uploadCounter}`;
          pendingUploads.set(attachmentId, {
            name: input.name,
            mimeType: input.mimeType,
            bytes: input.sizeBytes,
          });
          return {
            attachmentId,
            relativeUrl: `/test-mail-upload/${attachmentId}`,
            expiresAt: 4_000_000_000_000,
          };
        }),
      [WS_METHODS.attachmentsDelete]: () => Effect.void,
      [WS_METHODS.mailboxAddFile]: (input: MailAddFileInput) =>
        Effect.promise(async () => {
          const pending = pendingUploads.get(input.attachmentId);
          const hash = MailFileHash.make(
            mismatchedHash
              ? "f".repeat(64)
              : sha256Hex(new Uint8Array(await pending!.body!.arrayBuffer())),
          );
          const returned: MailFile = {
            sha256: hash,
            name: input.name,
            mimeType: pending?.mimeType ?? "image/png",
            bytes: pending?.bytes ?? 100,
          };
          addFileCalls.push({ input, returned });
          return returned;
        }),
      [WS_METHODS.assetsCreateUrl]: (_input: AssetCreateUrlInput) =>
        Effect.sync(() => {
          if (pictureDataUrl === "") pictureDataUrl = makePictureDataUrl();
          return { relativeUrl: pictureDataUrl, expiresAt: 4_000_000_000_000 };
        }),
      [WS_METHODS.mailboxOpened]: () => Effect.void,
      [WS_METHODS.mailboxLeft]: () => Effect.void,
      [WS_METHODS.mailboxGuidelines]: () => Effect.succeed({ text: null, path: null }),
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
      initialConfig: Effect.succeed(config),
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
        generation,
      });
      const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession>>(
        initialOnline ? Option.some(makeSession()) : Option.none(),
      );
      const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some(PREPARED),
      );
      const entriesRef = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map([[MAILBOX_ENV_ID, CATALOG_ENTRY]]));
      const networkRef = yield* SubscriptionRef.make<"online" | "offline">("online");
      const queue = yield* Queue.unbounded<ConnectionTransition>();
      transitionQueue = queue;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (transitionQueue === queue) transitionQueue = null;
        }),
      );
      yield* Stream.fromQueue(queue).pipe(
        Stream.runForEach((transition) => {
          if (transition.kind === "disconnect") {
            return Effect.all([
              SubscriptionRef.set(sessionRef, Option.none()),
              SubscriptionRef.set(stateRef, {
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network:
                  transition.phase === "offline" ? ("offline" as const) : ("online" as const),
                phase: transition.phase,
                attempt: 1,
                generation,
              }),
            ]);
          }
          generation += 1;
          return Effect.all([
            SubscriptionRef.set(stateRef, {
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              network: "online" as const,
              phase: "connected" as const,
              attempt: 1,
              generation,
            }),
            SubscriptionRef.set(sessionRef, Option.some(makeSession())),
          ]);
        }),
        Effect.forkScoped,
      );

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

  const signing = mailSigningFixture();
  const layer = Layer.mergeAll(
    signing.layer,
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
    const openUrls = new WeakMap<XMLHttpRequest, string>();
    const realOpen = XMLHttpRequest.prototype.open;
    const openSpy = vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(function (
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      openUrls.set(this, String(url));
      return (realOpen as (...args: unknown[]) => void).call(this, method, url, ...rest);
    });
    const statusSpy = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
    const sendSpy = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
      this: XMLHttpRequest,
      body?: Document | XMLHttpRequestBodyInit | null,
    ) {
      const targetUrl = openUrls.get(this) ?? "";
      const match = /\/test-mail-upload\/([^/?#]+)/u.exec(targetUrl);
      if (match !== null) {
        const attachmentId = match[1]!;
        const entry = pendingUploads.get(attachmentId);
        if (entry !== undefined && body instanceof Blob) {
          entry.bytes = body.size;
          entry.body = body;
        }
      }
      queueMicrotask(() => {
        if (!online) {
          this.dispatchEvent(new ProgressEvent("error"));
          return;
        }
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
    start(
      mailId: MailId,
      options?: {
        readonly title?: string;
        readonly body?: string;
        readonly actions?: ReadonlyArray<ComposerAction>;
        readonly questions?: ReadonlyArray<OpenMailQuestion>;
        readonly extraMessages?: ReadonlyArray<MailMessageView>;
        readonly undoWindowMs?: number;
        readonly signedOnly?: boolean;
        readonly mismatchedHash?: boolean;
        readonly disconnectBeforeSnapshot?: boolean;
      },
    ) {
      signedOnly = options?.signedOnly ?? false;
      mismatchedHash = options?.mismatchedHash ?? false;
      disconnectBeforeSnapshot = options?.disconnectBeforeSnapshot ?? false;
      window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
      window.localStorage.removeItem("t3code:mail-unclear-sends:v2");
      window.localStorage.removeItem("t3code:mail-drafts:v1");
      mails.clear();
      pendingUploads.clear();
      signing.reset();
      nextReplyBehavior = "ok";
      replyCalls = [];
      undoCalls = [];
      saveDraftCalls = [];
      verdict = Effect.succeed(null);
      addFileCalls = [];
      uploadUrlCalls = 0;
      getCalls = [];
      getGate = null;
      const stored = makeInitialMail(mailId, options);
      mails.set(mailId, stored);
      reconnect();
      publishSnapshot();
      const http = installHttp();
      return {
        mail: () => mails.get(mailId)!,
        setNextReplyBehavior: (behavior: ReplyBehavior) => {
          nextReplyBehavior = behavior;
        },
        setUndoWindowMs: (ms: number) => {
          mails.get(mailId)!.undoWindowMs = ms;
        },
        setVerdict: (value: MailReplyKind["is"] | Effect.Effect<MailReplyKind["is"]>) => {
          verdict = typeof value === "string" ? Effect.succeed(value) : value;
        },
        update: (change: (detail: MailDetail) => MailDetail) => {
          stored.revision += 1;
          stored.detail = { ...change(stored.detail), revision: stored.revision };
          if (stored.detail.status.state === "closed") closedRevision += 1;
          publishSnapshot();
        },
        holdGet: () => {
          const gate = Deferred.makeUnsafe<void>();
          getGate = gate;
          return () => {
            if (getGate === gate) getGate = null;
            Deferred.doneUnsafe(gate, Exit.void);
          };
        },
        draftElsewhere: (text: string) =>
          putDraft(mails.get(mailId)!, { text, answers: {}, comments: [], files: [] }),
        disconnect,
        reconnect,
        signing,
        replyCalls: () => replyCalls,
        undoCalls: () => undoCalls,
        saveDraftCalls: () => saveDraftCalls,
        addFileCalls: () => addFileCalls,
        uploadUrlCalls: () => uploadUrlCalls,
        getCalls: () => getCalls,
        [Symbol.dispose]: () => {
          http[Symbol.dispose]();
          window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
          window.localStorage.removeItem("t3code:mail-unclear-sends:v2");
          window.localStorage.removeItem("t3code:mail-drafts:v1");
        },
      };
    },
  };
}

const mailboxController = createMailboxController();

const INITIAL_VALUES = [[connectionAtomRuntime.layer, mailboxController.layer]] as const;

function ConnectionSetup({ children }: { readonly children: ReactNode }) {
  useAtomInitialValues(INITIAL_VALUES);
  return children;
}

function QueueWithCount() {
  const count = useWaitingMailCount();
  return (
    <aside className="flex w-64 shrink-0 flex-col bg-sidebar">
      <output>Waiting: {count}</output>
      <MailQueue />
    </aside>
  );
}

function makeMailboxRouter(initialPath: string, showQueue = false) {
  const rootRoute = createRootRoute();
  const chat = createRoute({
    getParentRoute: () => rootRoute,
    id: "_chat",
    component: () => (
      <SidebarProvider defaultOpen={showQueue}>
        <AnchoredToastProvider>
          <ToastProvider>
            <SharedTooltipProvider>
              {showQueue ? <QueueWithCount /> : null}
              <Outlet />
            </SharedTooltipProvider>
          </ToastProvider>
        </AnchoredToastProvider>
      </SidebarProvider>
    ),
  });
  const mailboxIndexRoute = createRoute({
    getParentRoute: () => chat,
    path: "/mailbox",
    component: () => <MailboxPage />,
  });
  const mailRoute = createRoute({
    getParentRoute: () => chat,
    path: "/mailbox/$mailId",
    component: function MailDetailRoute() {
      const { mailId } = mailRoute.useParams();
      return <MailboxPage mailId={mailId as MailId} />;
    },
  });
  return createRouter({
    routeTree: rootRoute.addChildren([chat.addChildren([mailboxIndexRoute, mailRoute])]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
    disableGlobalCatchBoundary: true,
  });
}

async function openMailPage(mailId: MailId, showQueue = false) {
  const router = makeMailboxRouter(`/mailbox/${mailId}`, showQueue);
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
  await expect
    .element(screen.getByRole("textbox", { name: "Reply to Release check" }))
    .toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Open Cart" })).toBeVisible();
  const owned = stack.move();
  return {
    screen,
    router,
    composer: () => screen.getByRole("textbox", { name: "Reply to Release check" }),
    sendButton: () => screen.getByRole("button", { name: "Send", exact: true }),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

async function addCartPin(screen: Awaited<ReturnType<typeof render>>, note: string) {
  await screen.getByRole("button", { name: "Open Cart" }).click();
  const photo = page.getByRole("img", { name: "Cart", exact: true });
  await expect.element(photo).toBeVisible();
  await photo.click({ position: { x: 40, y: 40 } });
  const editor = page.getByPlaceholder("Comment on this spot…");
  await expect.element(editor).toBeVisible();
  await editor.fill(note);
  await page.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect.element(editor).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Close picture", exact: true }).click();
  await expect.element(screen.getByText(note)).toBeVisible();
}

describe("chat and answers in one mail", () => {
  it.each(["answer", "chat"] as const)(
    "keeps a user choice of %s when an action sends the draft",
    async (is) => {
      const mailId = MailId.make(
        is === "chat"
          ? "aabbccdd-0000-4000-8000-000000000028"
          : "aabbccdd-0000-4000-8000-000000000021",
      );
      using mailbox = mailboxController.start(mailId, {
        actions: [{ id: "ship", label: "Ship it" }],
      });
      mailbox.setVerdict(is === "chat" ? "answer" : "chat");
      await using opened = await openMailPage(mailId);
      await opened.composer().fill("Tell me when it's out.");
      await opened.screen
        .getByRole("button", { name: is === "chat" ? "Leaves when sent" : "Stays open" })
        .click();
      await opened.screen.getByRole("button", { name: "Ship it" }).click();
      await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
      expect(mailbox.replyCalls()[0]?.input.mails[0]).toMatchObject({
        kind: { is, by: "user" },
        reply: { action: { id: "ship" }, text: "Tell me when it's out." },
      });
      expect(mailbox.signing.calls[0]?.text).toContain(`Kind: ${is}`);
    },
  );

  it("sends with Enter after a pointer flip and restores that flip on Undo", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000022");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 10_000 });
    mailbox.setVerdict("answer");
    await using opened = await openMailPage(mailId);
    await opened.composer().fill("Why was it changed?");
    await opened.screen.getByRole("button", { name: "Leaves when sent" }).click();
    await expect.element(opened.composer()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const conversation = opened.screen.getByRole("list", { name: "Conversation" });
    await conversation.getByRole("button", { name: "Undo" }).click();
    await expect.element(opened.composer()).toHaveValue("Why was it changed?");
    await expect.element(opened.screen.getByRole("button", { name: "Stays open" })).toBeVisible();
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    expect(mailbox.replyCalls().map((call) => call.input.mails[0].kind)).toEqual([
      { is: "chat", by: "user" },
      { is: "chat", by: "user" },
    ]);
  });

  it("uses the original send behavior with an older mailbox", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000023");
    using mailbox = mailboxController.start(mailId);
    mailbox.update(({ supportsReplyKind: _support, ...mail }) => mail);
    mailbox.setVerdict("chat");
    await using opened = await openMailPage(mailId);
    await opened.composer().fill("Why did it change?");
    await vi.waitFor(() => expect(mailbox.saveDraftCalls()).toHaveLength(1), { timeout: 4_000 });
    expect(mailbox.saveDraftCalls()[0]?.predictKind).toBeUndefined();
    expect(opened.screen.getByRole("button", { name: "Stays open" }).query()).toBeNull();
    await opened.sendButton().click();
    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();
    expect(mailbox.replyCalls()[0]?.input.mails[0].kind).toBeUndefined();
  });

  it("leaves the kind off a retry after reconnecting to an older mailbox", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000036");
    using mailbox = mailboxController.start(mailId);
    mailbox.setVerdict("chat");
    await using opened = await openMailPage(mailId);
    await opened.composer().fill("Why did it change?");
    const stays = opened.screen.getByRole("button", { name: "Stays open" });
    await expect.element(stays).toBeVisible();
    mailbox.setNextReplyBehavior("cut_before");
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    mailbox.update(({ supportsReplyKind: _support, ...mail }) => mail);
    mailbox.reconnect();
    await vi.waitFor(() => expect(stays.query()).toBeNull());
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    expect(mailbox.replyCalls()[1]?.input.mails[0].kind).toBeUndefined();
    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();
  });

  it("offers an answer for files alone, including a mail left on its own from a bundle", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000024");
    using mailbox = mailboxController.start(mailId);
    mailbox.update((mail) => ({ ...mail, bundle: { id: "checkout", title: "Checkout" } }));
    await using opened = await openMailPage(mailId);
    const picker = opened
      .composer()
      .element()
      .closest("form")!
      .querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(picker, new File(["test"], "notes.txt", { type: "text/plain" }));
    await expect.element(opened.sendButton()).toBeEnabled();
    await opened.screen.getByRole("button", { name: "Leaves when sent" }).click();
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    expect(mailbox.replyCalls()[0]?.input.mails[0].kind).toEqual({ is: "chat", by: "user" });
    expect(mailbox.saveDraftCalls().every((input) => input.predictKind === undefined)).toBe(true);
  });

  it("saves edits during a slow verdict and compares the answers that are still in the mail", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000029");
    using mailbox = mailboxController.start(mailId);
    mailbox.update((mail) => ({
      ...mail,
      draft: {
        savedAt: BASE_TIME,
        reply: {
          text: "",
          files: [],
          comments: [],
          answers: { old: { picked: ["Yes"] }, blank: { typed: " " } },
        },
      },
    }));
    const started = Promise.withResolvers<void>();
    const slow = Promise.withResolvers<MailReplyKind["is"]>();
    mailbox.setVerdict(
      Effect.promise(() => {
        started.resolve();
        return slow.promise;
      }),
    );
    await using opened = await openMailPage(mailId);
    await opened.composer().fill("Yes");
    await started.promise;
    mailbox.setVerdict("chat");
    await opened.composer().fill("Yes, but how soon?");
    const stays = opened.screen.getByRole("button", { name: "Stays open" });
    await expect.element(stays).toBeVisible();
    expect(mailbox.saveDraftCalls().map(({ reply }) => reply.text)).toEqual([
      "Yes",
      "Yes, but how soon?",
    ]);
    await act(async () => slow.resolve("answer"));
    await stays.click();
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    expect(mailbox.replyCalls()[0]?.input.mails[0]).toMatchObject({
      kind: { is: "answer", by: "user" },
      reply: { text: "Yes, but how soon?", answers: {} },
    });
  });

  it("retries with a new message id when the user flips after losing the connection", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000025");
    using mailbox = mailboxController.start(mailId);
    mailbox.setVerdict("chat");
    await using opened = await openMailPage(mailId);
    await opened.composer().fill("Please check the cart.");
    const stays = opened.screen.getByRole("button", { name: "Stays open" });
    await expect.element(stays).toBeVisible();
    mailbox.setNextReplyBehavior("cut_before");
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    mailbox.reconnect();
    await stays.click();
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    const [first, second] = mailbox.replyCalls().map((call) => call.input.mails[0]);
    expect(second?.kind).toEqual({ is: "answer", by: "user" });
    expect(second?.messageId).not.toBe(first?.messageId);
  });

  it("keeps Send still, honors the flip and shows the agent's reply inline", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000011");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 10_000 });
    mailbox.setVerdict("answer");
    await using opened = await openMailPage(mailId, true);
    const { screen } = opened;
    const stays = screen.getByRole("button", { name: "Stays open" });
    const leaves = screen.getByRole("button", { name: "Leaves when sent" });
    await opened.composer().fill("What changed in the cart?");
    const sendRect = () => opened.sendButton().element().getBoundingClientRect().toJSON();
    const before = sendRect();
    expect(stays.query()).toBeNull();
    expect(leaves.query()).toBeNull();
    await expect.element(leaves).toBeVisible();
    expect(mailbox.saveDraftCalls()[0]?.predictKind).toBe(true);
    expect(sendRect()).toEqual(before);
    await leaves.hover();
    await expect.element(page.getByText("Keep this mail in the list when you send")).toBeVisible();
    await leaves.click();
    await expect.element(stays).toBeVisible();
    expect(sendRect()).toEqual(before);
    await opened.composer().hover();
    await stays.hover();
    await expect.element(page.getByText("Take this mail off the list when you send")).toBeVisible();
    await opened.sendButton().click();
    const conversation = screen.getByRole("list", { name: "Conversation" });
    await expect.element(conversation.getByText("What changed in the cart?")).toBeVisible();
    await expect.element(conversation.getByRole("button", { name: "Undo" })).toBeVisible();
    expect(mailbox.replyCalls()[0]?.input.mails[0].kind).toEqual({ by: "user", is: "chat" });
    const progress = conversation.getByText(/The agent is on it ·/);
    await expect.element(progress).toBeVisible();
    await expect.element(screen.getByText("With agent")).toBeVisible();
    await expect.element(screen.getByText("Waiting: 0")).toBeVisible();
    await expect.element(opened.composer()).toHaveValue("");
    const last = mailbox.mail().detail.messages.at(-1);
    if (last?.by !== "user") throw new Error("Missing submitted reply");
    const { undoUntil: _undoUntil, ...sent } = last;
    mailbox.update((mail) => ({
      ...mail,
      messages: [mail.messages[0], { ...sent, delivery: { reached: "thread", at: UNDO_TIME } }],
    }));
    await expect
      .element(conversation.getByRole("button", { name: "Undo" }))
      .not.toBeInTheDocument();
    await expect.element(progress).toBeVisible();
    mailbox.update((mail) => ({
      ...mail,
      status: { state: "open" },
      messages: [
        ...mail.messages,
        {
          by: "agent",
          id: MailMessageId.make("aabbccdd-0000-4000-8000-000000000012"),
          seq: 3,
          at: UNDO_TIME,
          body: "The total now includes tax.",
          files: [],
        },
      ],
    }));
    await expect.element(conversation.getByText("The total now includes tax.")).toBeVisible();
    await expect.element(screen.getByText("Waiting: 1")).toBeVisible();
    expect(progress.query()).toBeNull();
    expect(screen.getByText("With agent").query()).toBeNull();
    expect(opened.router.state.location.pathname).toBe(`/mailbox/${mailId}`);
  });

  it("drops a flip on editing and moves on when the new draft is an answer", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000013");
    using mailbox = mailboxController.start(mailId);
    mailbox.setVerdict("chat");
    await using opened = await openMailPage(mailId);
    const stays = opened.screen.getByRole("button", { name: "Stays open" });
    const leaves = opened.screen.getByRole("button", { name: "Leaves when sent" });
    await opened.composer().fill("Why change it?");
    await stays.click();
    await expect.element(leaves).toBeVisible();
    mailbox.setVerdict("answer");
    await opened.composer().fill("Use the new version.");
    expect(leaves.query()).toBeNull();
    expect(stays.query()).toBeNull();
    await expect.element(leaves).toBeVisible();
    await opened.sendButton().click();
    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();
    expect(mailbox.replyCalls()[0]?.input.mails[0].kind).toEqual({ by: "t3", is: "answer" });
    expect(mailbox.signing.calls[0]?.text).not.toContain("Kind:");
  });

  it("sends before the verdict and keeps a late answer in view only until leaving", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000014");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 10_000 });
    await using opened = await openMailPage(mailId, true);
    await opened.composer().fill("Go ahead.");
    await opened.sendButton().click();
    const row = opened.screen.getByRole("link", { name: /Release review/ });
    await expect.element(row.getByText("With agent")).toBeVisible();
    expect(mailbox.replyCalls()[0]?.input.mails[0].kind).toEqual({ by: "t3", is: "chat" });
    const last = mailbox.mail().detail.messages.at(-1);
    if (last?.by !== "user") throw new Error("Missing submitted reply");
    mailbox.update((mail) => ({
      ...mail,
      status: { state: "held", outcome: "answered", undoUntil: UNDO_TIME },
      messages: [mail.messages[0], { ...last, kind: { is: "answer", by: "t3" } }],
    }));
    await expect
      .element(opened.screen.getByRole("button", { name: "Done" }))
      .not.toBeInTheDocument();
    await expect.element(row).toBeVisible();
    mailbox.update((mail) => ({
      ...mail,
      status: { state: "closed", outcome: "answered", closedAt: UNDO_TIME },
    }));
    await expect.element(opened.screen.getByText("Go ahead.")).toBeVisible();
    await expect.element(opened.screen.getByText(/The agent is on it ·/)).toBeVisible();
    await expect.element(row).toBeVisible();
    const { undoUntil: _, ...sent } = last;
    mailbox.update((mail) => ({
      ...mail,
      messages: [
        mail.messages[0],
        {
          ...sent,
          kind: { is: "answer", by: "t3" },
          delivery: {
            reached: "not_yet",
            waits: {
              reason: "signed_only",
              thread: { environmentId: MAILBOX_ENV_ID, threadId: AGENT_THREAD_ID },
            },
          },
        },
      ],
    }));
    await expect.element(opened.screen.getByText(/takes only signed messages/)).toBeVisible();
    await expect.element(opened.screen.getByText(/The agent is on it/)).not.toBeInTheDocument();
    await expect.element(row.getByText("With agent")).not.toBeInTheDocument();
    await expect.element(row).toBeVisible();
    await act(async () => {
      await opened.router.navigate({ to: "/mailbox" });
    });
    await expect.element(row).not.toBeInTheDocument();
    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();
  });

  it("offers the word for a follow-up to a late answer and shows an agent's scheduled reply", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000026");
    using mailbox = mailboxController.start(mailId);
    await using opened = await openMailPage(mailId, true);
    await opened.composer().fill("Go ahead.");
    await opened.sendButton().click();
    const row = opened.screen.getByRole("link", { name: /Release review/ });
    await expect.element(row.getByText("With agent")).toBeVisible();
    const last = mailbox.mail().detail.messages.at(-1);
    if (last?.by !== "user") throw new Error("Missing submitted reply");
    mailbox.update((mail) => ({
      ...mail,
      status: { state: "closed", outcome: "answered", closedAt: UNDO_TIME },
      messages: [mail.messages[0], { ...last, kind: { is: "answer", by: "t3" } }],
    }));
    mailbox.setVerdict("chat");
    await opened.composer().fill("What time?");
    const stays = opened.screen.getByRole("button", { name: "Stays open" });
    await expect.element(stays).toBeVisible();
    mailbox.setNextReplyBehavior("cut_before");
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    mailbox.reconnect();
    await expect.element(row.getByText("With agent")).toBeVisible();
    await expect.element(stays).toBeVisible();
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(3));
    expect(mailbox.replyCalls()[2]?.input.mails[0].kind).toEqual({ is: "chat", by: "t3" });
    mailbox.update((mail) => ({
      ...mail,
      waitingReply: {
        id: MailMessageId.make("aabbccdd-0000-4000-8000-000000000042"),
        deliverAt: "2032-04-11T11:00:00.000Z",
      },
    }));
    await expect.element(row.getByText("With agent")).toBeVisible();
    await expect.element(opened.screen.getByText(/Reply due/)).toBeVisible();
    await expect
      .element(opened.screen.getByRole("button", { name: "Bring back now" }))
      .toBeVisible();
  });

  it("keeps a chat sent to a moved thread on screen until leaving", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000027");
    using mailbox = mailboxController.start(mailId);
    mailbox.setVerdict("answer");
    await using opened = await openMailPage(mailId, true);
    await opened.composer().fill("Why?");
    await opened.screen.getByRole("button", { name: "Leaves when sent" }).click();
    await opened.sendButton().click();
    const row = opened.screen.getByRole("link", { name: /Release review/ });
    await expect.element(row.getByText("With agent")).toBeVisible();
    const last = mailbox.mail().detail.messages.at(-1);
    if (last?.by !== "user") throw new Error("Missing submitted reply");
    mailbox.update((mail) => ({
      ...mail,
      status: { state: "closed", outcome: "answered", closedAt: UNDO_TIME },
      messages: [
        mail.messages[0],
        {
          ...last,
          delivery: {
            reached: "moved_thread",
            at: UNDO_TIME,
            thread: { environmentId: EnvironmentId.make("away"), threadId: AGENT_THREAD_ID },
          },
        },
      ],
    }));
    await expect.element(opened.screen.getByText("Went to the thread's new place")).toBeVisible();
    await expect.element(row).toBeVisible();
    await act(async () => {
      await opened.router.navigate({ to: "/mailbox" });
    });
    await expect.element(row).not.toBeInTheDocument();
  });

  it("keeps a mail closed by its agent in view with a small line until leaving, and lets the user write in it", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000049");
    using mailbox = mailboxController.start(mailId);
    await using opened = await openMailPage(mailId, true);
    await opened.composer().fill("Go ahead, start the migration.");
    await opened.sendButton().click();
    const row = opened.screen.getByRole("link", { name: /Release review/ });
    await expect.element(row.getByText("With agent")).toBeVisible();
    mailbox.update((mail) => ({
      ...mail,
      messages: [
        mail.messages[0],
        ...mail.messages
          .slice(1)
          .map((message, index, rest) =>
            index === rest.length - 1 && message.by === "user"
              ? { ...message, delivery: { reached: "thread" as const, at: UNDO_TIME } }
              : message,
          ),
      ],
    }));
    await expect.element(opened.screen.getByText(/The agent is on it/)).toBeVisible();

    const getCountBefore = mailbox.getCalls().length;
    const releaseGet = mailbox.holdGet();
    mailbox.update((mail) => ({
      ...mail,
      status: {
        state: "closed",
        outcome: "answered",
        closedAt: UNDO_TIME,
        closedBy: "agent",
      },
    }));

    await vi.waitFor(() => expect(mailbox.getCalls().length).toBeGreaterThan(getCountBefore));
    await expect.element(row).toBeVisible();
    await expect.element(row.getByText("With agent")).toBeVisible();
    await expect
      .element(
        opened.screen
          .getByRole("list", { name: "Working mail" })
          .getByRole("link", { name: /Release review/ }),
      )
      .toBeVisible();
    expect(opened.screen.getByRole("list", { name: "Mail waiting for you" }).query()).toBeNull();
    releaseGet();

    await expect.element(opened.screen.getByText(/Closed by Release check/)).toBeVisible();
    await expect.element(opened.screen.getByText(/The agent is on it/)).not.toBeInTheDocument();
    await expect
      .element(opened.screen.getByText(/Answered in the web app/))
      .not.toBeInTheDocument();
    await expect.element(row.getByText("Closed by agent")).toBeVisible();
    await expect
      .element(
        opened.screen
          .getByRole("list", { name: "Working mail" })
          .getByRole("link", { name: /Release review/ }),
      )
      .toBeVisible();
    expect(opened.screen.getByRole("list", { name: "Mail waiting for you" }).query()).toBeNull();

    await opened.composer().fill("Wait, also check the logs.");
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    expect(mailbox.replyCalls()[1]?.input.mails[0].kind).toEqual({ is: "chat", by: "t3" });

    mailbox.update((mail) => ({
      ...mail,
      status: {
        state: "closed",
        outcome: "answered",
        closedAt: UNDO_TIME,
        closedBy: "agent",
      },
    }));
    await expect.element(row.getByText("Closed by agent")).toBeVisible();
    await act(async () => {
      await opened.router.navigate({ to: "/mailbox" });
    });
    await expect.element(row).not.toBeInTheDocument();
  });

  it("treats a button without any words as an answer immediately", async () => {
    const mailId = MailId.make("aabbccdd-0000-4000-8000-000000000015");
    using mailbox = mailboxController.start(mailId, {
      actions: [{ id: "ship", label: "Ship it" }],
    });
    await using opened = await openMailPage(mailId);
    await opened.screen.getByRole("button", { name: "Ship it" }).click();
    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();
    expect(mailbox.replyCalls()[0]?.input.mails[0].kind).toEqual({ by: "t3", is: "answer" });
    expect(mailbox.saveDraftCalls()).toHaveLength(0);
  });
});

describe("mailbox reply over a cut or unreachable connection", () => {
  it("shows a signing failure even when the reply has no recipients left", async () => {
    const retry = vi.fn();
    await using screen = await render(
      <MailSigningBanner
        environmentId={MAILBOX_ENV_ID}
        mails={[]}
        signing={{ error: "Key locked", retry, dismiss: vi.fn() }}
      />,
    );
    await expect.element(screen.getByText(/Key locked/)).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(retry).toHaveBeenCalledWith(false);
  });

  it("rejects an upload when the returned hash differs from the bytes chosen for signing", async () => {
    const mailId = MailId.make("11111111-1111-4111-8111-111111111115");
    using mailbox = mailboxController.start(mailId, { mismatchedHash: true });
    await using opened = await openMailPage(mailId);
    await expect.element(opened.composer()).toBeEnabled();
    await expect(
      uploadMailFile({
        environmentId: MAILBOX_ENV_ID,
        mailId,
        file: new File(["selected bytes"], "plan.txt", { type: "text/plain" }),
      }),
    ).rejects.toThrow("The file changed before it could be signed.");
    expect(mailbox.addFileCalls()).toHaveLength(1);
    expect(mailbox.signing.calls).toHaveLength(0);
    expect(mailbox.replyCalls()).toHaveLength(0);
  });

  it("warns a web sender before submitting an unsigned reply to a signed-only recipient", async () => {
    const id = MailId.make("11111111-1111-4111-8111-111111111117");
    using mailbox = mailboxController.start(id, { signedOnly: true });
    mailbox.signing.disable();
    await using opened = await openMailPage(id);
    await expect.element(opened.screen.getByText(/Open T3 Code on your Mac to sign/)).toBeVisible();
    await opened.composer().fill("From my browser");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    expect(mailbox.replyCalls()[0]!.input.mails[0].signature).toBeUndefined();
    expect(mailbox.signing.calls).toHaveLength(0);
  });

  it("offers only a signed retry when the recipient accepts signed messages only", async () => {
    const id = MailId.make("11111111-1111-4111-8111-111111111116");
    using mailbox = mailboxController.start(id, { signedOnly: true });
    mailbox.signing.failOn(1, "Key locked");
    await using opened = await openMailPage(id);
    await opened.composer().fill("Private draft");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(opened.screen.getByText(/Key locked/)).toBeVisible();
    await expect
      .element(opened.screen.getByRole("button", { name: "Send unsigned" }))
      .not.toBeInTheDocument();
    await expect.element(opened.composer()).toHaveValue("Private draft");
    await opened.screen.getByRole("button", { name: "Try again", exact: true }).click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    expect(mailbox.replyCalls()[0]!.input.mails[0].signature).toBeDefined();
  });

  it("drops a failed action and unsigned retry when the user edits the reply", async () => {
    const id = MailId.make("11111111-1111-4111-8111-111111111118");
    using mailbox = mailboxController.start(id, { actions: [{ id: "ship", label: "Ship it" }] });
    mailbox.signing.failOn(1, "Key locked");
    await using opened = await openMailPage(id);
    await opened.composer().fill("Ready");
    await opened.screen.getByRole("button", { name: "Ship it", exact: true }).click();
    await expect.element(opened.screen.getByText(/Key locked/)).toBeVisible();
    await opened.composer().fill("Please wait");
    await expect
      .element(opened.screen.getByRole("button", { name: "Send unsigned" }))
      .not.toBeInTheDocument();
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    const sent = mailbox.replyCalls()[0]!.input.mails[0];
    expect(sent.reply.action).toBeUndefined();
    expect(sent.reply.text).toBe("Please wait");
    expect(sent.signature).toBeDefined();
  });

  it.each(["Try again", "Send unsigned"])(
    "keeps words, clicked action and pin when signing fails, then %s once",
    async (choice) => {
      const id = MailId.make("11111111-1111-4111-8111-111111111113");
      using mailbox = mailboxController.start(id, { actions: [{ id: "ship", label: "Ship it" }] });
      mailbox.signing.failOn(1, "Key locked");
      await using opened = await openMailPage(id);
      await addCartPin(opened.screen, "Keep this");
      await opened.composer().fill("Ready");
      await opened.screen.getByRole("button", { name: "Ship it", exact: true }).click();
      await expect.element(opened.screen.getByText(/Key locked/)).toBeVisible();
      expect(mailbox.replyCalls()).toHaveLength(0);
      await expect.element(opened.composer()).toHaveValue("Ready");
      await opened.screen.getByRole("button", { name: choice, exact: true }).click();
      await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
      const reply = mailbox.replyCalls()[0]!.input.mails[0];
      expect(reply.reply.comments).toHaveLength(1);
      expect(reply.reply.files).toHaveLength(1);
      expect(reply.reply.action?.id).toBe("ship");
      expect(reply.reply.text).toBe("Ready");
      expect(reply.signature !== undefined).toBe(choice === "Try again");
    },
  );

  it("reuses the same messageId, words, and marked copies when the connection cuts before the reply arrives", async () => {
    const mailId = MailId.make("11111111-1111-4111-8111-111111111111");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 0 });
    await using opened = await openMailPage(mailId);

    await addCartPin(opened.screen, "Too narrow");
    await opened.composer().fill("Fix the padding");

    mailbox.setNextReplyBehavior("cut_before");
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    await expect.element(opened.sendButton()).toBeEnabled();
    await expect.element(opened.composer()).toHaveValue("Fix the padding");
    await expect.element(opened.screen.getByText("Too narrow")).toBeVisible();
    expect(mailbox.mail().detail.messages.filter((msg) => msg.by === "user")).toHaveLength(0);
    expect(mailbox.addFileCalls()).toHaveLength(1);
    expect(mailbox.uploadUrlCalls()).toBe(1);

    const firstPosted = mailbox.replyCalls()[0]!.input.mails[0];
    const firstCopy = firstPosted.reply.files[0]!;
    expect(firstPosted.signature?.statement).toMatchObject({
      kind: "mail-reply",
      to: { environmentId: MAILBOX_ENV_ID, threadId: AGENT_THREAD_ID },
      id: `mail-reply:${firstPosted.messageId}`,
      files: [{ name: firstCopy.name, sha256: firstCopy.sha256 }],
    });
    expect(mailbox.signing.calls[0]?.text).toContain("Too narrow");
    expect(firstCopy.name).toBe("cart-pins.png");
    expect(firstPosted.reply.comments[0]?.on).toMatchObject({
      what: "picture",
      file: "cart.png",
      marked: "cart-pins.png",
    });

    mailbox.reconnect();
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    await expect.element(opened.screen.getByRole("list", { name: "Conversation" })).toBeVisible();

    const secondPosted = mailbox.replyCalls()[1]!.input.mails[0];
    expect(secondPosted.messageId).toBe(firstPosted.messageId);
    expect(secondPosted.kind).toEqual(firstPosted.kind);
    expect(secondPosted.signature).toEqual(firstPosted.signature);
    expect(mailbox.signing.calls).toHaveLength(1);
    expect(secondPosted.reply.text).toBe("Fix the padding");
    expect(secondPosted.reply.files).toEqual(firstPosted.reply.files);
    expect(secondPosted.reply.comments).toEqual(firstPosted.reply.comments);
    expect(mailbox.addFileCalls()).toHaveLength(1);
    expect(mailbox.uploadUrlCalls()).toBe(1);

    const userMessages = mailbox.mail().detail.messages.filter((msg) => msg.by === "user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.id).toBe(firstPosted.messageId);
    expect(userMessages[0]!.reply.files[0]?.sha256).toBe(firstCopy.sha256);
  });

  it("finds the reply on reconnect, shows it as sent, and empties the draft without sending again when cut after arrival", async () => {
    const mailId = MailId.make("22222222-2222-4222-8222-222222222222");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 10_000 });
    await using opened = await openMailPage(mailId);

    await addCartPin(opened.screen, "Keep this layout");
    await opened.composer().fill("Ship it");

    mailbox.setNextReplyBehavior("cut_after");
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    await expect.element(opened.sendButton()).toBeEnabled();
    expect(mailbox.mail().detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);

    const savesBeforeReconnect = mailbox.saveDraftCalls().length;
    mailbox.reconnect();

    const conversation = opened.screen.getByRole("list", { name: "Conversation" });
    await expect.element(conversation).toBeVisible();
    await expect.element(conversation.getByText("Ship it")).toBeVisible();
    await expect.element(conversation.getByText("Keep this layout")).toBeVisible();
    expect(opened.screen.getByText("Keep this layout").elements()).toHaveLength(1);
    await expect.element(opened.composer()).toHaveValue("");
    await expect.element(opened.sendButton()).toBeDisabled();
    expect(opened.screen.getByText(/Answered in the web app/u).query()).toBeNull();

    {
      using _timers = fakeTimers();
      await vi.advanceTimersByTimeAsync(10_000);
    }

    expect(mailbox.replyCalls()).toHaveLength(1);
    expect(mailbox.addFileCalls()).toHaveLength(1);
    expect(mailbox.saveDraftCalls()).toHaveLength(savesBeforeReconnect);
    expect(mailbox.mail().detail.draft).toBeNull();
  });

  it("shows the newer draft of another device with what is being typed, and saves both", async () => {
    const mailId = MailId.make("99999999-9999-4999-8999-999999999999");
    using mailbox = mailboxController.start(mailId);
    await using opened = await openMailPage(mailId);

    mailbox.draftElsewhere("From the phone");
    await opened.composer().fill("From here");

    await expect.element(opened.composer()).toHaveValue("From the phone\n\nFrom here");
    await vi.waitFor(() =>
      expect(mailbox.mail().detail.draft?.reply.text).toBe("From the phone\n\nFrom here"),
    );
    expect(mailbox.saveDraftCalls().map(({ reply }) => reply.text)).toEqual([
      "From here",
      "From the phone\n\nFrom here",
    ]);
  });

  it("uses a new messageId, new marked copies, and drops the old action when undone and sent again", async () => {
    const mailId = MailId.make("33333333-3333-4333-8333-333333333333");
    using mailbox = mailboxController.start(mailId, {
      actions: [{ id: "ship", label: "Ship it" }],
      undoWindowMs: 10_000,
    });
    await using opened = await openMailPage(mailId);

    await addCartPin(opened.screen, "Check spacing");
    await opened.composer().fill("Looks good");
    await opened.screen.getByRole("button", { name: "Ship it", exact: true }).click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    await expect.element(opened.screen.getByRole("list", { name: "Conversation" })).toBeVisible();

    const firstPosted = mailbox.replyCalls()[0]!.input.mails[0];
    const firstCopy = firstPosted.reply.files[0]!;
    expect(firstPosted.reply.action).toEqual({ id: "ship", label: "Ship it" });
    expect(firstCopy.name).toBe("cart-pins.png");
    expect(mailbox.addFileCalls()).toHaveLength(1);

    mailbox.setVerdict("answer");
    await opened.screen.getByRole("button", { name: "Undo", exact: true }).click();

    await vi.waitFor(() => expect(mailbox.undoCalls()).toHaveLength(1));
    expect(mailbox.undoCalls()[0]).toEqual({
      mails: [{ mailId, messageId: firstPosted.messageId }],
    });
    await expect.element(opened.composer()).toHaveValue("Looks good");
    await expect.element(opened.screen.getByText("Check spacing")).toBeVisible();

    mailbox.setUndoWindowMs(0);
    await expect
      .element(opened.screen.getByRole("button", { name: "Leaves when sent" }))
      .toBeVisible();
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();

    const secondPosted = mailbox.replyCalls()[1]!.input.mails[0];
    const secondCopy = secondPosted.reply.files[0]!;
    expect(secondPosted.messageId).not.toBe(firstPosted.messageId);
    expect(secondPosted.reply.action).toBeUndefined();
    expect(secondPosted.reply.text).toBe("Looks good");
    expect(mailbox.addFileCalls()).toHaveLength(2);
    expect(mailbox.uploadUrlCalls()).toBe(2);
    expect(secondPosted.signature?.statement.id).toBe(`mail-reply:${secondPosted.messageId}`);
    expect(secondPosted.signature?.armored).not.toBe(firstPosted.signature?.armored);
    expect(mailbox.signing.calls).toHaveLength(2);
    expect(secondPosted.reply.comments[0]?.on).toMatchObject({
      what: "picture",
      file: "cart.png",
      marked: secondCopy.name,
    });

    const userMessages = mailbox.mail().detail.messages.filter((msg) => msg.by === "user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.id).toBe(secondPosted.messageId);
    expect(userMessages[0]!.reply.action).toBeUndefined();
  });

  it("uses a new messageId and new marked copies after Undo even when the first send lost its connection", async () => {
    const mailId = MailId.make("34444444-3444-4344-8344-344444444444");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 10_000 });
    await using opened = await openMailPage(mailId);

    await addCartPin(opened.screen, "Align icon");
    await opened.composer().fill("Ready after icon fix");

    mailbox.setNextReplyBehavior("cut_after");
    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));

    const firstPosted = mailbox.replyCalls()[0]!.input.mails[0];
    const firstCopy = firstPosted.reply.files[0]!;
    mailbox.reconnect();

    const conversation = opened.screen.getByRole("list", { name: "Conversation" });
    await expect.element(conversation.getByText("Ready after icon fix")).toBeVisible();
    mailbox.setVerdict("answer");
    await conversation.getByRole("button", { name: "Undo", exact: true }).click();

    await vi.waitFor(() => expect(mailbox.undoCalls()).toHaveLength(1));
    await expect.element(opened.composer()).toHaveValue("Ready after icon fix");
    await expect.element(opened.screen.getByText("Align icon")).toBeVisible();

    mailbox.setUndoWindowMs(0);
    await expect
      .element(opened.screen.getByRole("button", { name: "Leaves when sent" }))
      .toBeVisible();
    await opened.sendButton().click();

    await expect.element(opened.screen.getByText("Mailbox empty")).toBeVisible();
    const userMessages = mailbox.mail().detail.messages.filter((msg) => msg.by === "user");
    expect(userMessages).toHaveLength(1);
    const finalMessage = userMessages[0]!;
    expect(finalMessage.id).not.toBe(firstPosted.messageId);
    expect(finalMessage.reply.text).toBe("Ready after icon fix");
    expect(mailbox.addFileCalls()).toHaveLength(2);
    expect(finalMessage.reply.files[0]?.sha256).toBe(firstCopy.sha256);
    const secondPosted = mailbox.replyCalls().at(-1)!.input.mails[0];
    expect(secondPosted.signature?.statement.id).toBe(`mail-reply:${finalMessage.id}`);
    expect(secondPosted.signature?.armored).not.toBe(firstPosted.signature?.armored);
    expect(finalMessage.reply.action).toBeUndefined();
  });

  it("keeps an open reply offline and sends it once only when the user sends after reconnecting", async () => {
    const mailId = MailId.make("44444444-4444-4444-8444-444444444444");
    using mailbox = mailboxController.start(mailId, { undoWindowMs: 10_000 });
    await using opened = await openMailPage(mailId);
    const words = "Hold until Monday";
    const offline = opened.screen.getByText("The mailbox is offline");
    const sent = opened.screen.getByText(`Sent "${words}"`, { exact: true });
    const expectUnsent = async () => {
      await expect.element(opened.composer()).toHaveValue(words);
      expect(sent.query()).toBeNull();
      expect(opened.screen.getByRole("button", { name: "Undo", exact: true }).query()).toBeNull();
      expect(opened.screen.getByRole("list", { name: "Conversation" }).query()).toBeNull();
      expect(mailbox.replyCalls()).toHaveLength(0);
      expect(mailbox.mail().detail.messages.filter((msg) => msg.by === "user")).toHaveLength(0);
    };

    mailbox.setVerdict("answer");
    await opened.composer().fill(words);
    await expect
      .element(opened.screen.getByRole("button", { name: "Leaves when sent" }))
      .toBeVisible();
    await expect.element(opened.sendButton()).toBeEnabled();
    {
      using _timers = fakeTimers();
      mailbox.disconnect("offline");
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await expect.element(offline).toBeVisible();
      await expect.element(opened.screen.getByRole("button", { name: "Retry now" })).toBeEnabled();
      await expect.element(opened.sendButton()).toBeDisabled();
      await expectUnsent();
    }

    mailbox.reconnect();
    await expect.element(offline).not.toBeInTheDocument();
    await expect.element(opened.sendButton()).toBeEnabled();
    await expectUnsent();

    await opened.sendButton().click();
    await expect.element(sent).toBeVisible();
    expect(mailbox.replyCalls()).toHaveLength(1);
    expect(mailbox.replyCalls()[0]!.input.mails[0].reply.text).toBe(words);
    expect(mailbox.mail().detail.messages.filter((msg) => msg.by === "user")).toMatchObject([
      { reply: { text: words } },
    ]);
  });

  it("shows the mailbox as unreachable if the connection drops before the first read", async () => {
    const fresh = createMailboxController();
    const mailId = MailId.make("55555555-5555-4555-8555-555555555555");
    using mailbox = fresh.start(mailId, { disconnectBeforeSnapshot: true });
    const router = makeMailboxRouter(`/mailbox/${mailId}`);
    await router.load();
    await using screen = await render(
      <RegistryProvider initialValues={[[connectionAtomRuntime.layer, fresh.layer]]}>
        <RouterProvider router={router} />
      </RegistryProvider>,
      { router: false },
    );

    await expect.element(screen.getByText("Mailbox machine unreachable")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    expect(screen.getByRole("textbox").query()).toBeNull();
    expect(mailbox.getCalls()).toHaveLength(0);

    mailbox.reconnect();
    await expect
      .element(screen.getByRole("textbox", { name: "Reply to Release check" }))
      .toBeEnabled();
  });

  it("keeps an unsaved row comment on Send, restores it on Undo, and keeps its row label after Send", async () => {
    const mailId = MailId.make("66666666-6666-4666-8666-666666666666");
    const body = [
      "## 2. Benchmark Comparison",
      "",
      "| Strategy | P99 enqueue | Rebalance |",
      "| --- | ---: | --- |",
      "| **Range by region** | 14 ms | Manual split |",
    ].join("\n");
    using mailbox = mailboxController.start(mailId, { body, undoWindowMs: 10_000 });
    await using opened = await openMailPage(mailId);

    const row = opened.screen.getByRole("row", { name: /Range by region/ });
    await expect.element(row).toBeVisible();
    const rowRect = row.element().getBoundingClientRect();
    await act(() => {
      row.element().dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: rowRect.left + 20,
          clientY: rowRect.top + 8,
        }),
      );
    });
    await page.getByRole("button", { name: "Comment on table row" }).click();
    const commentBox = page.getByPlaceholder("Add a comment…");
    await expect.element(commentBox).toBeVisible();
    await commentBox.fill("Keep region routing out of Q1.");

    await expect.element(opened.sendButton()).toBeEnabled();
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    const firstPosted = mailbox.replyCalls()[0]!.input.mails[0];
    expect(firstPosted.reply.comments).toHaveLength(1);
    expect(firstPosted.reply.comments[0]).toMatchObject({
      seq: 1,
      text: "Keep region routing out of Q1.",
      on: {
        what: "text",
        file: null,
        heading: "2. Benchmark Comparison",
        quote:
          "| Strategy | P99 enqueue | Rebalance |\n| --- | ---: | --- |\n| **Range by region** | 14 ms | Manual split |",
      },
    });

    await opened.screen.getByRole("button", { name: "Undo", exact: true }).click();
    await vi.waitFor(() => expect(mailbox.undoCalls()).toHaveLength(1));
    await expect
      .element(opened.screen.getByText("Keep region routing out of Q1.").first())
      .toBeVisible();
    await expect
      .element(
        opened.screen.getByRole("button", {
          name: "Row: Range by region Keep region routing out of Q1.",
        }),
      )
      .toBeVisible();
    await vi.waitFor(() => {
      const restoredRow = opened.screen.getByRole("row", { name: /Range by region/ }).element();
      expect(restoredRow.hasAttribute("data-mail-commented-row")).toBe(true);
    });

    await opened.screen
      .getByRole("button", { name: "Row: Range by region Keep region routing out of Q1." })
      .click();
    await expect.element(commentBox).toHaveValue("Keep region routing out of Q1.");
    await commentBox.fill("Drop region routing from Q1.");
    mailbox.setNextReplyBehavior("cut_after");
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    expect(mailbox.replyCalls()[1]!.input.mails[0].reply.comments[0]?.text).toBe(
      "Drop region routing from Q1.",
    );

    mailbox.reconnect();
    const conversation = opened.screen.getByRole("list", { name: "Conversation" });
    await expect.element(conversation).toBeVisible();
    await expect.element(conversation.getByText("Row: Range by region")).toBeVisible();
    await expect.element(conversation.getByText("Drop region routing from Q1.")).toBeVisible();
    expect(conversation.getByText(/\| Strategy \|/).query()).toBeNull();
  });
});

describe("live mailbox conversation display and scroll-to-latest", () => {
  it("shows arriving agent messages immediately without a reveal gate, keeps draft while pruning removed questions, and recovers from MailMovedOnError", async () => {
    const mailId = MailId.make("77777777-7777-4777-8777-777777777771");
    const keepQuestion: OpenMailQuestion = {
      id: "keep",
      header: "Canary",
      question: "Keep canary enabled?",
      options: [{ label: "Yes" }, { label: "No" }],
    };
    const dropQuestion: OpenMailQuestion = {
      id: "drop",
      header: "Backfill",
      question: "Run legacy backfill?",
      options: [{ label: "Yes" }, { label: "No" }],
    };
    const nextQuestion: OpenMailQuestion = {
      id: "next",
      header: "Window",
      question: "Ship tonight?",
      options: [{ label: "Tonight" }, { label: "Tomorrow" }],
    };
    using mailbox = mailboxController.start(mailId, {
      questions: [keepQuestion, dropQuestion],
    });
    mailbox.setVerdict("chat");
    await using opened = await openMailPage(mailId);

    await addCartPin(opened.screen, "Keep cart pin");
    const picker = opened
      .composer()
      .element()
      .closest("form")!
      .querySelector<HTMLInputElement>('input[type="file"]')!;
    await userEvent.upload(picker, new File(["plan"], "notes.txt", { type: "text/plain" }));
    await expect.element(opened.screen.getByText("notes.txt")).toBeVisible();

    await opened.screen
      .getByRole("group", { name: "Keep canary enabled?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await opened.screen
      .getByRole("group", { name: "Run legacy backfill?" })
      .getByRole("button", { name: "No", exact: true })
      .click();
    await opened.composer().fill("Keep my draft words");

    mailbox.update((mail) => ({
      ...mail,
      questionCount: 2,
      questions: [keepQuestion, nextQuestion],
      messages: [
        ...mail.messages,
        {
          id: MailMessageId.make("77777777-7777-4777-8777-000000000002"),
          seq: 2,
          at: UNDO_TIME,
          by: "agent",
          body: "Backfill is no longer needed; confirm window instead.",
          files: [],
          questions: [keepQuestion, nextQuestion],
        },
      ],
    }));

    const conversation = opened.screen.getByRole("list", { name: "Conversation" });
    await expect
      .element(conversation.getByText("Backfill is no longer needed; confirm window instead."))
      .toBeVisible();
    expect(
      opened.screen.getByRole("button", { name: "Release check wrote", exact: true }).query(),
    ).toBeNull();
    await expect.element(opened.composer()).toHaveValue("Keep my draft words");
    await expect.element(opened.screen.getByText("Keep cart pin")).toBeVisible();
    await expect.element(opened.screen.getByText("notes.txt")).toBeVisible();
    await expect
      .element(
        conversation
          .getByRole("group", { name: "Keep canary enabled?" })
          .getByRole("button", { name: "Yes", exact: true }),
      )
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(conversation.getByRole("group", { name: "Ship tonight?" })).toBeVisible();

    mailbox.setNextReplyBehavior({ kind: "moved_on", body: "One last check before sending." });
    await opened.sendButton().click();

    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(1));
    await expect.element(page.getByText("Release check wrote first")).toBeVisible();
    await expect.element(conversation.getByText("One last check before sending.")).toBeVisible();
    await expect.element(opened.composer()).toHaveValue("Keep my draft words");
    await expect.element(opened.screen.getByText("Keep cart pin")).toBeVisible();
    await expect.element(opened.screen.getByText("notes.txt")).toBeVisible();

    await opened.sendButton().click();
    await vi.waitFor(() => expect(mailbox.replyCalls()).toHaveLength(2));
    const retried = mailbox.replyCalls()[1]!.input.mails[0];
    expect(retried.lastSeen).toBe(3);
    expect(retried.reply.text).toBe("Keep my draft words");
    expect(retried.reply.answers).toEqual({ keep: { picked: ["Yes"] } });
    expect(retried.reply.comments).toHaveLength(1);
    expect(retried.reply.files.some((file) => file.name === "notes.txt")).toBe(true);
  });

  it("scrolls to latest on open and arrival when near bottom, respects scrolled-up position, and keeps opening-only mails at top", async () => {
    const { innerWidth, innerHeight } = window;
    await using _restoreViewport = {
      [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
    };

    const longParagraphs = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix} line ${index + 1}.`).join("\n\n");

    const makeConversationHistory = (count: number): ReadonlyArray<MailMessageView> =>
      Array.from({ length: count }, (_, index) => {
        const seq = index + 2;
        if (seq % 2 === 0) {
          return {
            id: MailMessageId.make(`77777777-7777-4777-8777-${String(seq).padStart(12, "0")}`),
            seq,
            at: BASE_TIME,
            by: "user" as const,
            lastSeen: seq - 1,
            surface: "web" as const,
            reply: {
              text: `User turn ${seq}: checking rollout notes and staging logs.`,
              answers: {},
              comments: [],
              files: [],
            },
            delivery: { reached: "thread" as const, at: BASE_TIME },
          };
        }
        return {
          id: MailMessageId.make(`77777777-7777-4777-8777-${String(seq).padStart(12, "0")}`),
          seq,
          at: BASE_TIME,
          by: "agent" as const,
          body: `Agent reply ${seq}: verified metrics and updated the rollout checklist.`,
          files: [],
        };
      });

    await page.viewport(1280, 600);
    {
      const openingOnlyId = MailId.make("77777777-7777-4777-8777-777777777772");
      using _mailbox = mailboxController.start(openingOnlyId, {
        body: longParagraphs("Opening section", 24),
      });
      await using opened = await openMailPage(openingOnlyId);
      const articleScroller = opened.screen.container
        .querySelector("article")!
        .closest(".overflow-y-auto") as HTMLElement | null;
      expect(articleScroller?.scrollTop ?? 0).toBe(0);
    }

    {
      const conversationId = MailId.make("77777777-7777-4777-8777-777777777773");
      using mailbox = mailboxController.start(conversationId, {
        extraMessages: makeConversationHistory(14),
      });
      await using opened = await openMailPage(conversationId);
      const scroller = opened.screen.container.querySelector<HTMLElement>(
        "[data-mail-conversation-scroller]",
      )!;
      await vi.waitFor(() => {
        expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });

      mailbox.update((mail) => ({
        ...mail,
        messages: [
          ...mail.messages,
          {
            id: MailMessageId.make("77777777-7777-4777-8777-000000000101"),
            seq: 16,
            at: UNDO_TIME,
            by: "agent",
            body: "Arrived while pinned to bottom.",
            files: [],
          },
        ],
      }));
      await expect
        .element(opened.screen.getByText("Arrived while pinned to bottom."))
        .toBeVisible();
      await vi.waitFor(() => {
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });

      await act(() => {
        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll"));
      });
      expect(scroller.scrollTop).toBe(0);

      mailbox.update((mail) => ({
        ...mail,
        messages: [
          ...mail.messages,
          {
            id: MailMessageId.make("77777777-7777-4777-8777-000000000102"),
            seq: 17,
            at: UNDO_TIME,
            by: "agent",
            body: "Arrived while reading earlier history.",
            files: [],
          },
        ],
      }));
      await expect
        .element(opened.screen.getByText("Arrived while reading earlier history."))
        .toBeInTheDocument();
      expect(scroller.scrollTop).toBe(0);

      await act(() => {
        scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 20;
        scroller.dispatchEvent(new Event("scroll"));
      });
      mailbox.update((mail) => ({
        ...mail,
        messages: [
          ...mail.messages,
          {
            id: MailMessageId.make("77777777-7777-4777-8777-000000000103"),
            seq: 18,
            at: UNDO_TIME,
            by: "agent",
            body: "Resumed following bottom.",
            files: [],
          },
        ],
      }));
      await expect.element(opened.screen.getByText("Resumed following bottom.")).toBeVisible();
      await vi.waitFor(() => {
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });
    }

    await page.viewport(640, 600);
    {
      const narrowOpeningId = MailId.make("77777777-7777-4777-8777-777777777774");
      using _mailbox = mailboxController.start(narrowOpeningId, {
        body: longParagraphs("Narrow opening", 24),
      });
      await using opened = await openMailPage(narrowOpeningId);
      const pageScroller = opened.screen.container
        .querySelector("[data-mail-conversation-scroller]")!
        .closest(".overflow-y-auto") as HTMLElement;
      expect(pageScroller.scrollHeight).toBeGreaterThan(pageScroller.clientHeight);
      expect(pageScroller.scrollTop).toBe(0);
    }

    {
      const narrowConversationId = MailId.make("77777777-7777-4777-8777-777777777775");
      using mailbox = mailboxController.start(narrowConversationId, {
        body: longParagraphs("Narrow opening", 12),
        extraMessages: makeConversationHistory(8),
      });
      await using opened = await openMailPage(narrowConversationId);
      const pageScroller = opened.screen.container
        .querySelector("[data-mail-conversation-scroller]")!
        .closest(".overflow-y-auto") as HTMLElement;
      await vi.waitFor(() => {
        expect(pageScroller.scrollHeight).toBeGreaterThan(pageScroller.clientHeight);
        expect(
          pageScroller.scrollHeight - pageScroller.clientHeight - pageScroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });

      await page.viewport(640, 480);
      await vi.waitFor(() => {
        expect(pageScroller.clientHeight).toBeLessThan(480);
      });
      const heightBefore = pageScroller.clientHeight;
      const scrolled = new Promise<void>((resolve) =>
        pageScroller.addEventListener("scroll", () => resolve(), { once: true }),
      );
      pageScroller.scrollTop = pageScroller.scrollHeight - pageScroller.clientHeight - 150;
      await scrolled;
      expect(
        pageScroller.scrollHeight - pageScroller.clientHeight - pageScroller.scrollTop,
      ).toBeGreaterThan(100);

      await page.viewport(640, 600);
      await vi.waitFor(() => {
        expect(pageScroller.clientHeight).toBeGreaterThanOrEqual(heightBefore + 100);
        const remaining =
          pageScroller.scrollHeight - pageScroller.clientHeight - pageScroller.scrollTop;
        expect(remaining).toBeGreaterThan(0);
        expect(remaining).toBeLessThanOrEqual(80);
      });

      mailbox.update((mail) => ({
        ...mail,
        messages: [
          ...mail.messages,
          {
            id: MailMessageId.make("77777777-7777-4777-8777-000000000104"),
            seq: 10,
            at: UNDO_TIME,
            by: "agent",
            body: "Arrived after narrow viewport height grew.",
            files: [],
          },
        ],
      }));
      await expect
        .element(opened.screen.getByText("Arrived after narrow viewport height grew."))
        .toBeVisible();
      await vi.waitFor(() => {
        expect(
          pageScroller.scrollHeight - pageScroller.clientHeight - pageScroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });
    }
  });
});
