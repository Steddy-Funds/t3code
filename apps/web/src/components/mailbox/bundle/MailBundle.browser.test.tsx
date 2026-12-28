import { mailSigningFixture } from "../mailSigning.testkit";
import { sha256Hex } from "@t3tools/shared/signedText";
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
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
import {
  type AssetCreateUrlInput,
  AuthStandardClientScopes,
  type ComposerAction,
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  MAIL_REPLY_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailAddFileInput,
  type MailBundle,
  type MailCombinedAnswer,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailFile,
  MailFileHash,
  type MailFileView,
  type MailHeldResult,
  MailId,
  type MailInput,
  MailMessageId,
  MailMessageIdReusedError,
  type MailMessageView,
  MailMovedOnError,
  MailNotFoundError,
  type MailReply,
  type MailReplyDraft,
  type MailReplyInput,
  MailReplyRefusedError,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailSummary,
  type MailUndoInput,
  MailUndoTooLateError,
  type MailboxSnapshot,
  MailboxStorageError,
  MailboxUnreachableError,
  type OpenMailQuestion,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type AttachmentCreateUploadUrlInput,
} from "@t3tools/contracts";
import { COMPOSER_PANEL_META_CSP, injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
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
import { typingPlace } from "~/lib/typingPlace";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { chooseAudioDestination } from "~/speech/voiceConsent";

import { openPanel } from "../../../../test/composerPanel";
import { fakeTimers, render, stubGlobal } from "../../../../test/render";
import { GlobalVoiceInputIndicator } from "../../chat/GlobalVoiceInputIndicator";
import { SharedTooltipProvider } from "../../ui/shared-tooltip";
import { SidebarProvider } from "../../ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../ui/toast";
import { showMailQueue } from "../MailAnswered";
import { MailboxPage } from "../MailboxPage";
import { MailQueue } from "../MailQueue";
import { changeMailDraft, clearSentMailDraft, readLoadedMail } from "../mailDraft";
import { clearHeldMails, getHeldMailIds } from "../mailSend";
import { mailKey } from "../mailStorage";
import { clearAllBundleRowActions } from "./bundleRowActions";

function stubMicrophone() {
  let receive: ((event: { data: Float32Array<ArrayBuffer> | "stopped" }) => void) | undefined;
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "start") receive?.({ data: new Float32Array([0.1, 0.2]) });
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  const media = {
    getTracks: () => [{ stop() {}, addEventListener() {} }],
  } as unknown as MediaStream;
  resources.use(vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(media));
  return {
    feed: (data: Float32Array<ArrayBuffer>) => receive?.({ data }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

const ENV_ID = EnvironmentId.make("bundle-browser-test-env");
const BASE_TIME = "2026-12-26T10:00:00.000Z";
const UNDO_TIME = "2026-12-26T10:00:10.000Z";
const DRAFT_SAVE_WAIT = { timeout: 5_000 } as const;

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
    mailboxSignedReplies: true,
    signedMessages: true,
    mailboxDelay: true,
    voiceTranscription: true,
    cloudVoiceTranscription: false,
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
  | "cut_after_rpc"
  | "unreachable"
  | "storage_error";

interface StoredMail {
  detail: MailDetail;
  revision: number;
  readonly resultsByMessageId: Map<
    MailMessageId,
    { readonly reply: MailReply; readonly result: MailHeldResult }
  >;
}

const makeStoredMail = ({
  id,
  title,
  originalTitle,
  agent,
  body,
  queuedAt,
  bundle,
  questions = [],
  combined = [],
  actions = [],
  draft = null,
  written = null,
  cards,
  files = [],
  panel = null,
  extraMessages = [],
}: {
  readonly id: MailId;
  readonly title: string;
  readonly originalTitle?: string;
  readonly agent: string;
  readonly body: string;
  readonly queuedAt: string;
  readonly bundle?: MailBundle;
  readonly questions?: ReadonlyArray<OpenMailQuestion>;
  readonly combined?: ReadonlyArray<MailCombinedAnswer>;
  readonly actions?: ReadonlyArray<ComposerAction>;
  readonly draft?: MailReplyDraft | null;
  readonly written?: MailDetail["written"];
  readonly cards?: AgentMailMessage["cards"];
  readonly files?: ReadonlyArray<MailFileView>;
  readonly panel?: MailDetail["panel"];
  readonly extraMessages?: ReadonlyArray<MailMessageView>;
}): StoredMail => {
  const origin = {
    arrivedOver: { via: "this_machine" as const, machine: "Mailbox host" },
    claimed: {
      environmentId: ENV_ID,
      machine: "Mailbox host",
      origin: "internal" as const,
      client: agent,
      thread: { threadId: ThreadId.make(`thread-${id}`), title: agent },
    },
  };
  const first: MailMessageView = {
    id: MailMessageId.make(id),
    seq: 1,
    at: queuedAt,
    by: "agent",
    body,
    ...(questions.length > 0 ? { questions: [...questions] } : {}),
    ...(combined.length > 0 ? { combined: [...combined] } : {}),
    ...(actions.length > 0 ? { actions: [...actions] } : {}),
    ...(cards === undefined ? {} : { cards }),
    ...(panel === null
      ? {}
      : { panel: { title: panel.title, height: panel.height, page: panel.page } }),
    files: [...files],
  };
  const detail: MailDetail = {
    id,
    revision: 1,
    kind: "decision",
    title,
    originalTitle: originalTitle ?? title,
    origin,
    sentAt: queuedAt,
    queuedAt,
    ...(bundle === undefined ? {} : { bundle }),
    status: { state: "open" },
    opened: false,
    questionCount: questions.length,
    fileCount: files.length,
    written,
    questions: [...questions],
    combined: [...combined],
    actions: [...actions],
    panel,
    predictions: {},
    draft,
    messages: [first, ...extraMessages],
    about: [],
    closing: null,
  };
  return { detail, revision: 1, resultsByMessageId: new Map() };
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
  const assetUrls = new Map<string, string>();
  let closedRevision = 0;
  let undoWindowMs = 0;
  let uploadCounter = 0;
  let saveCounter = 0;
  let generation = 1;
  let online = true;
  let nextReplyBehavior: ReplyBehavior = "ok";
  let replyCalls: Array<MailReplyInput> = [];
  let doneCalls: Array<MailDoneInput> = [];
  let delayCalls: Array<MailDelayInput> = [];
  let undoCalls: Array<MailUndoInput> = [];
  let addFileCalls: Array<{ readonly input: MailAddFileInput; readonly returned: MailFile }> = [];
  let saveDraftCalls: Array<MailSaveDraftInput> = [];
  let movedOnOnce: { readonly mailId: MailId; readonly newBody: string } | null = null;
  let refusedOnce: { readonly mailId: MailId; readonly problem: string } | null = null;
  let nextReplyGate: Promise<void> | null = null;
  let nextSaveDraftControl: {
    readonly gate: Promise<void>;
    readonly dropAck?: boolean;
    readonly publishOnSave?: boolean;
  } | null = null;
  let nextUndoGate: Promise<void> | null = null;
  let undoTooLateOnce: MailId | null = null;
  const failGetIds = new Set<MailId>();

  type ConnectionTransition =
    | { readonly kind: "disconnect"; readonly phase: "backoff" | "offline" }
    | { readonly kind: "reconnect" };
  let transitionQueue: Queue.Queue<ConnectionTransition> | null = null;

  const disconnect = (phase: "backoff" | "offline") => {
    online = false;
    if (transitionQueue !== null) {
      Queue.offerUnsafe(transitionQueue, { kind: "disconnect", phase });
    }
  };

  const reconnect = () => {
    online = true;
    if (transitionQueue !== null) {
      Queue.offerUnsafe(transitionQueue, { kind: "reconnect" });
    }
  };

  const commitBatchReply = (input: MailReplyInput): MailHeldResult => {
    const heldUntil = undoWindowMs > 0 ? UNDO_TIME : BASE_TIME;
    const held: MailHeldResult = { now: BASE_TIME, undoUntil: heldUntil };
    for (const entry of input.mails) {
      const stored = mails.get(entry.mailId)!;
      const policyOnly = isPolicyOnlyReply(stored.detail.messages, entry.reply);
      const nextSeq = stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
      const nextStatus = policyOnly
        ? stored.detail.status
        : undoWindowMs > 0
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
      stored.resultsByMessageId.set(entry.messageId, { reply: entry.reply, result: held });
    }
    return held;
  };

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
        Effect.gen(function* () {
          if (failGetIds.has(mailId)) {
            yield* Effect.promise(() => Promise.resolve());
            return yield* new MailboxUnreachableError({ environmentId: ENV_ID });
          }
          const stored = mails.get(mailId);
          if (stored === undefined) return yield* new MailNotFoundError({ mailId });
          return stored.detail;
        }),
      [WS_METHODS.mailboxReply]: (input: MailReplyInput) =>
        Effect.gen(function* () {
          replyCalls.push(input);
          if (nextReplyGate !== null) {
            const gate = nextReplyGate;
            nextReplyGate = null;
            yield* Effect.promise(() => gate);
          }
          const behavior = nextReplyBehavior;
          if (behavior === "cut_before") {
            nextReplyBehavior = "ok";
            disconnect("backoff");
            return yield* lostTransportError();
          }
          if (behavior === "unreachable") {
            nextReplyBehavior = "ok";
            return yield* new MailboxUnreachableError({ environmentId: ENV_ID });
          }
          if (behavior === "storage_error") {
            nextReplyBehavior = "ok";
            return yield* new MailboxStorageError({ operation: "reply" });
          }
          if (refusedOnce !== null) {
            const { mailId, problem } = refusedOnce;
            refusedOnce = null;
            return yield* new MailReplyRefusedError({ mailId, problem });
          }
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

          let existingResult: MailHeldResult | null = null;
          let allExisting = true;
          for (const entry of input.mails) {
            const stored = mails.get(entry.mailId);
            if (stored === undefined) return yield* new MailNotFoundError({ mailId: entry.mailId });
            const existing = stored.resultsByMessageId.get(entry.messageId);
            if (existing !== undefined) {
              if (!Equal.equals(existing.reply, entry.reply)) {
                return yield* new MailMessageIdReusedError({
                  mailId: entry.mailId,
                  messageId: entry.messageId,
                });
              }
              existingResult = existing.result;
            } else {
              allExisting = false;
            }
          }
          if (allExisting && existingResult !== null) {
            return existingResult;
          }

          for (const entry of input.mails) {
            const stored = mails.get(entry.mailId)!;
            const newestAgent = stored.detail.messages
              .filter((m) => m.by === "agent")
              .reduce((max, { seq }) => Math.max(max, seq), 0);
            if (entry.lastSeen < newestAgent) {
              return yield* new MailMovedOnError({ mailId: entry.mailId, newest: newestAgent });
            }
          }

          const held = commitBatchReply(input);
          if (behavior === "cut_after") {
            nextReplyBehavior = "ok";
            disconnect("backoff");
            return yield* lostTransportError();
          }
          if (behavior === "cut_after_rpc") {
            nextReplyBehavior = "ok";
            return yield* lostTransportError();
          }
          publish();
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
        Effect.gen(function* () {
          undoCalls.push(input);
          if (nextUndoGate !== null) {
            const gate = nextUndoGate;
            nextUndoGate = null;
            yield* Effect.promise(() => gate);
          }
          if (undoTooLateOnce !== null) {
            const mailId = undoTooLateOnce;
            undoTooLateOnce = null;
            return yield* new MailUndoTooLateError({ mailId });
          }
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
                savedAt: `2026-12-26T10:10:${String(saveCounter).padStart(2, "0")}.000Z`,
              },
            };
          }
          publish();
        }),
      [WS_METHODS.mailboxSaveDraft]: (input: MailSaveDraftInput) =>
        Effect.gen(function* () {
          const stored = mails.get(input.mailId);
          if (stored === undefined) {
            return yield* new MailNotFoundError({ mailId: input.mailId });
          }
          saveDraftCalls.push(input);
          const control = nextSaveDraftControl;
          if (control !== null) {
            nextSaveDraftControl = null;
            yield* Effect.promise(() => control.gate);
          }
          const lastUserSeq = stored.detail.messages
            .filter((msg) => msg.by === "user")
            .reduce((max, { seq }) => Math.max(max, seq), 0);
          const { draft: current } = stored.detail;
          const answered = (outcome: MailSaveDraftResult["outcome"]) =>
            ({
              outcome,
              draft: stored.detail.draft,
            }) satisfies MailSaveDraftResult;
          if (input.newest < lastUserSeq) return answered("already_sent");
          if (
            input.basedOn !== undefined &&
            current !== null &&
            current.savedAt !== input.basedOn
          ) {
            return answered("newer_draft");
          }
          saveCounter += 1;
          const empty =
            input.reply.text.trim() === "" &&
            Object.keys(input.reply.answers).length === 0 &&
            input.reply.comments.length === 0 &&
            input.reply.files.length === 0;
          stored.detail = {
            ...stored.detail,
            draft: empty
              ? null
              : {
                  reply: stripAction(input.reply),
                  savedAt: `2026-12-26T10:10:${String(saveCounter).padStart(2, "0")}.000Z`,
                },
          };
          if (control?.publishOnSave) {
            stored.revision += 1;
            stored.detail = { ...stored.detail, revision: stored.revision };
            publish();
          }
          if (control?.dropAck) {
            return yield* lostTransportError();
          }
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
          const returned: MailFile = {
            sha256: MailFileHash.make(sha256Hex("ok")),
            name: input.name,
            mimeType: pending?.mimeType ?? "text/plain",
            bytes: pending?.bytes ?? 12,
          };
          addFileCalls.push({ input, returned });
          return returned;
        }),
      [WS_METHODS.assetsCreateUrl]: ({ resource }: AssetCreateUrlInput) =>
        Effect.sync(() => ({
          relativeUrl:
            resource._tag === "mail-file"
              ? (assetUrls.get(resource.sha256) ?? `/api/assets/test/${resource.sha256}`)
              : "/api/assets/test/other",
          expiresAt: 4_000_000_000_000,
        })),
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
              SubscriptionRef.set(preparedRef, Option.none()),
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
            SubscriptionRef.set(preparedRef, Option.some({ ...PREPARED })),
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

  let voiceTranscript: Promise<string> | null = null;
  let voiceStreaming: {
    readonly supportsStreaming: boolean;
    readonly supportsBufferedStreaming: boolean;
    readonly ticket?: () => Promise<Response>;
    readonly status?: () => Promise<Response>;
  } | null = null;
  let voiceTranscribeAudio: Array<Array<number>> = [];

  const installHttp = (): Disposable => {
    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.href,
      );
      if (url.protocol !== window.location.protocol || url.origin !== window.location.origin) {
        return realFetch(input, init);
      }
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
      if (url.pathname === "/api/voice/status") {
        if (voiceStreaming?.status) return await voiceStreaming.status();
        return Response.json({
          supported: true,
          state: "ready",
          modelId: "test-model",
          model: "Test",
          size: 1,
          supportsStreaming: voiceStreaming?.supportsStreaming ?? false,
          supportsBufferedStreaming: voiceStreaming?.supportsBufferedStreaming ?? false,
          supportsTranslation: false,
          languages: ["en"],
          supportsLanguageDetection: false,
          acceleration: "auto",
          benchmarkTier: "accelerated",
          modelUnloadTimeout: "min_15",
          gpuDevices: [],
        });
      }
      if (url.pathname.startsWith("/api/auth/websocket-ticket/")) {
        if (voiceStreaming?.ticket) return await voiceStreaming.ticket();
        return Response.json({
          ticket: "stream-ticket",
          expiresAt: "2030-01-01T00:00:00.000Z",
        });
      }
      if (url.pathname === "/api/voice/models/prepare") {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/api/voice/transcribe") {
        const request = new Request(input, init);
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.byteLength > 0) {
          const decoded = decodeSpeechPcmRequest(bytes);
          voiceTranscribeAudio.push([...new Float32Array(decoded.pcm.slice().buffer)]);
        }
        const text = await (voiceTranscript ?? Promise.resolve("dictated reply"));
        return Response.json({ text });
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
      clearAllBundleRowActions();
      showMailQueue();
      chooseAudioDestination(null);
      voiceTranscript = null;
      window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
      window.localStorage.removeItem("t3code:mail-unclear-sends:v2");
      window.localStorage.removeItem("t3code:mail-drafts:v1");
      mails.clear();
      pendingUploads.clear();
      signing.reset();
      assetUrls.clear();
      failGetIds.clear();
      undoWindowMs = options?.undoWindowMs ?? 0;
      closedRevision = 0;
      uploadCounter = 0;
      saveCounter = 0;
      nextReplyBehavior = "ok";
      replyCalls = [];
      doneCalls = [];
      delayCalls = [];
      undoCalls = [];
      addFileCalls = [];
      saveDraftCalls = [];
      movedOnOnce = null;
      refusedOnce = null;
      nextReplyGate = null;
      nextSaveDraftControl = null;
      nextUndoGate = null;
      undoTooLateOnce = null;
      voiceStreaming = null;
      voiceTranscribeAudio = [];
      for (const stored of initial) mails.set(stored.detail.id, stored);
      if (!online) reconnect();
      publish();
      const http = installHttp();
      return {
        mail: (mailId: MailId) => mails.get(mailId)!,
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
        failGet: (mailId: MailId) => {
          failGetIds.add(mailId);
        },
        allowGet: (mailId: MailId) => {
          failGetIds.delete(mailId);
        },
        draftElsewhere: (
          mailId: MailId,
          reply: MailReply,
          opts?: { readonly bumpRevision?: boolean },
        ) => {
          const stored = mails.get(mailId);
          if (stored === undefined) return;
          saveCounter += 1;
          if (opts?.bumpRevision) stored.revision += 1;
          stored.detail = {
            ...stored.detail,
            revision: stored.revision,
            draft: {
              reply: stripAction(reply),
              savedAt: `2026-12-26T10:10:${String(saveCounter).padStart(2, "0")}.000Z`,
            },
          };
          if (opts?.bumpRevision) publish();
        },
        setNextReplyBehavior: (behavior: ReplyBehavior) => {
          nextReplyBehavior = behavior;
        },
        disconnect,
        reconnect,
        setVoiceTranscript: (transcript: Promise<string> | null) => {
          voiceTranscript = transcript;
        },
        setVoiceStreaming: (
          config: {
            readonly supportsStreaming: boolean;
            readonly supportsBufferedStreaming: boolean;
            readonly ticket?: () => Promise<Response>;
            readonly status?: () => Promise<Response>;
          } | null,
        ) => {
          voiceStreaming = config;
        },
        voiceTranscribeAudio: () => voiceTranscribeAudio,
        setAssetUrl: (sha256: MailFileHash, relativeUrl: string) => {
          assetUrls.set(sha256, relativeUrl);
        },
        failNextReplyMovedOn: (mailId: MailId, newBody: string) => {
          movedOnOnce = { mailId, newBody };
        },
        failNextReplyRefused: (mailId: MailId, problem: string) => {
          refusedOnce = { mailId, problem };
        },
        holdNextReply: () => {
          let release!: () => void;
          nextReplyGate = new Promise<void>((resolve) => {
            release = resolve;
          });
          return release;
        },
        holdNextSaveDraft: (options?: {
          readonly dropAck?: boolean;
          readonly publishOnSave?: boolean;
        }) => {
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          nextSaveDraftControl = { gate, ...options };
          return release;
        },
        publishMail: (mailId: MailId) => {
          const stored = mails.get(mailId);
          if (stored === undefined) return;
          stored.revision += 1;
          stored.detail = { ...stored.detail, revision: stored.revision };
          publish();
        },
        holdNextUndo: () => {
          let release!: () => void;
          nextUndoGate = new Promise<void>((resolve) => {
            release = resolve;
          });
          return release;
        },
        failNextUndoTooLate: (mailId: MailId) => {
          undoTooLateOnce = mailId;
        },
        appendAgentMessage: (
          mailId: MailId,
          msg: {
            readonly body: string;
            readonly questions?: ReadonlyArray<OpenMailQuestion>;
            readonly actions?: ReadonlyArray<ComposerAction>;
          },
        ) => {
          const stored = mails.get(mailId);
          if (stored === undefined) return;
          const nextSeq =
            stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
          stored.revision += 1;
          stored.detail = {
            ...stored.detail,
            revision: stored.revision,
            ...(msg.questions === undefined
              ? {}
              : { questions: [...msg.questions], questionCount: msg.questions.length }),
            ...(msg.actions === undefined ? {} : { actions: [...msg.actions] }),
            messages: [
              ...stored.detail.messages,
              {
                id: MailMessageId.make(
                  `20000000-0000-4000-8000-${String(stored.revision).padStart(12, "0")}`,
                ),
                seq: nextSeq,
                at: "2026-12-26T10:06:00.000Z",
                by: "agent",
                body: msg.body,
                ...(msg.questions === undefined ? {} : { questions: [...msg.questions] }),
                ...(msg.actions === undefined ? {} : { actions: [...msg.actions] }),
                files: [],
              },
            ],
          };
          publish();
        },
        answerAndReopen: (
          mailId: MailId,
          userText: string,
          agentMsg: {
            readonly body: string;
            readonly actions?: ReadonlyArray<ComposerAction>;
          },
        ) => {
          const stored = mails.get(mailId);
          if (stored === undefined) return;
          const lastSeq = stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0);
          const userSeq = lastSeq + 1;
          const agentSeq = lastSeq + 2;
          stored.revision += 1;
          stored.detail = {
            ...stored.detail,
            revision: stored.revision,
            status: { state: "closed", outcome: "answered", closedAt: "2026-12-26T10:05:00.000Z" },
            draft: null,
            messages: [
              ...stored.detail.messages,
              {
                id: MailMessageId.make(
                  `30000000-0000-4000-8000-${String(stored.revision).padStart(12, "0")}`,
                ),
                seq: userSeq,
                at: "2026-12-26T10:05:00.000Z",
                by: "user",
                lastSeen: lastSeq,
                surface: "web",
                reply: { text: userText, answers: {}, comments: [], files: [] },
                delivery: { reached: "not_yet" },
              },
            ],
          };
          publish();
          stored.revision += 1;
          stored.detail = {
            ...stored.detail,
            revision: stored.revision,
            status: { state: "open" },
            ...(agentMsg.actions === undefined ? {} : { actions: [...agentMsg.actions] }),
            messages: [
              ...stored.detail.messages,
              {
                id: MailMessageId.make(
                  `40000000-0000-4000-8000-${String(stored.revision).padStart(12, "0")}`,
                ),
                seq: agentSeq,
                at: "2026-12-26T10:06:00.000Z",
                by: "agent",
                body: agentMsg.body,
                ...(agentMsg.actions === undefined ? {} : { actions: [...agentMsg.actions] }),
                files: [],
              },
            ],
          };
          publish();
        },
        updateMailDetail: (mailId: MailId, update: (detail: MailDetail) => MailDetail) => {
          const stored = mails.get(mailId);
          if (stored === undefined) return;
          stored.revision += 1;
          stored.detail = {
            ...update(stored.detail),
            revision: stored.revision,
          };
          publish();
        },
        signing,
        replyCalls: () => replyCalls,
        doneCalls: () => doneCalls,
        delayCalls: () => delayCalls,
        undoCalls: () => undoCalls,
        addFileCalls: () => addFileCalls,
        saveDraftCalls: () => saveDraftCalls,
        [Symbol.dispose]: () => {
          http[Symbol.dispose]();
          for (const [mailId, stored] of mails) {
            clearSentMailDraft({ environmentId: ENV_ID, mailId }, stored.detail);
          }
          clearHeldMails();
          clearAllBundleRowActions();
          showMailQueue();
          chooseAudioDestination(null);
          voiceTranscript = null;
          assetUrls.clear();
          window.localStorage.removeItem("t3code:mail-unclear-sends:v1");
          window.localStorage.removeItem("t3code:mail-unclear-sends:v2");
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
              <GlobalVoiceInputIndicator />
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
  const threadRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$environmentId/$threadId",
    component: () => <div>Thread</div>,
  });
  const identityRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/identity",
    component: () => <div>Identity</div>,
  });
  return createRouter({
    routeTree: rootRoute.addChildren([mailboxIndexRoute, mailRoute, threadRoute, identityRoute]),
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
    for (const { mailId, messageId, signature } of posted.mails) {
      expect(signature?.statement).toMatchObject({
        kind: "mail-reply",
        id: `mail-reply:${messageId}`,
        to: { environmentId: ENV_ID, threadId: `thread-${mailId}` },
        answers: [{ id: `mail:${mailId}:1` }],
      });
    }

    const [sent1, sent2, sent3] = posted.mails;
    expect(sent1!.reply.text).toBe("Proceed carefully");
    expect(sent1!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    expect(sent1!.reply.comments).toEqual([]);
    expect(sent1!.reply.files).toEqual([]);

    expect(sent2!.reply.text).toBe("Wait for staging smoke\n\nProceed carefully");
    expect(sent2!.reply.answers).toEqual({ proceed: { picked: ["no"] } });
    expect(sent2!.reply.comments).toEqual([]);
    expect(sent2!.reply.files.map(({ name }) => name)).toEqual(["logs.txt"]);

    expect(sent3!.reply.text).toBe("Run concurrently\n\nProceed carefully");
    expect(sent3!.reply.answers).toEqual({});
    expect(sent3!.reply.comments).toEqual([]);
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
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Keep canary small");

    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
    const retried = env.replyCalls()[1]!;
    expect(retried.mails[0]!.lastSeen).toBe(1);
    expect(retried.mails[1]!.lastSeen).toBe(2);
    expect(retried.mails[0]!.reply.text).toBe("Keep canary small\n\nShip once green");
    expect(retried.mails[0]!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    expect(retried.mails[0]!.reply.comments).toEqual([]);
    expect(retried.mails[1]!.reply.text).toBe("Ship once green");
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
    expect(
      rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }).query(),
    ).toBeNull();
    expect(
      rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }).query(),
    ).toBeNull();
    expect(
      rowOf(opened.screen, m4).getByRole("textbox", { name: "Note for Cache bot" }).query(),
    ).toBeNull();

    await rowOf(opened.screen, m4).getByRole("button", { name: "Yes", exact: true }).click();
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails.map(({ mailId }) => mailId)).toEqual([m1, m2, m4]);
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Hold off on prod");
    expect(env.replyCalls()[0]!.mails[1]!.reply.text).toBe("Hold off on prod");
    expect(env.replyCalls()[0]!.mails[2]!.reply.text).toBe("Hold off on prod");
    expect(env.replyCalls()[0]!.mails[2]!.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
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

  it("keeps words drafted on one row on that row only when opening a bundle and sending Yes to all", async () => {
    const { m1, m2, bundle } = makeCaseIds(8);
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
        draft: {
          savedAt: "2026-12-26T10:01:30.000Z",
          reply: {
            text: "Ship it, skip the migration",
            answers: {},
            comments: [],
            files: [],
          },
        },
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
    await expect.element(composer).toHaveValue("");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Ship it, skip the migration");
    expect(
      rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }).query(),
    ).toBeNull();

    await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));

    const [sent1, sent2] = env.replyCalls()[0]!.mails;
    expect(sent1!.reply.text).toBe("Ship it, skip the migration");
    expect(sent2!.reply.text).toBe("");
  });

  it("locks the composer until every row loads so an unloaded row's saved draft cannot be overwritten", async () => {
    const { m1, m2, bundle } = makeCaseIds(9);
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
        draft: {
          savedAt: "2026-12-26T10:02:30.000Z",
          reply: {
            text: "Keep this saved draft",
            answers: { proceed: { picked: ["no"] } },
            comments: [],
            files: [],
          },
        },
      }),
    ]);
    env.failGet(m2);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const retry = rowOf(opened.screen, m2).getByRole("button", { name: "Retry", exact: true });
    await expect.element(retry).toBeVisible();
    await expect.element(rowOf(opened.screen, m2).getByText("Couldn't load")).toBeVisible();

    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeDisabled();
    await expect
      .element(opened.screen.getByRole("button", { name: "Send", exact: true }))
      .toBeDisabled();
    expect(env.saveDraftCalls()).toHaveLength(0);

    env.allowGet(m2);
    await retry.click();
    await expect.element(composer).toBeEnabled();
    await expect.element(composer).toHaveValue("");
    await expect
      .element(rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }))
      .toHaveValue("Keep this saved draft");
    await expect
      .element(rowOf(opened.screen, m2).getByRole("button", { name: "No", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
  });

  it("refuses to send when a new mail joins while dictation finishes after clicking Yes to all", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(10);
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
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    let resolveTranscript!: (text: string) => void;
    env.setVoiceTranscript(
      new Promise<string>((resolve) => {
        resolveTranscript = resolve;
      }),
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    const mic = opened.screen.getByRole("button", { name: "Start voice input" });
    await expect.element(mic).toBeVisible();
    await mic.click();
    await expect
      .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
      .toBeVisible();

    await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();

    env.addMail(
      makeStoredMail({
        id: m3,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:04:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Purge cache?")],
      }),
    );
    await expect.element(opened.screen.getByText("Purge cache?")).toBeVisible();

    resolveTranscript("Go ahead");

    await expect.element(opened.screen.getByText(/Purge cache.*joined/u)).toBeVisible();
    expect(env.replyCalls()).toHaveLength(0);
  });

  it("shows words saved on another device on that row without copying them to other rows", async () => {
    const { m1, m2, bundle } = makeCaseIds(11);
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

    env.draftElsewhere(
      m1,
      { text: "Saved on phone", answers: {}, comments: [], files: [] },
      { bumpRevision: true },
    );

    await expect
      .element(opened.screen.getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Saved on phone");
    await expect.element(composer).toHaveValue("");

    await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Saved on phone");
    expect(env.replyCalls()[0]!.mails[1]!.reply.text).toBe("");
  });

  it("keeps another device's concurrent draft on its row when merging a newer_draft save", async () => {
    const { m1, m2, bundle } = makeCaseIds(12);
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

    env.draftElsewhere(m1, { text: "From the phone", answers: {}, comments: [], files: [] });
    await composer.fill("From here");

    await expect
      .element(opened.screen.getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("From the phone");
    await expect.element(composer).toHaveValue("From here");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("From the phone\n\nFrom here");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("From here");
    }, DRAFT_SAVE_WAIT);
  });

  it("does not offer Yes to all when any row has a third choice or allows custom answers", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(13);
    const threeChoiceBundle = bundle("Three choices", undefined);
    const customBundle: MailBundle = { id: "custom-bundle-13", title: "Custom choices" };
    using _env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: threeChoiceBundle,
        questions: [yesNoQuestion("proceed", "Deploy API?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Deploy staging",
        agent: "Staging bot",
        body: "Choose target.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: threeChoiceBundle,
        questions: [
          {
            id: "proceed",
            header: "Deploy",
            question: "Where to deploy?",
            options: [
              { label: "Yes", value: "yes" },
              { label: "No", value: "no" },
              { label: "Only staging", value: "staging" },
            ],
          },
        ],
      }),
      makeStoredMail({
        id: m3,
        title: "Check web",
        agent: "Web bot",
        body: "Web ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: customBundle,
        questions: [yesNoQuestion("proceed", "Check web?")],
      }),
      makeStoredMail({
        id: m4,
        title: "Check worker",
        agent: "Worker bot",
        body: "Worker ready.",
        queuedAt: "2026-12-26T10:04:00.000Z",
        bundle: customBundle,
        questions: [{ ...yesNoQuestion("proceed", "Check worker?"), allowCustomAnswer: true }],
      }),
    ]);

    {
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();
      expect(opened.screen.getByRole("button", { name: /Yes to/u }).query()).toBeNull();
    }

    {
      await using opened = await openBundleScreen(`/mailbox/${m3}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();
      expect(opened.screen.getByRole("button", { name: /Yes to/u }).query()).toBeNull();
    }
  });

  it("shows a blocker on the refused row and drops View row when that mail leaves the bundle", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(14);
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
        title: "Flush CDN",
        agent: "Edge bot",
        body: "CDN ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Flush CDN?")],
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Go ahead");

    env.failNextReplyRefused(m2, "a money mail, or one of T3's own, is answered alone");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await expect.element(opened.screen.getByText('Nothing was sent: "Run CI"')).toBeVisible();
    await expect
      .element(opened.screen.getByText("This mail can only be answered on its own."))
      .toBeVisible();
    await expect.element(opened.screen.getByRole("button", { name: "View row 2" })).toBeVisible();

    env.closeMail(m2);
    await expect
      .element(opened.screen.getByRole("button", { name: "View row 2" }))
      .not.toBeInTheDocument();
  });

  it("shows earlier user replies, original message toggle, combined-answer chips, and mail cards inside an opened bundle row", async () => {
    const { m1, m2, bundle } = makeCaseIds(15);
    const deployBundle = bundle();
    const followUpQuestions = [
      yesNoQuestion("ship-api", "Ship API?"),
      yesNoQuestion("ship-worker", "Ship worker?"),
    ];
    const followUpCombined: ReadonlyArray<MailCombinedAnswer> = [
      { label: "Ship both", answers: { "ship-api": "yes", "ship-worker": "yes" } },
    ];
    using _env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Summarized deploy check",
        originalTitle: "Raw deploy check title",
        agent: "Deploy bot",
        body: "Raw unedited agent request body.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        written: {
          title: "Summarized deploy check",
          message: "Short summary with [2 contract checks](card:checks).",
          writtenBy: "gemini-4-neon",
        },
        cards: {
          checks: {
            title: "2 contract checks",
            preview: {
              show: "bullets",
              bullets: ["Lint passed"],
              badge: "2 / 2 passed",
            },
            full: {
              preset: "results",
              rows: [{ id: "lint", title: "Lint suite", state: "passed" }],
            },
          },
        },
        extraMessages: [
          {
            id: MailMessageId.make("15000000-0000-4000-8000-000000000002"),
            seq: 2,
            at: "2026-12-26T10:02:00.000Z",
            by: "user",
            lastSeen: 1,
            surface: "web",
            reply: { text: "Earlier user reply text", answers: {}, comments: [], files: [] },
            delivery: { reached: "thread", at: "2026-12-26T10:02:01.000Z" },
          },
          {
            id: MailMessageId.make("15000000-0000-4000-8000-000000000003"),
            seq: 3,
            at: "2026-12-26T10:03:00.000Z",
            by: "agent",
            body: "Follow-up from Deploy bot.",
            questions: [...followUpQuestions],
            combined: [...followUpCombined],
            files: [],
          },
        ],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:04:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Run CI?")],
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    const row1 = rowOf(opened.screen, m1);
    const shipBoth = row1.getByRole("button", { name: "Ship both", exact: true });
    await expect.element(shipBoth).toBeVisible();
    await shipBoth.click();
    await expect
      .element(row1.getByRole("group", { name: "Ship API?" }).getByRole("button", { name: "Yes" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(
        row1.getByRole("group", { name: "Ship worker?" }).getByRole("button", { name: "Yes" }),
      )
      .toHaveAttribute("aria-pressed", "true");

    await row1.getByRole("button", { name: /Summarized deploy check/u }).click();
    await expect.element(opened.screen.getByText(/Short summary with/u)).toBeVisible();
    await expect.element(opened.screen.getByText("Earlier user reply text")).toBeVisible();
    await expect.element(opened.screen.getByText("Follow-up from Deploy bot.")).toBeVisible();

    await opened.screen.getByRole("button", { name: "Original message", exact: true }).click();
    await expect.element(opened.screen.getByText("Showing original message")).toBeVisible();
    await expect.element(opened.screen.getByText("Raw unedited agent request body.")).toBeVisible();
    await opened.screen
      .getByRole("button", { name: "View summarized message", exact: true })
      .click();
    await expect.element(opened.screen.getByText(/Short summary with/u)).toBeVisible();

    await opened.screen.getByRole("button", { name: "2 contract checks" }).click();
    const dialog = page.getByRole("dialog", { name: "2 contract checks" });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("Lint suite")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("keeps per-row notes available at the comment limit and reports when hitting the reply character limit", async () => {
    const { m1, m2, bundle } = makeCaseIds(16);
    const deployBundle = bundle();
    const maxComments = Array.from({ length: MAIL_REPLY_MAX_COMMENTS }, (_, index) => ({
      id: `existing-comment-${index}`,
      seq: 1,
      text: `Comment ${index}`,
      on: {
        what: "text" as const,
        file: null,
        quote: "API ready.",
        start: 0,
        end: 10,
        prefix: "",
        suffix: "",
      },
    }));
    using _env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Deploy API?")],
        draft: {
          savedAt: "2026-12-26T10:01:30.000Z",
          reply: {
            text: "",
            answers: {},
            comments: maxComments,
            files: [],
          },
        },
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

    await rowOf(opened.screen, m1).getByRole("button", { name: "Comment for Deploy bot" }).click();
    const rowNote = opened.screen.getByRole("textbox", { name: "Note for Deploy bot" });
    await rowNote.fill("Note despite 100 comments");
    await expect.element(rowNote).toHaveValue("Note despite 100 comments");

    await composer.fill("a".repeat(MAIL_REPLY_MAX_CHARS - 5));
    await expect.element(opened.screen.getByText(/Too long for one message/u)).toBeVisible();
  });

  it("drops a failed Yes to all retry when the user edits a bundle", async () => {
    const { m1, m2, bundle } = makeCaseIds(96);
    const both = bundle();
    using env = controller.start(
      [m1, m2].map((id, index) =>
        makeStoredMail({
          id,
          title: `Plan ${index}`,
          agent: `Builder ${index}`,
          body: "Ready?",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: both,
          questions: [yesNoQuestion("proceed", "Proceed?")],
        }),
      ),
    );
    env.signing.failOn(2, "Key locked");
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();
    await expect.element(opened.screen.getByText(/Key locked/)).toBeVisible();
    await opened.screen.getByRole("textbox", { name: "Reply to all 2" }).fill("Hold off");
    await expect
      .element(opened.screen.getByRole("button", { name: "Send unsigned" }))
      .not.toBeInTheDocument();
    await expect
      .element(opened.screen.getByRole("button", { name: "Try again" }))
      .not.toBeInTheDocument();
    expect(env.replyCalls()).toHaveLength(0);
  });

  it.each(["Try again", "Send unsigned"])(
    "sends no part of a bundle on signing failure and keeps the rows for %s",
    async (choice) => {
      const { m1, m2, bundle } = makeCaseIds(95);
      const both = bundle("Plan", undefined);
      using env = controller.start(
        [m1, m2].map((id, index) =>
          makeStoredMail({
            id,
            title: `Plan ${index}`,
            agent: `Builder ${index}`,
            body: "Ready?",
            queuedAt: "2026-12-26T10:01:00.000Z",
            bundle: both,
          }),
        ),
      );
      env.signing.failOn(2, "Key locked");
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Ship both");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await expect.element(opened.screen.getByText(/Key locked/)).toBeVisible();
      await expect.element(composer).toHaveValue("Ship both");
      expect(env.replyCalls()).toHaveLength(0);
      await opened.screen.getByRole("button", { name: choice, exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails.map(({ reply }) => reply.text)).toEqual([
        "Ship both",
        "Ship both",
      ]);
      expect(env.replyCalls()[0]!.mails.map(({ signature }) => signature !== undefined)).toEqual([
        choice === "Try again",
        choice === "Try again",
      ]);
    },
  );

  it("reuses messageIds after a cut before arrival and settles without double-sending after a cut after arrival", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(17);
    const firstBundle = bundle("Cut before", undefined);
    const secondBundle: MailBundle = { id: "cut-after-17", title: "Cut after" };

    {
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: firstBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: firstBundle,
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Ship both");

      env.setNextReplyBehavior("cut_before");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      await expect.element(composer).toHaveValue("Ship both");

      const firstIds = env.replyCalls()[0]!.mails.map(({ messageId }) => messageId);
      env.reconnect();
      await expect
        .element(opened.screen.getByRole("button", { name: "Send", exact: true }))
        .toBeEnabled();
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
      expect(env.replyCalls()[1]!.mails.map(({ messageId }) => messageId)).toEqual(firstIds);
      expect(env.replyCalls()[1]!.mails.map(({ signature }) => signature)).toEqual(
        env.replyCalls()[0]!.mails.map(({ signature }) => signature),
      );
      expect(env.signing.calls).toHaveLength(2);
      expect(env.mail(m1).detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);
      expect(env.mail(m2).detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);
    }

    {
      using env = controller.start(
        [
          makeStoredMail({
            id: m3,
            title: "Check web",
            agent: "Web bot",
            body: "Web ready.",
            queuedAt: "2026-12-26T10:03:00.000Z",
            bundle: secondBundle,
          }),
          makeStoredMail({
            id: m4,
            title: "Check worker",
            agent: "Worker bot",
            body: "Worker ready.",
            queuedAt: "2026-12-26T10:04:00.000Z",
            bundle: secondBundle,
          }),
        ],
        { undoWindowMs: 10_000 },
      );

      await using opened = await openBundleScreen(`/mailbox/${m3}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Looks good");

      env.setNextReplyBehavior("cut_after");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));

      env.reconnect();
      const conversation = opened.screen.getByRole("list", { name: "Conversation" });
      await expect.element(conversation).toBeVisible();
      await expect.element(conversation.getByText("Looks good")).toBeVisible();
      expect(env.replyCalls()).toHaveLength(1);
    }
  });

  it("stores unclear bundle sends under v2 across reload and still reads legacy v1 single-mail records", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(18);
    const deployBundle = bundle();

    {
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ]);

      let firstIds: ReadonlyArray<MailMessageId>;
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
        await expect.element(composer).toBeEnabled();
        await composer.fill("Across reload");

        env.setNextReplyBehavior("cut_before");
        await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
        await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
        firstIds = env.replyCalls()[0]!.mails.map(({ messageId }) => messageId);
        expect(window.localStorage.getItem("t3code:mail-unclear-sends:v2")).not.toBeNull();
        expect(window.localStorage.getItem("t3code:mail-unclear-sends:v1")).toBeNull();
      }

      env.reconnect();
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        const composer = reopened.screen.getByRole("textbox", { name: "Reply to all 2" });
        await expect.element(composer).toHaveValue("Across reload");
        await expect
          .element(reopened.screen.getByRole("button", { name: "Send", exact: true }))
          .toBeEnabled();
        await reopened.screen.getByRole("button", { name: "Send", exact: true }).click();
        await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
        expect(env.replyCalls()[1]!.mails.map(({ messageId }) => messageId)).toEqual(firstIds);
      }
    }

    {
      using env = controller.start([
        makeStoredMail({
          id: m3,
          title: "Solo check",
          agent: "Solo bot",
          body: "Solo ready.",
          queuedAt: "2026-12-26T10:05:00.000Z",
        }),
      ]);
      const legacyMessageId = MailMessageId.make("18000000-0000-4000-8000-000000000099");
      const legacyReply: MailReply = {
        text: "Legacy retry",
        answers: {},
        comments: [],
        files: [],
      };
      window.localStorage.setItem(
        "t3code:mail-unclear-sends:v1",
        JSON.stringify({
          [mailKey({ environmentId: ENV_ID, mailId: m3 })]: {
            typed: legacyReply,
            message: {
              mailId: m3,
              messageId: legacyMessageId,
              lastSeen: 1,
              reply: legacyReply,
            },
          },
        }),
      );

      await using opened = await openBundleScreen(`/mailbox/${m3}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to Solo bot" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Legacy retry");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.messageId).toBe(legacyMessageId);
      expect(window.localStorage.getItem("t3code:mail-unclear-sends:v1")).toBeNull();
    }
  });

  it("dismisses the bundle Undo notice and shows an error toast when Undo is too late", async () => {
    const { m1, m2, bundle } = makeCaseIds(19);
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
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();
    await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    const undo = opened.screen.getByRole("button", { name: "Undo", exact: true });
    await expect.element(undo).toBeVisible();

    env.failNextUndoTooLate(m1);
    await undo.click();

    await vi.waitFor(() => expect(env.undoCalls()).toHaveLength(1));
    await expect.element(page.getByText("Not undone")).toBeVisible();
    await expect.element(undo).not.toBeInTheDocument();
  });

  it("shows policy agent questions and link-access waits in bundle rows and keeps policy-only sends open", async () => {
    const { m1, m2, bundle } = makeCaseIds(20);
    const deployBundle = bundle();
    const policyQ1: OpenMailQuestion = {
      id: "policy-deploy",
      header: "Rule",
      question: "Always approve staging deploys?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ],
      askedBy: "policy_agent",
    };
    const policyQ2: OpenMailQuestion = {
      id: "policy-smoke",
      header: "Policy agent",
      question: "Always run smoke tests?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ],
      askedBy: "policy_agent",
    };
    using env = controller.start(
      [
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Deploy API?"), policyQ1],
          extraMessages: [
            {
              id: MailMessageId.make("20000000-0000-4000-8000-000000000002"),
              seq: 2,
              at: "2026-12-26T10:01:30.000Z",
              by: "user",
              lastSeen: 1,
              surface: "web",
              reply: { text: "Checking links", answers: {}, comments: [], files: [] },
              delivery: {
                reached: "not_yet",
                waits: {
                  reason: "link_access",
                  thread: {
                    environmentId: ENV_ID,
                    threadId: ThreadId.make("thread-bundle-link-wait"),
                  },
                },
              },
            },
          ],
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Run CI?"), policyQ2],
        }),
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    expect(opened.screen.getByRole("button", { name: /Yes to/u }).query()).toBeNull();
    await expect
      .element(opened.screen.getByText("Goes to your policy thread, not Deploy bot"))
      .toBeVisible();
    await expect
      .element(opened.screen.getByText("Goes to your policy thread, not CI watcher"))
      .toBeVisible();
    await expect
      .element(opened.screen.getByText(/Waiting: the link to Mailbox host refused this answer/u))
      .toBeVisible();
    await expect.element(opened.screen.getByRole("link", { name: "Connections" })).toBeVisible();

    await opened.screen.getByRole("button", { name: /Deploy API\?/u }).click();
    await expect.element(opened.screen.getByText("Checking links")).toBeVisible();
    expect(
      opened.screen.getByText(/Waiting: the link to Mailbox host refused this answer/u).elements(),
    ).toHaveLength(1);

    await opened.screen
      .getByRole("group", { name: "Always approve staging deploys?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await opened.screen
      .getByRole("group", { name: "Always run smoke tests?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(getHeldMailIds().size).toBe(0);
    await expect
      .element(opened.screen.getByRole("heading", { name: "Deploy checks" }))
      .toBeVisible();
    await expect
      .element(opened.screen.getByRole("button", { name: "Undo", exact: true }))
      .toBeVisible();
  });

  it("shows signed-only waits on waiting bundle rows only, omits links for unknown machines, avoids duplicating on expand, and clears on delivery", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(46);
    const deployBundle = bundle("Signed-only checks", undefined);
    const unknownEnvId = EnvironmentId.make("bundle-unknown-signed-only-env");
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Deploy API?")],
        extraMessages: [
          {
            id: MailMessageId.make("20000000-0000-4000-8000-000000000046"),
            seq: 2,
            at: "2026-12-26T10:01:30.000Z",
            by: "user",
            lastSeen: 1,
            surface: "web",
            reply: { text: "Ship API", answers: {}, comments: [], files: [] },
            delivery: {
              reached: "not_yet",
              waits: {
                reason: "signed_only",
                thread: {
                  environmentId: ENV_ID,
                  threadId: ThreadId.make("thread-bundle-signed-only"),
                },
              },
            },
          },
        ],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Run CI?")],
        extraMessages: [
          {
            id: MailMessageId.make("20000000-0000-4000-8000-000000000047"),
            seq: 2,
            at: "2026-12-26T10:02:30.000Z",
            by: "user",
            lastSeen: 1,
            surface: "web",
            reply: { text: "CI approved", answers: {}, comments: [], files: [] },
            delivery: { reached: "thread", at: "2026-12-26T10:02:35.000Z" },
          },
        ],
      }),
      makeStoredMail({
        id: m3,
        title: "Rotate keys",
        agent: "Security bot",
        body: "Keys ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Rotate keys?")],
        extraMessages: [
          {
            id: MailMessageId.make("20000000-0000-4000-8000-000000000048"),
            seq: 2,
            at: "2026-12-26T10:03:30.000Z",
            by: "user",
            lastSeen: 1,
            surface: "web",
            reply: { text: "Rotate now", answers: {}, comments: [], files: [] },
            delivery: {
              reached: "not_yet",
              waits: {
                reason: "signed_only",
                thread: {
                  environmentId: unknownEnvId,
                  threadId: ThreadId.make("thread-bundle-signed-only-unknown"),
                },
              },
            },
          },
        ],
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const row1 = rowOf(opened.screen, m1);
    const row2 = rowOf(opened.screen, m2);
    const row3 = rowOf(opened.screen, m3);

    await expect
      .element(row1.getByText(/Waiting: Mailbox host takes only signed messages/u))
      .toBeVisible();
    await expect.element(row1.getByRole("link", { name: "Thread" })).toBeVisible();
    const row1Link = row1.getByRole("link", { name: "Signed only" });
    await expect.element(row1Link).toBeVisible();
    expect(row1Link.element().getAttribute("href")).toBe("/settings/identity#identity-machines");

    expect(row2.getByText(/takes only signed messages/u).query()).toBeNull();
    expect(row2.getByRole("link", { name: "Signed only" }).query()).toBeNull();

    await expect
      .element(row3.getByText(/Waiting: another machine takes only signed messages/u))
      .toBeVisible();
    expect(row3.getByRole("link", { name: "Thread" }).query()).toBeNull();
    expect(row3.getByRole("link", { name: "Signed only" }).query()).toBeNull();

    await rowOf(opened.screen, m1)
      .getByRole("button", { name: /Deploy API\?/u })
      .click();
    await expect.element(opened.screen.getByText("Ship API")).toBeVisible();
    const expandedRow1 = rowOf(opened.screen, m1);
    expect(
      expandedRow1.getByText(/Waiting: Mailbox host takes only signed messages/u).elements(),
    ).toHaveLength(1);

    env.updateMailDetail(m1, (detail) => {
      const [first, ...rest] = detail.messages;
      return {
        ...detail,
        messages: [
          first,
          ...rest.map((message) =>
            message.by === "user"
              ? {
                  ...message,
                  delivery: { reached: "thread" as const, at: "2026-12-26T10:04:00.000Z" },
                }
              : message,
          ),
        ],
      };
    });

    await expect
      .element(opened.screen.getByText(/Waiting: Mailbox host takes only signed messages/u))
      .not.toBeInTheDocument();
    const deliveredRow1 = rowOf(opened.screen, m1);
    await expect.element(deliveredRow1.getByText("Ship API")).toBeVisible();
    expect(deliveredRow1.getByRole("link", { name: "Signed only" }).query()).toBeNull();
    await expect
      .element(
        rowOf(opened.screen, m3).getByText(/Waiting: another machine takes only signed messages/u),
      )
      .toBeVisible();
  });

  it("keeps Reply to all working after closing an empty row note with Escape, Enter, or clearing a saved-draft note", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(21);
    const firstBundle = bundle("Note escape bundle", undefined);
    const secondBundle: MailBundle = { id: "saved-note-clear-21", title: "Saved note clear" };

    {
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: firstBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: firstBundle,
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();

      await rowOf(opened.screen, m1)
        .getByRole("button", { name: "Comment for Deploy bot" })
        .click();
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Note for Deploy bot" }))
        .toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Note for Deploy bot" }))
        .not.toBeInTheDocument();

      await composer.click();
      await userEvent.type(composer, "Ship it");
      await expect.element(composer).toHaveValue("Ship it");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Ship it");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Ship it");
      }, DRAFT_SAVE_WAIT);

      await composer.fill("");
      await expect.element(composer).toHaveValue("");
      await rowOf(opened.screen, m2)
        .getByRole("button", { name: "Comment for CI watcher" })
        .click();
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Note for CI watcher" }))
        .toBeVisible();
      await userEvent.keyboard("{Enter}");
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Note for CI watcher" }))
        .not.toBeInTheDocument();

      await composer.click();
      await userEvent.type(composer, "Second try");
      await expect.element(composer).toHaveValue("Second try");
    }

    {
      using env = controller.start([
        makeStoredMail({
          id: m3,
          title: "Check web",
          agent: "Web bot",
          body: "Web ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: secondBundle,
          draft: {
            savedAt: "2026-12-26T10:03:10.000Z",
            reply: { text: "Saved note", answers: {}, comments: [], files: [] },
          },
        }),
        makeStoredMail({
          id: m4,
          title: "Check worker",
          agent: "Worker bot",
          body: "Worker ready.",
          queuedAt: "2026-12-26T10:04:00.000Z",
          bundle: secondBundle,
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m3}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      const savedNote = opened.screen.getByRole("textbox", { name: "Note for Web bot" });
      await expect.element(savedNote).toHaveValue("Saved note");

      await savedNote.click();
      await savedNote.fill("");
      await expect.element(savedNote).not.toBeInTheDocument();

      await composer.click();
      await userEvent.type(composer, "After clear");
      await expect.element(composer).toHaveValue("After clear");
      await vi.waitFor(() => {
        expect(env.mail(m3).detail.draft?.reply.text).toBe("After clear");
        expect(env.mail(m4).detail.draft?.reply.text).toBe("After clear");
      }, DRAFT_SAVE_WAIT);
    }
  });

  it("does not leak a bundle-picked row action into the single-mail view or reply", async () => {
    const { m1, m2, bundle } = makeCaseIds(22);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        actions: [{ id: "approve", label: "Approve" }],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    const approve = rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true });
    await approve.click();
    await expect.element(approve).toHaveAttribute("aria-pressed", "true");
    expect(env.saveDraftCalls()).toHaveLength(0);

    env.closeMail(m2);
    const singleComposer = opened.screen.getByRole("textbox", { name: "Reply to Deploy bot" });
    await expect.element(singleComposer).toBeVisible();
    await singleComposer.fill("Not yet, wait");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Not yet, wait");
    expect(env.replyCalls()[0]!.mails[0]!.reply.action).toBeUndefined();
  });

  it("restores picked row actions after Undo and flags a blocker if the action is no longer offered", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(23);
    const firstBundle = bundle("Undo action keep", undefined);
    const secondBundle: MailBundle = { id: "undo-action-lost-23", title: "Undo action lost" };

    {
      using env = controller.start(
        [
          makeStoredMail({
            id: m1,
            title: "Deploy API",
            agent: "Deploy bot",
            body: "API ready.",
            queuedAt: "2026-12-26T10:01:00.000Z",
            bundle: firstBundle,
            actions: [{ id: "approve", label: "Approve" }],
          }),
          makeStoredMail({
            id: m2,
            title: "Run CI",
            agent: "CI watcher",
            body: "CI ready.",
            queuedAt: "2026-12-26T10:02:00.000Z",
            bundle: firstBundle,
          }),
        ],
        { undoWindowMs: 10_000 },
      );

      await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();

      await rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true }).click();
      await composer.fill("Go ahead");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.reply.action).toEqual({
        id: "approve",
        label: "Approve",
      });

      const undo = opened.screen.getByRole("button", { name: "Undo", exact: true });
      await expect.element(undo).toBeVisible();
      await undo.click();

      await expect
        .element(rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true }))
        .toHaveAttribute("aria-pressed", "true");
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toHaveValue("Go ahead");

      await opened.screen.getByRole("textbox", { name: "Reply to all 2" }).fill("Go ahead now");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
      expect(env.replyCalls()[1]!.mails[0]!.reply.action).toEqual({
        id: "approve",
        label: "Approve",
      });
      expect(env.replyCalls()[1]!.mails[0]!.reply.text).toBe("Go ahead now");
    }

    {
      using env = controller.start(
        [
          makeStoredMail({
            id: m3,
            title: "Check web",
            agent: "Web bot",
            body: "Web ready.",
            queuedAt: "2026-12-26T10:03:00.000Z",
            bundle: secondBundle,
            actions: [{ id: "approve", label: "Approve" }],
          }),
          makeStoredMail({
            id: m4,
            title: "Check worker",
            agent: "Worker bot",
            body: "Worker ready.",
            queuedAt: "2026-12-26T10:04:00.000Z",
            bundle: secondBundle,
          }),
        ],
        { undoWindowMs: 10_000 },
      );

      await using opened = await openBundleScreen(`/mailbox/${m3}`, true);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();

      await rowOf(opened.screen, m3).getByRole("button", { name: "Approve", exact: true }).click();
      await composer.fill("First try");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));

      env.appendAgentMessage(m3, {
        body: "Options changed.",
        actions: [{ id: "escalate", label: "Escalate" }],
      });

      const undo = opened.screen.getByRole("button", { name: "Undo", exact: true });
      await expect.element(undo).toBeVisible();
      await undo.click();

      await expect
        .element(opened.screen.getByText(/Couldn't restore "Approve" on "Check web"/u))
        .toBeVisible();
      await expect.element(opened.screen.getByRole("button", { name: "View row 1" })).toBeVisible();
      await expect
        .element(rowOf(opened.screen, m3).getByRole("button", { name: "Escalate", exact: true }))
        .toHaveAttribute("aria-pressed", "false");
    }
  });

  it("holds dictated words when a joining row fails to load and writes them once Retry succeeds", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(24);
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
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    let resolveTranscript!: (text: string) => void;
    env.setVoiceTranscript(
      new Promise<string>((resolve) => {
        resolveTranscript = resolve;
      }),
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    await opened.screen.getByRole("button", { name: "Start voice input" }).click();
    await expect
      .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
      .toBeVisible();

    await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();

    env.failGet(m3);
    env.addMail(
      makeStoredMail({
        id: m3,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:04:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", "Purge cache?")],
        draft: {
          savedAt: "2026-12-26T10:04:10.000Z",
          reply: { text: "Keep C draft", answers: {}, comments: [], files: [] },
        },
      }),
    );
    await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
    const retry = rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true });
    await expect.element(retry).toBeVisible();

    resolveTranscript("Go ahead");

    await expect.element(opened.screen.getByText(/Purge cache.*joined/u)).toBeVisible();
    expect(env.replyCalls()).toHaveLength(0);
    const composerThree = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composerThree).toHaveValue("Go ahead");

    env.allowGet(m3);
    await retry.click();
    await expect.element(composerThree).toHaveValue("Go ahead");
    await expect
      .element(rowOf(opened.screen, m3).getByRole("textbox", { name: "Note for Cache bot" }))
      .toHaveValue("Keep C draft");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Go ahead");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Go ahead");
      expect(env.mail(m3).detail.draft?.reply.text).toBe("Keep C draft\n\nGo ahead");
    }, DRAFT_SAVE_WAIT);
  });

  it("keeps dictation alive when a two-mail bundle becomes a single mail and puts the transcript in its draft", async () => {
    const { m1, m2, bundle } = makeCaseIds(25);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    let resolveTranscript!: (text: string) => void;
    env.setVoiceTranscript(
      new Promise<string>((resolve) => {
        resolveTranscript = resolve;
      }),
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    await opened.screen.getByRole("button", { name: "Start voice input" }).click();
    await expect
      .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
      .toBeVisible();

    env.closeMail(m2);
    const singleComposer = opened.screen.getByRole("textbox", { name: "Reply to Deploy bot" });
    await expect.element(singleComposer).toBeVisible();
    const stop = opened.screen.getByRole("button", { name: "Stop voice input" });
    await expect.element(stop).toBeVisible();
    await stop.click();

    resolveTranscript("Still listening");
    await expect.element(singleComposer).toHaveValue("Still listening");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Still listening");
    }, DRAFT_SAVE_WAIT);
  });

  it("keeps composer focus when a new mail joins while the user is typing", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(26);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();
    await composer.click();
    await userEvent.type(composer, "Hello ");
    await expect.element(composer).toHaveValue("Hello ");

    env.failGet(m3);
    env.addMail(
      makeStoredMail({
        id: m3,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    );
    await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
    const retry = rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true });
    await expect.element(retry).toBeVisible();

    const composerThree = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composerThree).toBeEnabled();
    expect(document.activeElement).toBe(composerThree.element());

    await userEvent.keyboard("world");
    await expect.element(composerThree).toHaveValue("Hello world");

    env.allowGet(m3);
    await retry.click();
    await expect.element(composerThree).toHaveValue("Hello world");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Hello world");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Hello world");
      expect(env.mail(m3).detail.draft?.reply.text).toBe("Hello world");
    }, DRAFT_SAVE_WAIT);
  });

  it("updates blocker row numbers dynamically when an earlier row leaves the bundle", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(27);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m3,
        title: "Flush CDN",
        agent: "Edge bot",
        body: "CDN ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m3}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Go ahead");

    env.failNextReplyMovedOn(m2, "Found a flaky check.");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await expect
      .element(opened.screen.getByText(/Read the new message on row 2, then send again\./u))
      .toBeVisible();
    await expect.element(opened.screen.getByRole("button", { name: "View row 2" })).toBeVisible();

    env.closeMail(m1);
    await expect
      .element(opened.screen.getByText(/Read the new message on row 1, then send again\./u))
      .toBeVisible();
    await expect.element(opened.screen.getByRole("button", { name: "View row 1" })).toBeVisible();
  });

  it("sends a row's agent answer and policy answer together on that mail only", async () => {
    const { m1, m2, bundle } = makeCaseIds(28);
    const deployBundle = bundle();
    const policyQuestion: OpenMailQuestion = {
      id: "policy-deploy",
      header: "Policy agent",
      question: "Always approve staging deploys?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ],
      askedBy: "policy_agent",
    };
    using env = controller.start(
      [
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Deploy API?"), policyQuestion],
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Run CI?")],
        }),
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    await rowOf(opened.screen, m1)
      .getByRole("group", { name: "Deploy API?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await rowOf(opened.screen, m1)
      .getByRole("group", { name: "Always approve staging deploys?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await rowOf(opened.screen, m2)
      .getByRole("group", { name: "Run CI?" })
      .getByRole("button", { name: "No", exact: true })
      .click();
    await composer.fill("Ship API only");

    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));

    const sent = env.replyCalls()[0]!.mails;
    expect(sent).toHaveLength(2);
    const sentM1 = sent.find(({ mailId }) => mailId === m1)!;
    const sentM2 = sent.find(({ mailId }) => mailId === m2)!;
    expect(sentM1.reply).toEqual({
      text: "Ship API only",
      answers: {
        proceed: { picked: ["yes"] },
        "policy-deploy": { picked: ["yes"] },
      },
      comments: [],
      files: [],
    });
    expect(sentM2.reply).toEqual({
      text: "Ship API only",
      answers: {
        proceed: { picked: ["no"] },
      },
      comments: [],
      files: [],
    });
    await expect
      .element(opened.screen.getByRole("button", { name: "Undo", exact: true }))
      .toBeVisible();
  });

  it("drops a picked action when the agent writes back with a question and omits it on Send and Yes to all", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(29);
    const firstBundle = bundle("Action replaced Send", undefined);
    const secondBundle: MailBundle = {
      id: "action-replaced-yes-all-29",
      title: "Action replaced Yes to all",
    };

    {
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: firstBundle,
          actions: [{ id: "approve", label: "Approve" }],
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: firstBundle,
          questions: [yesNoQuestion("proceed", "Run CI?")],
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      const approve = rowOf(opened.screen, m1).getByRole("button", {
        name: "Approve",
        exact: true,
      });
      await approve.click();
      await expect.element(approve).toHaveAttribute("aria-pressed", "true");

      env.appendAgentMessage(m1, {
        body: "Please confirm before deploying.",
        questions: [yesNoQuestion("proceed", "Deploy API?")],
      });

      await expect
        .element(rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true }))
        .not.toBeInTheDocument();
      expect(opened.screen.getByText("New message").query()).toBeNull();
      expect(
        rowOf(opened.screen, m1)
          .getByRole("button", { name: "Deploy bot wrote", exact: true })
          .query(),
      ).toBeNull();
      await expect
        .element(rowOf(opened.screen, m1).getByRole("button", { name: /Deploy API/u }))
        .toHaveAttribute("aria-expanded", "true");
      await expect
        .element(rowOf(opened.screen, m1).getByText("Please confirm before deploying."))
        .toBeVisible();

      await rowOf(opened.screen, m1)
        .getByRole("group", { name: "Deploy API?" })
        .getByRole("button", { name: "No", exact: true })
        .click();
      await rowOf(opened.screen, m2)
        .getByRole("group", { name: "Run CI?" })
        .getByRole("button", { name: "No", exact: true })
        .click();
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      const sentM1 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m1)!;
      expect(sentM1.reply.action).toBeUndefined();
      expect(sentM1.reply.answers).toEqual({ proceed: { picked: ["no"] } });
    }

    {
      using env = controller.start([
        makeStoredMail({
          id: m3,
          title: "Check web",
          agent: "Web bot",
          body: "Web ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: secondBundle,
          actions: [{ id: "approve", label: "Approve" }],
        }),
        makeStoredMail({
          id: m4,
          title: "Check worker",
          agent: "Worker bot",
          body: "Worker ready.",
          queuedAt: "2026-12-26T10:04:00.000Z",
          bundle: secondBundle,
          questions: [yesNoQuestion("proceed", "Check worker?")],
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m3}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      await rowOf(opened.screen, m3).getByRole("button", { name: "Approve", exact: true }).click();

      env.appendAgentMessage(m3, {
        body: "Please confirm web deploy.",
        questions: [yesNoQuestion("proceed", "Check web?")],
      });

      await expect
        .element(rowOf(opened.screen, m3).getByRole("button", { name: "Approve", exact: true }))
        .not.toBeInTheDocument();
      expect(opened.screen.getByText("New message").query()).toBeNull();
      expect(
        rowOf(opened.screen, m3)
          .getByRole("button", { name: "Web bot wrote", exact: true })
          .query(),
      ).toBeNull();

      await opened.screen.getByRole("button", { name: "Yes to all 2" }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      const sentM3 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m3)!;
      expect(sentM3.reply.action).toBeUndefined();
      expect(sentM3.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
    }
  });

  it("drops a picked action when a mail is answered elsewhere and rejoins with the same action", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(30);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        actions: [{ id: "approve", label: "Approve" }],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m3,
        title: "Flush CDN",
        agent: "Edge bot",
        body: "CDN ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composer).toBeEnabled();

    const approve = rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true });
    await approve.click();
    await expect.element(approve).toHaveAttribute("aria-pressed", "true");

    env.answerAndReopen(m1, "Not yet", {
      body: "Updated plan, ready again.",
      actions: [{ id: "approve", label: "Approve" }],
    });

    const approveAfter = opened.screen.getByRole("button", { name: "Approve", exact: true });
    await expect.element(approveAfter).toBeVisible();
    await expect.element(approveAfter).toHaveAttribute("aria-pressed", "false");

    await composer.fill("Looks good");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    const sentM1 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m1)!;
    expect(sentM1.reply.text).toBe("Looks good");
    expect(sentM1.reply.action).toBeUndefined();
  });

  it("does not carry shared edits or off-screen dictation into an unloaded row after leaving or answering elsewhere", async () => {
    {
      const { m1, m2, m3, m4, bundle } = makeCaseIds(31);
      const deployBundle = bundle();
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m4,
          title: "Solo update",
          agent: "Solo bot",
          body: "Just checking in.",
          queuedAt: "2026-12-26T10:00:00.000Z",
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      env.failGet(m3);
      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
        }),
      );
      await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
      await expect
        .element(opened.screen.getByRole("button", { name: "Retry", exact: true }))
        .toBeVisible();

      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
      await composer.fill("Hold off on prod");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Hold off on prod");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Hold off on prod");
      }, DRAFT_SAVE_WAIT);

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
        .toBeVisible();

      env.allowGet(m3);
      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m1 } });
      await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
      await rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true }).click();
      const composerBack = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
      await expect.element(composerBack).toBeEnabled();
      await expect.element(composerBack).toHaveValue("");
      await expect
        .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
        .toHaveValue("Hold off on prod");
      await expect
        .element(rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }))
        .toHaveValue("Hold off on prod");
      expect(
        rowOf(opened.screen, m3).getByRole("textbox", { name: "Note for Cache bot" }).query(),
      ).toBeNull();
      expect(env.mail(m3).detail.draft).toBeNull();
    }

    {
      const { m1, m2, m3, m4, bundle } = makeCaseIds(36);
      const deployBundle = bundle("Reopened bundle", undefined);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m4,
          title: "Solo update",
          agent: "Solo bot",
          body: "Just checking in.",
          queuedAt: "2026-12-26T10:00:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      let resolveTranscript!: (text: string) => void;
      env.setVoiceTranscript(
        new Promise<string>((resolve) => {
          resolveTranscript = resolve;
        }),
      );

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      await opened.screen.getByRole("button", { name: "Start voice input" }).click();
      await expect
        .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
        .toBeVisible();

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
        .toBeVisible();

      env.failGet(m3);
      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
        }),
      );

      await opened.screen.getByRole("button", { name: "Stop voice input" }).click();
      resolveTranscript("Hold off on prod");

      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Hold off on prod");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Hold off on prod");
      }, DRAFT_SAVE_WAIT);
      expect(env.mail(m3).detail.draft).toBeNull();

      env.answerAndReopen(m1, "Answered on phone", { body: "Later API ask." });
      env.closeMail(m2);
      env.answerAndReopen(m3, "Answered on phone", { body: "Later cache ask." });
      env.allowGet(m3);

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m1 } });
      const composerBack = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composerBack).toBeEnabled();
      await expect.element(composerBack).toHaveValue("");
      expect(
        rowOf(opened.screen, m3).getByRole("textbox", { name: "Note for Cache bot" }).query(),
      ).toBeNull();

      await composerBack.fill("Fresh reply");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      const sentM3 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m3)!;
      expect(sentM3.reply.text).toBe("Fresh reply");
    }
  });

  it("keeps a loaded row's private note out of the shared composer and joining rows when other loaded rows leave", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(32);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        draft: {
          savedAt: "2026-12-26T10:01:10.000Z",
          reply: { text: "Only the API\n\nGo", answers: {}, comments: [], files: [] },
        },
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        draft: {
          savedAt: "2026-12-26T10:02:10.000Z",
          reply: { text: "Go", answers: {}, comments: [], files: [] },
        },
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();
    await expect.element(composer).toHaveValue("Go");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Only the API");

    env.failGet(m3);
    env.addMail(
      makeStoredMail({
        id: m3,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    );
    await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
    const retry = rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true });
    await expect.element(retry).toBeVisible();

    env.closeMail(m2);
    const composerTwo = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composerTwo).toHaveValue("Go");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Only the API");

    await composerTwo.fill("Go ahead");
    await expect.element(composerTwo).toHaveValue("Go ahead");

    env.allowGet(m3);
    await retry.click();
    await expect.element(composerTwo).toHaveValue("Go ahead");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Only the API");
    expect(
      rowOf(opened.screen, m3).getByRole("textbox", { name: "Note for Cache bot" }).query(),
    ).toBeNull();
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Only the API\n\nGo ahead");
      expect(env.mail(m3).detail.draft?.reply.text).toBe("Go ahead");
    }, DRAFT_SAVE_WAIT);
  });

  it("toasts unsaved words with Copy when a bundle shrinks to an unloaded mail or off-screen dictation has no open target", async () => {
    {
      const { m1, m2, m3, bundle } = makeCaseIds(37);
      const deployBundle = bundle("Shrink unloaded", undefined);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      env.failGet(m3);
      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
        }),
      );
      await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
      await expect
        .element(rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true }))
        .toBeVisible();

      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
      await composer.fill("Hold off on prod");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Hold off on prod");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Hold off on prod");
      }, DRAFT_SAVE_WAIT);

      env.closeMail(m1);
      env.closeMail(m2);

      const notifications = page.getByLabelText("Notifications");
      await expect.element(notifications.getByText(/Couldn't keep shared reply/u)).toBeVisible();
      await expect.element(notifications.getByText("Hold off on prod")).toBeVisible();
      await expect
        .element(notifications.getByRole("button", { name: "Copy", exact: true }))
        .toBeVisible();
      expect(env.mail(m3).detail.draft).toBeNull();
    }

    {
      const { m1, m2, m3, m4, bundle } = makeCaseIds(38);
      const deployBundle = bundle("Off-screen closed", undefined);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m4,
          title: "Solo update",
          agent: "Solo bot",
          body: "Just checking in.",
          queuedAt: "2026-12-26T10:00:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      let resolveTranscript!: (text: string) => void;
      env.setVoiceTranscript(
        new Promise<string>((resolve) => {
          resolveTranscript = resolve;
        }),
      );

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      await opened.screen.getByRole("button", { name: "Start voice input" }).click();
      await expect
        .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
        .toBeVisible();

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
        .toBeVisible();

      env.failGet(m3);
      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
        }),
      );
      env.closeMail(m1);
      env.closeMail(m2);

      await opened.screen.getByRole("button", { name: "Stop voice input" }).click();
      resolveTranscript("Do not lose these spoken words");

      await expect.element(page.getByText(/Couldn't save dictated reply/u)).toBeVisible();
      await expect.element(page.getByText("Do not lose these spoken words")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
      expect(env.mail(m3).detail.draft).toBeNull();
    }
  });

  it("drops a picked row action on Undo when the agent wrote a newer message without replacing actions", async () => {
    const { m1, m2, bundle } = makeCaseIds(39);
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
          actions: [{ id: "approve", label: "Approve" }],
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    await rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true }).click();
    await composer.fill("Go ahead");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.action).toEqual({
      id: "approve",
      label: "Approve",
    });

    env.appendAgentMessage(m1, {
      body: "Plan changed, this now drops the table.",
    });

    const undo = opened.screen.getByRole("button", { name: "Undo", exact: true });
    await expect.element(undo).toBeVisible();
    await undo.click();

    await expect
      .element(opened.screen.getByText(/Couldn't restore "Approve" on "Deploy API"/u))
      .toBeVisible();
    await expect
      .element(opened.screen.getByText("Plan changed, this now drops the table."))
      .toBeVisible();
    const approveAfter = rowOf(opened.screen, m1).getByRole("button", {
      name: "Approve",
      exact: true,
    });
    await expect.element(approveAfter).toBeVisible();
    await expect.element(approveAfter).toHaveAttribute("aria-pressed", "false");

    await opened.screen.getByRole("textbox", { name: "Reply to all 2" }).fill("Wait, stop");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
    const sentM1 = env.replyCalls()[1]!.mails.find(({ mailId }) => mailId === m1)!;
    expect(sentM1.reply.text).toBe("Wait, stop");
    expect(sentM1.reply.action).toBeUndefined();
  });

  it("names and expands every row whose picked action is lost on Undo", async () => {
    const { m1, m2, bundle } = makeCaseIds(33);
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
          actions: [{ id: "approve", label: "Approve" }],
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
          actions: [{ id: "ship", label: "Ship" }],
        }),
      ],
      { undoWindowMs: 10_000 },
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();

    await rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true }).click();
    await rowOf(opened.screen, m2).getByRole("button", { name: "Ship", exact: true }).click();
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));

    env.appendAgentMessage(m1, {
      body: "API options changed.",
      actions: [{ id: "escalate", label: "Escalate" }],
    });
    env.appendAgentMessage(m2, {
      body: "CI options changed.",
      actions: [{ id: "hold", label: "Hold" }],
    });

    const undo = opened.screen.getByRole("button", { name: "Undo", exact: true });
    await expect.element(undo).toBeVisible();
    await undo.click();

    await expect
      .element(opened.screen.getByText(/"Approve" on "Deploy API".*"Ship" on "Run CI"/u))
      .toBeVisible();
    await expect
      .element(rowOf(opened.screen, m1).getByRole("button", { name: /Deploy API/u }))
      .toHaveAttribute("aria-expanded", "true");
    await expect
      .element(rowOf(opened.screen, m2).getByRole("button", { name: /Run CI/u }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("toasts that nothing was sent when leaving the bundle before queued dictation finishes", async () => {
    const { m1, m2, m4, bundle } = makeCaseIds(34);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m4,
        title: "Solo update",
        agent: "Solo bot",
        body: "Just checking in.",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    let resolveTranscript!: (text: string) => void;
    env.setVoiceTranscript(
      new Promise<string>((resolve) => {
        resolveTranscript = resolve;
      }),
    );

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    await opened.screen.getByRole("button", { name: "Start voice input" }).click();
    await expect
      .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
      .toBeVisible();

    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
      .toBeVisible();

    resolveTranscript("Queued words");

    await expect.element(page.getByText("Nothing was sent")).toBeVisible();
    await expect
      .element(page.getByText(/left "Deploy checks" before dictation finished/u))
      .toBeVisible();
    expect(env.replyCalls()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Queued words");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Queued words");
    }, DRAFT_SAVE_WAIT);
  });

  it("notifies when a picked action is dropped on a two-to-one bundle collapse", async () => {
    const { m1, m2, bundle } = makeCaseIds(35);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        actions: [{ id: "approve", label: "Approve" }],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    const approve = rowOf(opened.screen, m1).getByRole("button", { name: "Approve", exact: true });
    await approve.click();
    await expect.element(approve).toHaveAttribute("aria-pressed", "true");

    env.closeMail(m2);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Deploy bot" }))
      .toBeVisible();
    await expect.element(page.getByText(/"Approve" wasn't kept/u)).toBeVisible();
  });

  it("splits shared words into row notes when another device edits or clears a row, and blocks send if a row lacks shared words", async () => {
    {
      const { m1, m2, bundle } = makeCaseIds(40);
      const deployBundle = bundle("Phone edits row", undefined);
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
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Go");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Go");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Go");
      }, DRAFT_SAVE_WAIT);

      env.draftElsewhere(m1, { text: "Stop", answers: {}, comments: [], files: [] });
      await rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }).click();

      await expect.element(composer, DRAFT_SAVE_WAIT).toHaveValue("");
      await expect
        .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
        .toHaveValue("Stop");
      await expect
        .element(rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }))
        .toHaveValue("Go");

      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      const sentM1 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m1)!;
      const sentM2 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m2)!;
      expect(sentM1.reply.text).toBe("Stop");
      expect(sentM1.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
      expect(sentM2.reply.text).toBe("Go");
    }

    {
      const { m1, m2, bundle } = makeCaseIds(41);
      const deployBundle = bundle("Phone clears row", undefined);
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
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Go");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Go");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Go");
      }, DRAFT_SAVE_WAIT);

      env.draftElsewhere(m1, { text: "", answers: {}, comments: [], files: [] });
      await rowOf(opened.screen, m1).getByRole("button", { name: "Yes", exact: true }).click();

      await expect.element(composer, DRAFT_SAVE_WAIT).toHaveValue("");
      expect(
        rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }).query(),
      ).toBeNull();
      await expect
        .element(rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }))
        .toHaveValue("Go");

      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      const sentM1 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m1)!;
      const sentM2 = env.replyCalls()[0]!.mails.find(({ mailId }) => mailId === m2)!;
      expect(sentM1.reply.text).toBe("");
      expect(sentM1.reply.answers).toEqual({ proceed: { picked: ["yes"] } });
      expect(sentM2.reply.text).toBe("Go");
    }

    {
      const { m1, m2, m3, bundle } = makeCaseIds(42);
      const deployBundle = bundle("Row joins while sending", undefined);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ]);

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(composer).toBeEnabled();
      await composer.fill("Go");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Go");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Go");
      }, DRAFT_SAVE_WAIT);

      const release = env.holdNextReply();
      env.setNextReplyBehavior("unreachable");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));

      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
          draft: {
            savedAt: "2026-12-26T10:03:10.000Z",
            reply: { text: "Separate note", answers: {}, comments: [], files: [] },
          },
        }),
      );
      await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
      await expect
        .element(rowOf(opened.screen, m3).getByRole("textbox", { name: "Note for Cache bot" }))
        .toHaveValue("Separate note");

      release();
      await expect
        .element(opened.screen.getByText("The mailbox machine can't be reached."))
        .toBeVisible();

      const composerThree = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
      await expect.element(composerThree).toHaveValue("Go");
      await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

      await expect
        .element(opened.screen.getByText('Nothing was sent: "Purge cache"'))
        .toBeVisible();
      await expect
        .element(opened.screen.getByText(/Row 3 doesn't have the shared reply/u))
        .toBeVisible();
      expect(env.replyCalls()).toHaveLength(1);
      await expect.element(composerThree).toHaveValue("");
      await expect
        .element(rowOf(opened.screen, m3).getByRole("button", { name: /Purge cache/u }))
        .toHaveAttribute("aria-expanded", "true");
    }
  });

  it("keeps a running dictation alive when returning to a bundle with a failing row", async () => {
    {
      const { m1, m2, m3, m4, bundle } = makeCaseIds(43);
      const deployBundle = bundle("Return while failed", undefined);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m4,
          title: "Solo update",
          agent: "Solo bot",
          body: "Just checking in.",
          queuedAt: "2026-12-26T10:00:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      let resolveTranscript!: (text: string) => void;
      env.setVoiceTranscript(
        new Promise<string>((resolve) => {
          resolveTranscript = resolve;
        }),
      );

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      await opened.screen.getByRole("button", { name: "Start voice input" }).click();
      await expect
        .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
        .toBeVisible();

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
        .toBeVisible();

      env.failGet(m3);
      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
        }),
      );

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m1 } });
      await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
      const retry = rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true });
      await expect.element(retry).toBeVisible();
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 3" }))
        .toBeDisabled();

      const stop = opened.screen.getByRole("button", { name: "Stop voice input" });
      await expect.element(stop).toBeVisible();
      await stop.click();
      resolveTranscript("Words while C failed");

      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Words while C failed");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Words while C failed");
      }, DRAFT_SAVE_WAIT);
      expect(env.mail(m3).detail.draft).toBeNull();

      env.allowGet(m3);
      await retry.click();
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
      await expect.element(composer).toBeEnabled();
      await expect.element(composer).toHaveValue("");
      await expect
        .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
        .toHaveValue("Words while C failed");
      await expect
        .element(rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }))
        .toHaveValue("Words while C failed");
    }

    {
      const { m1, m2, m3, m4, bundle } = makeCaseIds(44);
      const deployBundle = bundle("Adopt after retry", undefined);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m4,
          title: "Solo update",
          agent: "Solo bot",
          body: "Just checking in.",
          queuedAt: "2026-12-26T10:00:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      let resolveTranscript!: (text: string) => void;
      env.setVoiceTranscript(
        new Promise<string>((resolve) => {
          resolveTranscript = resolve;
        }),
      );

      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toBeEnabled();

      await opened.screen.getByRole("button", { name: "Start voice input" }).click();
      await expect
        .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
        .toBeVisible();

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
      await expect
        .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
        .toBeVisible();

      env.failGet(m3);
      env.addMail(
        makeStoredMail({
          id: m3,
          title: "Purge cache",
          agent: "Cache bot",
          body: "Cache ready.",
          queuedAt: "2026-12-26T10:03:00.000Z",
          bundle: deployBundle,
        }),
      );

      await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m1 } });
      await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
      const retry = rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true });
      await expect.element(retry).toBeVisible();
      await expect
        .element(opened.screen.getByRole("button", { name: "Stop voice input" }))
        .toBeVisible();

      env.allowGet(m3);
      await retry.click();
      const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
      await expect.element(composer).toBeEnabled();

      const stop = opened.screen.getByRole("button", { name: "Stop voice input" });
      await expect.element(stop).toBeVisible();
      await stop.click();
      resolveTranscript("Adopted after retry");

      await expect.element(composer).toHaveValue("Adopted after retry");
      await vi.waitFor(() => {
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Adopted after retry");
        expect(env.mail(m2).detail.draft?.reply.text).toBe("Adopted after retry");
        expect(env.mail(m3).detail.draft?.reply.text).toBe("Adopted after retry");
      }, DRAFT_SAVE_WAIT);
    }
  });

  it("hides a mail's panel page from bundle rows, shows the panel solo, and keeps panel fills out of bundle shared text", async () => {
    const { m1, m2, bundle } = makeCaseIds(45);
    const deployBundle = bundle("Deploy with panel", undefined);
    const panelHash = MailFileHash.make("1".repeat(64));
    const notesHash = MailFileHash.make("2".repeat(64));
    const panelFile: MailFileView = {
      name: "panel.html",
      mimeType: "text/html",
      bytes: 420,
      sha256: panelHash,
      state: "here",
      page: { title: "Pick target", height: 160 },
    };
    const notesFile: MailFileView = {
      name: "notes.txt",
      mimeType: "text/plain",
      bytes: 64,
      sha256: notesHash,
      state: "here",
    };

    const panelResponse = await fetch("/__test-panel/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        html: injectHtmlRenderBootstrap(
          `<button type="button" onclick="window.t3Fill('Run on staging')">Pick staging</button>`,
          { composerPanel: true },
        ),
        csp: `${COMPOSER_PANEL_META_CSP}; sandbox allow-scripts`,
      }),
    });
    const { url: panelUrl } = (await panelResponse.json()) as { url: string };

    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "Choose the target environment.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        files: [panelFile, notesFile],
        panel: { title: "Pick target", height: 160, seq: 1, page: { file: "panel.html" } },
      }),
    ]);
    env.setAssetUrl(panelHash, new URL(panelUrl, window.location.origin).pathname);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const soloComposer = opened.screen.getByRole("textbox", { name: "Reply to Deploy bot" });
    await expect.element(soloComposer).toBeVisible();
    await expect.element(opened.screen.getByText("notes.txt")).toBeVisible();
    expect(opened.screen.getByLabelText("Download panel.html").query()).toBeNull();

    await (await openPanel("Pick target")).getByRole("button", { name: "Pick staging" }).click();
    await expect.element(soloComposer).toHaveValue("Run on staging");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Run on staging");
    }, DRAFT_SAVE_WAIT);

    env.addMail(
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI is ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("approve", "Approve CI run?")],
      }),
    );

    const bundleComposer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(bundleComposer).toBeEnabled();
    expect(document.querySelector("[data-composer-panel]")).toBeNull();
    expect(document.querySelector('iframe[title="Pick target"]')).toBeNull();
    await expect.element(bundleComposer).toHaveValue("");
    await expect
      .element(rowOf(opened.screen, m1).getByRole("textbox", { name: "Note for Deploy bot" }))
      .toHaveValue("Run on staging");
    expect(
      rowOf(opened.screen, m2).getByRole("textbox", { name: "Note for CI watcher" }).query(),
    ).toBeNull();

    await rowOf(opened.screen, m1)
      .getByRole("button", { name: /Deploy API/ })
      .click();
    await expect.element(rowOf(opened.screen, m1).getByText("notes.txt")).toBeVisible();
    await expect
      .element(rowOf(opened.screen, m1).getByLabelText("Download notes.txt"))
      .toBeVisible();
    expect(rowOf(opened.screen, m1).getByText("panel.html").query()).toBeNull();
    expect(rowOf(opened.screen, m1).getByText("Pick target").query()).toBeNull();
    expect(rowOf(opened.screen, m1).getByLabelText("Download panel.html").query()).toBeNull();

    window.postMessage(
      {
        jsonrpc: "2.0",
        method: "t3/notifications/composer-fill",
        params: { text: "Leaked panel fill" },
      },
      "*",
    );
    await rowOf(opened.screen, m2).getByRole("button", { name: "Yes", exact: true }).click();
    await expect.element(bundleComposer).toHaveValue("");

    await opened.screen.getByRole("button", { name: "Send" }).click();
    await vi.waitFor(() => {
      expect(env.replyCalls()).toHaveLength(1);
    }, DRAFT_SAVE_WAIT);
    const sent = env.replyCalls()[0]!.mails;
    const sent1 = sent.find(({ mailId }) => mailId === m1);
    const sent2 = sent.find(({ mailId }) => mailId === m2);
    expect(sent1?.reply.text).toBe("Run on staging");
    expect(sent2?.reply.text).toBe("");
    expect(sent2?.reply.answers).toEqual({ approve: { picked: ["yes"] } });
  });

  it("stays on the bundle when the lead leaves with two or more open mails, keeps typed words, and replaces history so Back returns to the prior page", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(49);
    const deployBundle = bundle("Lead leaves 3 to 2", undefined);
    using env = controller.start([
      makeStoredMail({
        id: m4,
        title: "Solo update",
        agent: "Solo bot",
        body: "Just checking in.",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m3,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m4}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
      .toBeVisible();

    await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m1 } });
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Keep going without A");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Keep going without A");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Keep going without A");
      expect(env.mail(m3).detail.draft?.reply.text).toBe("Keep going without A");
    }, DRAFT_SAVE_WAIT);

    env.closeMail(m1);

    const remainingComposer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(remainingComposer).toBeVisible();
    await expect.element(remainingComposer).toHaveValue("Keep going without A");
    await expect.element(opened.screen.getByText("Run CI")).toBeVisible();
    await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
    expect(opened.screen.getByText("Deploy API").query()).toBeNull();
    await vi.waitFor(() => {
      expect(opened.router.state.location.pathname).toBe(`/mailbox/${m2}`);
    });

    opened.router.history.back();
    await vi.waitFor(() => {
      expect(opened.router.state.location.pathname).toBe(`/mailbox/${m4}`);
    });
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
      .toBeVisible();
  });

  it("moves to the remaining mail when the lead leaves a two-mail bundle, keeps typed words, and replaces history so Back returns to the prior page", async () => {
    const { m1, m2, m4, bundle } = makeCaseIds(47);
    const deployBundle = bundle("Lead leaves 2 to 1", undefined);
    using env = controller.start([
      makeStoredMail({
        id: m4,
        title: "Solo update",
        agent: "Solo bot",
        body: "Just checking in.",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m4}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
      .toBeVisible();

    await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m1 } });
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Carry this to B");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Carry this to B");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Carry this to B");
    }, DRAFT_SAVE_WAIT);

    env.closeMail(m1);

    const singleComposer = opened.screen.getByRole("textbox", { name: "Reply to CI watcher" });
    await expect.element(singleComposer).toBeVisible();
    await expect.element(singleComposer).toHaveValue("Carry this to B");
    await expect.element(opened.screen.getByRole("heading", { name: "Run CI" })).toBeVisible();
    await vi.waitFor(() => {
      expect(opened.router.state.location.pathname).toBe(`/mailbox/${m2}`);
    });

    opened.router.history.back();
    await vi.waitFor(() => {
      expect(opened.router.state.location.pathname).toBe(`/mailbox/${m4}`);
    });
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
      .toBeVisible();
  });

  it("offers Copy for unsaved shared words whenever an open row never got them, including when leaving a multi-row bundle", async () => {
    const { m1, m2, m3, m4, bundle } = makeCaseIds(48);
    const deployBundle = bundle("Unloaded row copy", undefined);
    using env = controller.start([
      makeStoredMail({
        id: m4,
        title: "Solo update",
        agent: "Solo bot",
        body: "Just checking in.",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    env.failGet(m3);
    env.addMail(
      makeStoredMail({
        id: m3,
        title: "Purge cache",
        agent: "Cache bot",
        body: "Cache ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
      }),
    );
    await expect.element(opened.screen.getByText("Purge cache")).toBeVisible();
    await expect
      .element(rowOf(opened.screen, m3).getByRole("button", { name: "Retry", exact: true }))
      .toBeVisible();

    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 3" });
    await composer.fill("Hold off until cache loads");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Hold off until cache loads");
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Hold off until cache loads");
    }, DRAFT_SAVE_WAIT);
    expect(env.mail(m3).detail.draft).toBeNull();

    env.closeMail(m1);
    const remainingComposer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(remainingComposer).toBeVisible();
    await expect.element(remainingComposer).toHaveValue("Hold off until cache loads");
    await vi.waitFor(() => {
      expect(opened.router.state.location.pathname).toBe(`/mailbox/${m2}`);
    });

    await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to Solo bot" }))
      .toBeVisible();

    const notifications = page.getByLabelText("Notifications");
    await expect.element(notifications.getByText(/Couldn't keep shared reply/u)).toBeVisible();
    await expect.element(notifications.getByText("Hold off until cache loads")).toBeVisible();
    await expect
      .element(notifications.getByRole("button", { name: "Copy", exact: true }))
      .toBeVisible();
  });

  it("scrolls the blocked send banner into view in a long bundle and exposes it in a live alert region for screen readers", async () => {
    const deployBundle: MailBundle = {
      id: "deploy-checks-49",
      title: "Long deploy checks",
    };
    const longMails = Array.from({ length: 12 }, (_, index) => {
      const id = MailId.make(
        `49${String(index + 1).padStart(2, "0")}1111-1111-4111-8111-111111111111`,
      );
      return makeStoredMail({
        id,
        title: index === 1 ? "Run CI" : `Check service ${index + 1}`,
        agent: index === 1 ? "CI watcher" : `Bot ${index + 1}`,
        body: Array.from(
          { length: 14 },
          (__, line) => `Detail line ${line + 1} for row ${index + 1}.`,
        ).join("\n\n"),
        queuedAt: `2026-12-26T10:${String(index + 1).padStart(2, "0")}:00.000Z`,
        bundle: deployBundle,
        questions: [yesNoQuestion(`proceed-${index + 1}`, `Proceed with check ${index + 1}?`)],
      });
    });
    const m1 = longMails[0]!.detail.id;
    const m2 = longMails[1]!.detail.id;
    using env = controller.start(longMails);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 12" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Ship all twelve");

    await rowOf(opened.screen, m1)
      .getByRole("button", { name: /Proceed with check 1\?/u })
      .click();
    await expect.element(opened.screen.getByText("Detail line 14 for row 1.")).toBeVisible();

    const article = opened.screen.container.querySelector("article")!;
    const liveRegion = article.querySelector<HTMLElement>('[role="alert"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.getAttribute("aria-atomic")).toBe("true");

    let scrollContainer: HTMLElement | null = article.parentElement;
    while (
      scrollContainer !== null &&
      scrollContainer.scrollHeight <= scrollContainer.clientHeight
    ) {
      scrollContainer = scrollContainer.parentElement;
    }
    expect(scrollContainer).not.toBeNull();

    const scrollToBottom = () => {
      scrollContainer!.scrollTop = scrollContainer!.scrollHeight;
      expect(scrollContainer!.scrollTop).toBeGreaterThan(200);
      expect(liveRegion!.getBoundingClientRect().bottom).toBeLessThan(
        scrollContainer!.getBoundingClientRect().top,
      );
    };

    const expectAlertInView = async () => {
      await vi.waitFor(() => {
        const containerRect = scrollContainer!.getBoundingClientRect();
        const alertRect = liveRegion!.getBoundingClientRect();
        expect(alertRect.height).toBeGreaterThan(0);
        expect(alertRect.top).toBeGreaterThanOrEqual(containerRect.top - 2);
        expect(alertRect.bottom).toBeLessThanOrEqual(containerRect.bottom + 2);
      });
    };

    scrollToBottom();
    env.failNextReplyRefused(m2, "Waiting on staging lock");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await expect
      .element(page.elementLocator(liveRegion!).getByText('Nothing was sent: "Run CI"'))
      .toBeVisible();
    await expectAlertInView();
    const firstAlertNode = liveRegion!.querySelector('[data-slot="alert"]');
    expect(firstAlertNode).not.toBeNull();

    scrollToBottom();
    env.failNextReplyRefused(m2, "Waiting on staging lock");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();

    await expectAlertInView();
    const secondAlertNode = liveRegion!.querySelector('[data-slot="alert"]');
    expect(secondAlertNode).not.toBeNull();
    expect(secondAlertNode).not.toBe(firstAlertNode);
  });

  const typedQuestion = (id: string, question: string): OpenMailQuestion => ({
    ...yesNoQuestion(id, question),
    allowCustomAnswer: true,
  });
  const speak = (env: { setVoiceTranscript: (transcript: Promise<string>) => void }) => {
    const { promise, resolve } = Promise.withResolvers<string>();
    env.setVoiceTranscript(promise);
    return resolve;
  };

  it("writes each spoken answer into its own question and sends once the last one is written out", async () => {
    const { m1 } = makeCaseIds(50);
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Release plan",
        agent: "Release bot",
        body: "Three things.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        questions: [
          typedQuestion("when", "When do we ship?"),
          typedQuestion("who", "Who tells support?"),
          yesNoQuestion("notes", "Publish the notes?"),
        ],
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const answerTo = (question: string) =>
      screen.getByRole("textbox", { name: `Your answer to "${question}"` });
    const mic = (question: string) =>
      screen.getByRole("button", { name: `Start voice input: ${question}` });
    const stop = (question: string) =>
      screen.getByRole("button", { name: `Stop voice input: ${question}` });

    await expect.element(mic("When do we ship?")).toBeVisible();
    await expect.element(mic("Who tells support?")).toBeVisible();
    expect(mic("Publish the notes?").query()).toBeNull();

    const finishFirst = speak(env);
    await mic("When do we ship?").click();
    await expect.element(stop("When do we ship?")).toBeVisible();

    await answerTo("Who tells support?").click();
    await userEvent.keyboard("{ControlOrMeta>}{Shift>}d{/Shift}{/ControlOrMeta}");
    await expect.element(stop("When do we ship?")).not.toBeInTheDocument();
    finishFirst("On Monday");
    await expect.element(answerTo("When do we ship?")).toHaveValue("On Monday");
    await expect.element(stop("Who tells support?")).toBeVisible();
    await expect.element(answerTo("Who tells support?")).toHaveValue("");

    const finishSecond = speak(env);
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(stop("Who tells support?")).not.toBeInTheDocument();
    expect(env.replyCalls()).toHaveLength(0);

    finishSecond("Mara does");
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    const { reply } = env.replyCalls()[0]!.mails[0]!;
    expect(reply.answers).toEqual({
      when: { typed: "On Monday" },
      who: { typed: "Mara does" },
    });
    expect(reply.text).toBe("");
  });

  type Env = ReturnType<typeof controller.start>;

  it.each<{
    readonly how: string;
    readonly mic: string;
    readonly sends?: true;
    readonly typed?: string;
    readonly putsOff?: true;
    readonly meanwhile?: (env: Env, mailId: MailId) => void;
    readonly draft: Partial<Pick<MailReply, "text" | "answers">> | null;
    readonly notice?: string;
  }>([
    {
      how: "an answer, left while recording",
      mic: "Start voice input: When do we ship?",
      draft: { text: "", answers: { when: { typed: "On Monday" } } },
    },
    {
      how: "an answer, left after pressing Send",
      mic: "Start voice input: When do we ship?",
      sends: true,
      draft: { text: "", answers: { when: { typed: "On Monday" } } },
      notice: "Nothing was sent",
    },
    {
      how: "an answer to a question the agent has replaced",
      mic: "Start voice input: When do we ship?",
      meanwhile: (env, mailId) =>
        env.appendAgentMessage(mailId, {
          body: "Something else now.",
          questions: [typedQuestion("where", "Where do we ship?")],
        }),
      draft: { text: "On Monday", answers: {} },
    },
    {
      how: "an answer, put off while recording",
      mic: "Start voice input: When do we ship?",
      putsOff: true,
      draft: { text: "", answers: { when: { typed: "On Monday" } } },
    },
    {
      how: "the reply, put off while recording",
      mic: "Start voice input",
      putsOff: true,
      draft: { text: "On Monday", answers: {} },
    },
    {
      how: "an answer begun by typing, to a question the agent has replaced",
      mic: "Start voice input: When do we ship?",
      typed: "Maybe",
      meanwhile: (env, mailId) =>
        env.appendAgentMessage(mailId, {
          body: "Something else now.",
          questions: [typedQuestion("where", "Where do we ship?")],
        }),
      draft: { text: "Maybe On Monday" },
    },
    {
      how: "an answer to a mail that was withdrawn",
      mic: "Start voice input: When do we ship?",
      meanwhile: (env, mailId) => env.closeMail(mailId),
      draft: null,
      notice: `"Release plan" can't be answered any more`,
    },
    {
      how: "the reply",
      mic: "Start voice input",
      draft: { text: "On Monday", answers: {} },
    },
  ])(
    "keeps the words of $how",
    async ({ mic, sends, typed, putsOff, meanwhile, draft, notice }) => {
      const { innerWidth, innerHeight } = window;
      await page.viewport(1280, 800);
      await using _desktop = {
        [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
      };
      const { m1, m4 } = makeCaseIds(51);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Release plan",
          agent: "Release bot",
          body: "One thing.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [typedQuestion("when", "When do we ship?")],
        }),
        makeStoredMail({
          id: m4,
          title: "Solo update",
          agent: "Solo bot",
          body: "Just checking in.",
          queuedAt: "2026-12-26T10:00:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      const finish = speak(env);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;

      if (typed !== undefined) {
        await screen
          .getByRole("textbox", { name: 'Your answer to "When do we ship?"' })
          .fill(typed);
      }
      await screen.getByRole("button", { name: mic, exact: true }).click();
      await expect
        .element(screen.getByRole("button", { name: /^Stop voice input/u }))
        .toBeVisible();
      if (sends) await screen.getByRole("button", { name: "Send", exact: true }).click();
      if (putsOff) {
        await screen.getByRole("button", { name: "Put off" }).click();
        await page.getByRole("menuitem", { name: /In 1 hour/u }).click();
      } else {
        await opened.router.navigate({ to: "/mailbox/$mailId", params: { mailId: m4 } });
      }
      const soloReply = screen.getByRole("textbox", { name: "Reply to Solo bot" });
      await expect.element(soloReply).toBeVisible();
      meanwhile?.(env, m1);
      await vi.waitFor(() =>
        expect(readLoadedMail({ environmentId: ENV_ID, mailId: m1 })?.revision).toBe(
          env.mail(m1).revision,
        ),
      );
      finish("On Monday");

      if (notice !== undefined) await expect.element(page.getByText(notice)).toBeVisible();
      if (draft === null) {
        await expect.element(page.getByText("On Monday")).toBeVisible();
        expect(env.mail(m1).detail.draft).toBeNull();
      } else {
        await vi.waitFor(
          () => expect(env.mail(m1).detail.draft?.reply).toMatchObject(draft),
          DRAFT_SAVE_WAIT,
        );
      }
      await expect.element(soloReply).toHaveValue("");
      expect(env.mail(m4).detail.draft).toBeNull();
      expect(env.replyCalls()).toHaveLength(0);
    },
  );

  const twoSpokenQuestions = (
    env: Env,
    { screen }: Awaited<ReturnType<typeof openBundleScreen>>,
  ) => ({
    first: screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' }),
    second: screen.getByRole("textbox", { name: 'Your answer to "Who tells support?"' }),
    recordFirst: async () => {
      const finish = speak(env);
      await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
        .toBeVisible();
      return finish;
    },
    failFirst: async () => {
      const failing = Promise.reject(new Error("offline"));
      failing.catch(() => undefined);
      env.setVoiceTranscript(failing);
      await screen.getByRole("button", { name: "Stop voice input: When do we ship?" }).click();
      await expect.element(screen.getByRole("button", { name: /^Retry/u })).toBeVisible();
    },
    pickYesForFirst: () =>
      screen
        .getByRole("group", { name: "When do we ship?" })
        .getByRole("button", { name: "Yes", exact: true })
        .click(),
    startSecond: () =>
      screen.getByRole("button", { name: "Start voice input: Who tells support?" }).click(),
    stopSecond: screen.getByRole("button", { name: "Stop voice input: Who tells support?" }),
    send: () => screen.getByRole("button", { name: "Send", exact: true }).click(),
  });
  const startWithTwoQuestions = (
    caseId: number,
    combined: ReadonlyArray<MailCombinedAnswer> = [],
  ) => {
    const { m1 } = makeCaseIds(caseId);
    const env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Release plan",
        agent: "Release bot",
        body: "Two things.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        questions: [
          typedQuestion("when", "When do we ship?"),
          typedQuestion("who", "Who tells support?"),
        ],
        combined,
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    return { env, path: `/mailbox/${m1}` };
  };

  it.each([
    { caseId: 77, outcome: "sent", flip: false },
    { caseId: 78, outcome: "sent", flip: true },
    { caseId: 79, outcome: "withdrawn", flip: true },
    { caseId: 80, outcome: "retried after signing failed", flip: true },
  ])(
    "keeps the choice when a Send waiting for dictation is $outcome (flip $flip)",
    async ({ caseId, outcome, flip }) => {
      const { m1 } = makeCaseIds(caseId);
      const started = startWithTwoQuestions(caseId);
      using env = started.env;
      const retry = outcome === "retried after signing failed";
      if (retry) env.signing.failOn(1, "Key locked");
      const mail = env.mail(m1);
      mail.detail = { ...mail.detail, supportsReplyKind: true };
      const draft = { text: "", answers: { who: { picked: ["yes"] } }, comments: [], files: [] };
      env.draftElsewhere(m1, draft);
      using _microphone = stubMicrophone();
      await using opened = await openBundleScreen(started.path);
      const { screen } = opened;
      const { first, recordFirst, send } = twoSpokenQuestions(env, opened);
      if (flip) await screen.getByRole("button", { name: "Leaves when sent" }).click();
      const finish = await recordFirst();
      const choice = screen.getByRole("button", { name: flip ? "Stays open" : "Leaves when sent" });
      await expect.element(choice).toBeVisible();
      await send();
      await expect
        .element(screen.getByRole("button", { name: "Sending", exact: true }))
        .toBeDisabled();
      if (outcome === "withdrawn") {
        env.draftElsewhere(m1, { ...draft, text: "From the phone" }, { bumpRevision: true });
        await expect
          .element(page.getByText("Your answer changed on another device, so it wasn't sent."))
          .toBeVisible();
        await expect.element(choice).toBeVisible();
      }
      finish("Monday");
      if (retry) {
        await expect.element(screen.getByText(/Key locked/)).toBeVisible();
        expect(env.replyCalls()).toHaveLength(0);
        await screen.getByRole("button", { name: "Try again", exact: true }).click();
      }
      if (outcome === "withdrawn") {
        await expect.element(first).toHaveValue("Monday");
        expect(env.replyCalls()).toHaveLength(0);
        await expect.element(choice).toBeVisible();
        await send();
      }
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]).toMatchObject({
        kind: flip ? { is: "chat", by: "user" } : { is: "answer", by: "t3" },
        reply: {
          text: outcome === "withdrawn" ? "From the phone" : "",
          answers: { who: { picked: ["yes"] }, when: { typed: "Monday" } },
        },
      });
      if (flip) expect(env.signing.calls.at(-1)?.text).toContain("Kind: chat");
    },
  );

  it("holds the next answer and Send until a failed recording is retried", async () => {
    const started = startWithTwoQuestions(53);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const { first, second, recordFirst, failFirst, startSecond, stopSecond, send } =
      twoSpokenQuestions(env, opened);
    await second.fill("Mara does");

    await recordFirst();
    await failFirst();
    const retry = opened.screen.getByRole("button", { name: /^Retry/u });

    await startSecond();
    await expect.element(first).toHaveFocus();
    await expect.element(retry).toBeVisible();
    expect(stopSecond.query()).toBeNull();

    await second.click();
    await send();
    await expect.element(first).toHaveFocus();
    expect(env.replyCalls()).toHaveLength(0);

    speak(env)("On Monday");
    await retry.click();
    await expect.element(first).toHaveValue("On Monday");
    await send();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({
      when: { typed: "On Monday" },
      who: { typed: "Mara does" },
    });
  });

  it.each<{
    readonly how: string;
    readonly giveUp: (
      questions: ReturnType<typeof twoSpokenQuestions>,
      opened: Awaited<ReturnType<typeof openBundleScreen>>,
    ) => Promise<void>;
    readonly answers: MailReply["answers"];
  }>([
    {
      how: "dismissing it",
      giveUp: (_, { screen }) => screen.getByRole("button", { name: "Discard recording" }).click(),
      answers: { who: { typed: "Mara does" } },
    },
  ])("gives a failed recording up on $how, and Send goes", async ({ giveUp, answers }) => {
    const started = startWithTwoQuestions(57);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const questions = twoSpokenQuestions(env, opened);
    await questions.second.fill("Mara does");
    await questions.recordFirst();
    await questions.failFirst();

    await giveUp(questions, opened);
    await expect
      .element(opened.screen.getByRole("button", { name: /^Retry/u }))
      .not.toBeInTheDocument();
    await questions.send();

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual(answers);
  });

  it("sends the option picked while its question was being written out when that fails", async () => {
    const started = startWithTwoQuestions(58);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const { recordFirst, pickYesForFirst, send } = twoSpokenQuestions(env, opened);
    const transcript = Promise.withResolvers<string>();
    void transcript.promise.catch(() => undefined);

    await recordFirst();
    env.setVoiceTranscript(transcript.promise);
    await pickYesForFirst();
    await send();
    transcript.reject(new Error("offline"));

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({ when: { picked: ["yes"] } });
    await expect
      .element(page.getByText("Option kept. Retry to get your words, or dismiss to discard."))
      .toBeVisible();
    await page.getByRole("button", { name: "Discard recording" }).click();
    await expect
      .element(page.getByText("Option kept. Retry to get your words, or dismiss to discard."))
      .not.toBeInTheDocument();
  });

  it("shows the words a combined answer replaces in a single mail", async () => {
    const started = startWithTwoQuestions(59, [
      { label: "Yes to both", answers: { when: "yes", who: "yes" } },
    ]);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const finish = await twoSpokenQuestions(env, opened).recordFirst();

    await opened.screen.getByRole("button", { name: "Yes to both" }).click();
    finish("On Monday");

    await expect
      .element(page.getByText("You picked an option, so these words weren't used"))
      .toBeVisible();
    await expect.element(page.getByText("On Monday")).toBeVisible();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply).toMatchObject({
      text: "",
      answers: { when: { picked: ["yes"] }, who: { picked: ["yes"] } },
    });
  });

  it("keeps an option picked while its question is being written out and shows the unused words", async () => {
    const started = startWithTwoQuestions(54);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const { first, recordFirst, send } = twoSpokenQuestions(env, opened);

    const finish = await recordFirst();
    const pick = opened.screen
      .getByRole("group", { name: "When do we ship?" })
      .getByRole("button", { name: "Yes", exact: true });
    await pick.click();
    finish("On Monday");

    await expect
      .element(page.getByText("You picked an option, so these words weren't used"))
      .toBeVisible();
    await expect.element(page.getByText("On Monday")).toBeVisible();
    await expect.element(pick).toHaveAttribute("aria-pressed", "true");
    await expect.element(first).toHaveValue("");
    await send();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply).toMatchObject({
      text: "",
      answers: { when: { picked: ["yes"] } },
    });
  });

  it("writes a spoken answer out while the keyboard stays in a page", async () => {
    const started = startWithTwoQuestions(60);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const { first, recordFirst } = twoSpokenQuestions(env, opened);
    typingPlace(window);

    const finish = await recordFirst();
    await opened.screen.getByRole("button", { name: "Stop voice input: When do we ship?" }).click();
    const frame = opened.screen.container.appendChild(document.createElement("iframe"));
    frame.focus();
    using _timers = fakeTimers();
    finish("On Monday");

    await vi.waitFor(() => expect(first.element()).toHaveValue("On Monday"));
    vi.advanceTimersToNextFrame();
    expect(document.activeElement).toBe(frame);
  });

  it("cancels the recording that waits on Escape and still writes out the one before it", async () => {
    const started = startWithTwoQuestions(55);
    using env = started.env;
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(started.path);
    const { first, second, recordFirst, startSecond, stopSecond } = twoSpokenQuestions(env, opened);

    const finish = await recordFirst();
    await startSecond();
    await expect
      .element(opened.screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    finish("On Monday");

    await expect.element(first).toHaveValue("On Monday");
    await expect
      .element(opened.screen.getByRole("button", { name: "Start voice input: Who tells support?" }))
      .toBeVisible();
    expect(stopSecond.query()).toBeNull();
    await expect.element(second).toHaveValue("");
  });

  it("keeps the shared reply in every mail of a bundle put off while recording", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(1280, 800);
    await using _desktop = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
    const { m1, m2, m4, bundle } = makeCaseIds(56);
    const deployBundle = bundle();
    const inBundle = (id: MailId, title: string) =>
      makeStoredMail({
        id,
        title,
        agent: "Deploy bot",
        body: "Ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [yesNoQuestion("proceed", `${title}?`)],
      });
    using env = controller.start([
      inBundle(m1, "Deploy API"),
      inBundle(m2, "Run CI"),
      makeStoredMail({
        id: m4,
        title: "Solo update",
        agent: "Solo bot",
        body: "Just checking in.",
        queuedAt: "2026-12-26T10:00:00.000Z",
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    const finish = speak(env);
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    await expect.element(screen.getByRole("textbox", { name: "Reply to all 2" })).toBeEnabled();
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
      .toBeVisible();

    await screen.getByRole("button", { name: "Put off" }).click();
    await page.getByRole("menuitem", { name: /In 1 hour/u }).click();
    await expect.element(screen.getByRole("textbox", { name: "Reply to Solo bot" })).toBeVisible();
    finish("Go ahead");

    await vi.waitFor(() => {
      for (const id of [m1, m2]) {
        expect(env.mail(id).detail.draft?.reply).toMatchObject({ text: "Go ahead" });
      }
    }, DRAFT_SAVE_WAIT);
    expect(env.mail(m4).detail.draft).toBeNull();
  });

  it("keeps a spoken answer in its bundle row apart from the shared reply", async () => {
    const { m1, m2, bundle } = makeCaseIds(52);
    const deployBundle = bundle();
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [typedQuestion("when", "When do we ship?")],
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
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const shared = screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(shared).toBeEnabled();

    const finishAnswer = speak(env);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    finishAnswer("On Monday");
    await expect
      .element(screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' }))
      .toHaveValue("On Monday");
    await expect.element(shared).toHaveValue("");

    const finishShared = speak(env);
    await screen.getByRole("button", { name: "Stop voice input", exact: true }).click();
    finishShared("Go ahead");
    await expect.element(shared).toHaveValue("Go ahead");
    await vi.waitFor(() => {
      expect(env.mail(m1).detail.draft?.reply).toMatchObject({
        text: "Go ahead",
        answers: { when: { typed: "On Monday" } },
      });
      expect(env.mail(m2).detail.draft?.reply).toMatchObject({ text: "Go ahead", answers: {} });
    }, DRAFT_SAVE_WAIT);
  });

  it("keeps a bundle retry unclear with the same messageIds when the retry hits a storage error after arrival", async () => {
    const { m1, m2, bundle } = makeCaseIds(53);
    const deployBundle = bundle("Storage retry", undefined);
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI watcher",
        body: "CI ready.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        bundle: deployBundle,
      }),
    ]);

    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const composer = opened.screen.getByRole("textbox", { name: "Reply to all 2" });
    await expect.element(composer).toBeEnabled();
    await composer.fill("Ship both");

    env.setNextReplyBehavior("cut_after_rpc");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    const firstIds = env.replyCalls()[0]!.mails.map(({ messageId }) => messageId);
    await expect.element(page.getByText("Lost the connection while sending").first()).toBeVisible();
    await expect.element(page.getByText(/Nothing was sent/u)).not.toBeInTheDocument();
    expect(window.localStorage.getItem("t3code:mail-unclear-sends:v2")).not.toBeNull();
    expect(env.mail(m1).detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);
    expect(env.mail(m2).detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);

    env.setNextReplyBehavior("storage_error");
    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
    expect(env.replyCalls()[1]!.mails.map(({ messageId }) => messageId)).toEqual(firstIds);
    await expect.element(page.getByText("Lost the connection while sending").first()).toBeVisible();
    await expect.element(page.getByText(/Nothing was sent/u)).not.toBeInTheDocument();
    await expect.element(composer).toHaveValue("Ship both");
    expect(window.localStorage.getItem("t3code:mail-unclear-sends:v2")).not.toBeNull();

    await opened.screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(3));
    expect(env.replyCalls()[2]!.mails.map(({ messageId }) => messageId)).toEqual(firstIds);
    await vi.waitFor(() =>
      expect(window.localStorage.getItem("t3code:mail-unclear-sends:v2")).toBeNull(),
    );
    expect(env.mail(m1).detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);
    expect(env.mail(m2).detail.messages.filter((msg) => msg.by === "user")).toHaveLength(1);
  });

  it("freezes mail controls and snapshots what sends while Send waits for dictation, and unfreezes on cancel, failure, hang, or disconnect", async () => {
    const { m1 } = makeCaseIds(61);
    const attachedFile: MailFile = {
      sha256: MailFileHash.make("a".repeat(64)),
      name: "plan.txt",
      mimeType: "text/plain",
      bytes: 12,
    };
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Release freeze",
        agent: "Release bot",
        body: "Review this plan.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        questions: [
          typedQuestion("when", "When do we ship?"),
          yesNoQuestion("notes", "Publish the notes?"),
        ],
        actions: [{ id: "approve", label: "Approve" }],
        draft: {
          savedAt: "2026-12-26T10:01:10.000Z",
          reply: {
            text: "Initial note",
            answers: { notes: { picked: ["no"] } },
            comments: [
              {
                id: "c-1",
                seq: 1,
                on: {
                  what: "text",
                  file: null,
                  quote: "Review this plan.",
                  start: 0,
                  end: 17,
                  prefix: "",
                  suffix: "",
                },
                text: "Looks good",
              },
            ],
            files: [attachedFile],
          },
        },
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const whenInput = screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' });
    const composer = screen.getByRole("textbox", { name: "Reply to Release bot" });
    const approveChip = screen.getByRole("button", { name: "Approve", exact: true });
    const putOff = screen.getByRole("button", { name: "Put off" });
    const notesYes = screen
      .getByRole("group", { name: "Publish the notes?" })
      .getByRole("button", { name: "Yes", exact: true });

    const finishCancel = speak(env);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();

    await expect.element(notesYes).toBeDisabled();
    await expect.element(whenInput).toBeDisabled();
    await expect.element(composer).toBeDisabled();
    await expect.element(approveChip).toBeDisabled();
    await expect.element(putOff).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Attach files" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Remove plan.txt" }).query()).toBeNull();
    expect(screen.getByRole("button", { name: "Clear", exact: true }).query()).toBeNull();

    await userEvent.keyboard("{Escape}");
    await expect.element(notesYes).toBeEnabled();
    await expect.element(composer).toBeEnabled();
    await expect.element(approveChip).toBeEnabled();
    await expect.element(putOff).not.toHaveAttribute("aria-disabled", "true");
    finishCancel("Cancelled words");
    expect(env.replyCalls()).toHaveLength(0);

    const failing = Promise.withResolvers<string>();
    void failing.promise.catch(() => undefined);
    env.setVoiceTranscript(failing.promise);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(notesYes).toBeDisabled();
    failing.reject(new Error("offline"));
    await expect.element(notesYes).toBeEnabled();
    await expect.element(composer).toBeEnabled();
    expect(env.replyCalls()).toHaveLength(0);
    await screen
      .getByRole("button", { name: /Discard recording|Dismiss voice input error/u })
      .click();

    {
      using _timers = fakeTimers();
      const hanging = new Promise<string>(() => {});
      env.setVoiceTranscript(hanging);
      await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
        .toBeVisible();
      await screen.getByRole("button", { name: "Send", exact: true }).click();
      await expect.element(notesYes).toBeDisabled();
      await vi.advanceTimersByTimeAsync(120_000);
      await expect.element(notesYes).toBeEnabled();
      await expect.element(composer).toBeEnabled();
      expect(env.replyCalls()).toHaveLength(0);
    }
    await screen
      .getByRole("button", { name: /Discard recording|Dismiss voice input error/u })
      .click();

    const finishDisconnect = new Promise<string>(() => {});
    env.setVoiceTranscript(finishDisconnect);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(notesYes).toBeDisabled();
    env.disconnect("offline");
    await expect.element(notesYes).toBeEnabled();
    await expect.element(composer).toBeEnabled();
    expect(env.replyCalls()).toHaveLength(0);
    env.reconnect();
    await expect.element(composer).toBeEnabled();
    const dismissAfterDisconnect = screen
      .getByRole("button", { name: /Discard recording|Dismiss voice input error/u })
      .query();
    if (dismissAfterDisconnect !== null) {
      await screen
        .getByRole("button", { name: /Discard recording|Dismiss voice input error/u })
        .click();
    }

    const finishSend = speak(env);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect.element(notesYes).toBeDisabled();

    changeMailDraft({ environmentId: ENV_ID, mailId: m1 }, (before) => ({
      ...before,
      text: "Mutated after click",
      answers: { ...before.answers, notes: { picked: ["yes"] } },
      comments: [],
      files: [],
    }));
    finishSend("On Monday");

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply).toEqual({
      text: "Initial note",
      answers: {
        notes: { picked: ["no"] },
        when: { typed: "On Monday" },
      },
      comments: [
        {
          id: "c-1",
          seq: 1,
          on: {
            what: "text",
            file: null,
            quote: "Review this plan.",
            start: 0,
            end: 17,
            prefix: "",
            suffix: "",
          },
          text: "Looks good",
        },
      ],
      files: [attachedFile],
    });
  });

  it("freezes bundle rows, chips, files, and Put off while Send waits for dictation and sends only the click snapshot plus spoken words", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(62);
    const deployBundle = bundle("Bundle freeze");
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "Deploy bot",
        body: "API ready.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        bundle: deployBundle,
        questions: [typedQuestion("when", "When do we ship?")],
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
        title: "Release notes",
        agent: "Notes bot",
        body: "Notes ready.",
        queuedAt: "2026-12-26T10:03:00.000Z",
        bundle: deployBundle,
        actions: [{ id: "approve", label: "Approve" }],
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const shared = screen.getByRole("textbox", { name: "Reply to all 3" });
    await expect.element(shared).toBeEnabled();
    await shared.fill("Ship together");
    await rowOf(screen, m2).getByRole("button", { name: "No", exact: true }).click();

    const finish = speak(env);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();

    await expect.element(shared).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Put off" }))
      .toHaveAttribute("aria-disabled", "true");
    await expect
      .element(rowOf(screen, m3).getByRole("button", { name: "Approve", exact: true }))
      .toBeDisabled();
    await expect
      .element(rowOf(screen, m1).getByRole("button", { name: "Comment for Deploy bot" }))
      .toBeDisabled();
    await expect
      .element(rowOf(screen, m1).getByRole("button", { name: "Attach file for Deploy bot" }))
      .toBeDisabled();
    await expect
      .element(rowOf(screen, m2).getByRole("button", { name: "Yes", exact: true }))
      .toBeDisabled();
    expect(screen.getByRole("button", { name: "Attach file to a row" }).query()).toBeNull();

    changeMailDraft({ environmentId: ENV_ID, mailId: m2 }, (before) => ({
      ...before,
      text: "Mutated after click",
      answers: { proceed: { picked: ["yes"] } },
    }));
    finish("After lunch");

    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails).toEqual([
      expect.objectContaining({
        mailId: m1,
        reply: expect.objectContaining({
          text: "Ship together",
          answers: { when: { typed: "After lunch" } },
        }),
      }),
      expect.objectContaining({
        mailId: m2,
        reply: expect.objectContaining({
          text: "Ship together",
          answers: { proceed: { picked: ["no"] } },
        }),
      }),
      expect.objectContaining({
        mailId: m3,
        reply: expect.objectContaining({
          text: "Ship together",
          answers: {},
        }),
      }),
    ]);
  });

  it("ignores a second Send or chip click while Send waits for dictation and shows Send as busy", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(63);
    {
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Release double click",
          agent: "Release bot",
          body: "Ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [typedQuestion("when", "When do we ship?")],
          actions: [{ id: "approve", label: "Approve" }],
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      const finish = speak(env);
      await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
        .toBeVisible();

      const sendButton = screen.getByRole("button", { name: "Send", exact: true }).element();
      const approveChip = screen.getByRole("button", { name: "Approve", exact: true }).element();
      sendButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      approveChip.dispatchEvent(new MouseEvent("click", { bubbles: true }));

      await expect
        .element(screen.getByRole("button", { name: "Sending", exact: true }))
        .toBeDisabled();
      expect(screen.getByRole("button", { name: "Send", exact: true }).query()).toBeNull();
      expect(env.replyCalls()).toHaveLength(0);

      finish("On Monday");
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.reply).toMatchObject({
        text: "",
        answers: { when: { typed: "On Monday" } },
      });
      expect(env.replyCalls()[0]!.mails[0]!.reply.action).toBeUndefined();
    }

    {
      const deployBundle = bundle("Bundle double click");
      using env = controller.start([
        makeStoredMail({
          id: m2,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Deploy API?")],
        }),
        makeStoredMail({
          id: m3,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
          questions: [yesNoQuestion("proceed", "Run CI?")],
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      await using opened = await openBundleScreen(`/mailbox/${m2}`);
      const { screen } = opened;
      const shared = screen.getByRole("textbox", { name: "Reply to all 2" });
      await expect.element(shared).toBeEnabled();
      await rowOf(screen, m2).getByRole("button", { name: "No", exact: true }).click();

      const finish = speak(env);
      await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
        .toBeVisible();

      const sendButton = screen.getByRole("button", { name: "Send", exact: true }).element();
      const yesRemaining = screen
        .getByRole("button", { name: "Yes to remaining 1", exact: true })
        .element();
      sendButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      yesRemaining.dispatchEvent(new MouseEvent("click", { bubbles: true }));

      await expect
        .element(screen.getByRole("button", { name: "Sending", exact: true }))
        .toBeDisabled();
      expect(screen.getByRole("button", { name: "Send", exact: true }).query()).toBeNull();

      finish("Wait until tomorrow");
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails).toEqual([
        expect.objectContaining({
          mailId: m2,
          reply: expect.objectContaining({
            text: "Wait until tomorrow",
            answers: { proceed: { picked: ["no"] } },
          }),
        }),
        expect.objectContaining({
          mailId: m3,
          reply: expect.objectContaining({
            text: "Wait until tomorrow",
            answers: {},
          }),
        }),
      ]);
    }
  });

  it("keeps a recording when an option is picked before or after transcription fails, retries to Copy, and discards only on click", async () => {
    const started = startWithTwoQuestions(64);
    using env = started.env;
    using _microphone = stubMicrophone();
    const copied: Array<string> = [];
    const writeText = vi.fn(async (text: string) => {
      copied.push(text);
    });
    using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(writeText);
    await using opened = await openBundleScreen(started.path);
    const { screen } = opened;
    const { first, recordFirst, pickYesForFirst } = twoSpokenQuestions(env, opened);

    await recordFirst();
    const failing = Promise.withResolvers<string>();
    void failing.promise.catch(() => undefined);
    env.setVoiceTranscript(failing.promise);
    await pickYesForFirst();
    failing.reject(new Error("offline"));

    await expect
      .element(screen.getByText("Option kept. Retry to get your words, or dismiss to discard."))
      .toBeVisible();
    await expect
      .element(
        screen
          .getByRole("group", { name: "When do we ship?" })
          .getByRole("button", { name: "Yes", exact: true }),
      )
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(first).toHaveValue("");

    const retryWords = speak(env);
    await screen.getByRole("button", { name: "Retry transcription" }).click();
    retryWords("Spoken before picking Yes");

    await expect
      .element(page.getByText("You picked an option, so these words weren't used"))
      .toBeVisible();
    await expect.element(page.getByText("Spoken before picking Yes")).toBeVisible();
    await expect
      .element(
        screen
          .getByRole("group", { name: "When do we ship?" })
          .getByRole("button", { name: "Yes", exact: true }),
      )
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(first).toHaveValue("");
    await page.getByRole("button", { name: "Copy", exact: true }).click();
    await vi.waitFor(() => expect(copied).toEqual(["Spoken before picking Yes"]));

    await recordFirst();
    const failingAgain = Promise.withResolvers<string>();
    void failingAgain.promise.catch(() => undefined);
    env.setVoiceTranscript(failingAgain.promise);
    await screen.getByRole("button", { name: "Stop voice input: When do we ship?" }).click();
    failingAgain.reject(new Error("offline again"));
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();

    await screen
      .getByRole("group", { name: "When do we ship?" })
      .getByRole("button", { name: "No", exact: true })
      .click();
    await expect
      .element(screen.getByText("Option kept. Retry to get your words, or dismiss to discard."))
      .toBeVisible();
    await expect
      .element(
        screen
          .getByRole("group", { name: "When do we ship?" })
          .getByRole("button", { name: "No", exact: true }),
      )
      .toHaveAttribute("aria-pressed", "true");

    await screen.getByRole("button", { name: "Discard recording" }).click();
    await expect
      .element(screen.getByText("Option kept. Retry to get your words, or dismiss to discard."))
      .not.toBeInTheDocument();
    await expect
      .element(
        screen
          .getByRole("group", { name: "When do we ship?" })
          .getByRole("button", { name: "No", exact: true }),
      )
      .toHaveAttribute("aria-pressed", "true");
  });

  it("points to a failed recording in another mail instead of deleting it when starting a mic", async () => {
    const { m1, m2 } = makeCaseIds(65);
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Deploy API",
        agent: "API bot",
        body: "First mail.",
        queuedAt: "2026-12-26T10:02:00.000Z",
        questions: [typedQuestion("proceed", "Deploy API?")],
      }),
      makeStoredMail({
        id: m2,
        title: "Run CI",
        agent: "CI bot",
        body: "Second mail.",
        queuedAt: "2026-12-26T10:01:00.000Z",
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`, true);
    const { screen } = opened;
    const queue = screen.getByRole("list", { name: "Mail waiting for you" });

    const failing = Promise.withResolvers<string>();
    void failing.promise.catch(() => undefined);
    env.setVoiceTranscript(failing.promise);
    await screen.getByRole("button", { name: "Start voice input: Deploy API?" }).click();
    await screen.getByRole("button", { name: "Stop voice input: Deploy API?" }).click();
    failing.reject(new Error("offline"));
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();

    await queue.getByText("Run CI").click();
    await expect.element(screen.getByRole("textbox", { name: "Reply to CI bot" })).toBeVisible();

    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await expect
      .element(page.getByText('Finish or discard the recording in "Deploy API" first'))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Retry transcription" })).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Discard recording" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Stop voice input", exact: true }).query(),
    ).toBeNull();

    const retryWords = speak(env);
    await page.getByRole("button", { name: "Retry transcription" }).click();
    retryWords("Recovered for mail A");
    await expect
      .element(page.getByText('Finish or discard the recording in "Deploy API" first'))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("textbox", { name: "Reply to CI bot" })).toHaveValue("");

    await queue.getByText("Deploy API").click();
    await expect
      .element(screen.getByRole("textbox", { name: 'Your answer to "Deploy API?"' }))
      .toHaveValue("Recovered for mail A");

    const failingAgain = Promise.withResolvers<string>();
    void failingAgain.promise.catch(() => undefined);
    env.setVoiceTranscript(failingAgain.promise);
    await screen.getByRole("button", { name: "Start voice input: Deploy API?" }).click();
    await screen.getByRole("button", { name: "Stop voice input: Deploy API?" }).click();
    failingAgain.reject(new Error("offline again"));
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();

    await queue.getByText("Run CI").click();
    await expect.element(screen.getByRole("textbox", { name: "Reply to CI bot" })).toBeVisible();
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await expect
      .element(page.getByText('Finish or discard the recording in "Deploy API" first'))
      .toBeVisible();

    await page.getByRole("button", { name: "Discard recording" }).click();
    await expect
      .element(page.getByText('Finish or discard the recording in "Deploy API" first'))
      .not.toBeInTheDocument();

    const finishMailB = speak(env);
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await screen.getByRole("button", { name: "Stop voice input", exact: true }).click();
    finishMailB("Fresh for mail B");
    await expect
      .element(screen.getByRole("textbox", { name: "Reply to CI bot" }))
      .toHaveValue("Fresh for mail B");
  });

  it("withdraws a waiting dictated Send on Undo of an earlier reply and keeps both drafts", async () => {
    const { m1 } = makeCaseIds(66);
    const policyQ: OpenMailQuestion = {
      id: "policy-deploy",
      header: "Rule",
      question: "Always approve staging deploys?",
      options: [
        { label: "Yes", value: "yes" },
        { label: "No", value: "no" },
      ],
      askedBy: "policy_agent",
    };
    using env = controller.start(
      [
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "Review staging deploy.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [policyQ, typedQuestion("when", "When do we ship?")],
        }),
      ],
      { undoWindowMs: 10_000 },
    );
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const policyYes = screen
      .getByRole("group", { name: "Always approve staging deploys?" })
      .getByRole("button", { name: "Yes", exact: true });
    const whenInput = screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' });
    const replyInput = screen.getByRole("textbox", { name: "Reply to Deploy bot" });

    const conversationUndo = () =>
      screen
        .getByRole("list", { name: "Conversation" })
        .getByRole("button", { name: "Undo", exact: true });

    await policyYes.click();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    await expect.element(conversationUndo()).toBeVisible();

    const finishQuestion = speak(env);
    await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();

    await conversationUndo().click();
    await vi.waitFor(() => expect(env.undoCalls()).toHaveLength(1));
    await expect.element(policyYes).toHaveAttribute("aria-pressed", "true");

    finishQuestion("On Monday");
    await expect.element(whenInput).toHaveValue("On Monday");
    await expect.element(policyYes).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    expect(env.replyCalls()).toHaveLength(1);
    expect(page.getByText(/can't be answered any more/u).query()).toBeNull();

    await whenInput.fill("");
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(2));
    await expect.element(conversationUndo()).toBeVisible();

    const finishReply = speak(env);
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();

    const releaseUndo = env.holdNextUndo();
    await conversationUndo().click();
    await vi.waitFor(() => expect(env.undoCalls()).toHaveLength(2));

    finishReply("Ship after lunch");
    await vi.waitFor(() => expect(replyInput.element()).toHaveValue("Ship after lunch"));
    releaseUndo();

    await expect.element(policyYes).toHaveAttribute("aria-pressed", "true");
    await expect.element(replyInput).toHaveValue("Ship after lunch");
    expect(env.replyCalls()).toHaveLength(2);
    expect(page.getByText(/can't be answered any more/u).query()).toBeNull();
  });

  it("keeps a recording across transcribing machine disconnect and when typing into a field with a failed recording", async () => {
    const started = startWithTwoQuestions(67);
    using env = started.env;
    using _microphone = stubMicrophone();
    using getUserMediaSpy = vi.spyOn(navigator.mediaDevices, "getUserMedia");
    await using opened = await openBundleScreen(started.path);
    const { screen } = opened;
    const { first, recordFirst, failFirst, send } = twoSpokenQuestions(env, opened);

    await recordFirst();
    env.setVoiceTranscript(new Promise<string>(() => {}));
    await send();
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();
    const micCallsAfterFirstRecord = getUserMediaSpy.mock.calls.length;

    env.disconnect("offline");
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .not.toBeInTheDocument();
    expect(env.replyCalls()).toHaveLength(0);

    env.reconnect();
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
    const retryAfterDisconnect = speak(env);
    await screen.getByRole("button", { name: "Retry transcription" }).click();
    retryAfterDisconnect("Recovered after reconnect");
    await expect.element(first).toHaveValue("Recovered after reconnect");
    expect(getUserMediaSpy.mock.calls.length).toBe(micCallsAfterFirstRecord);

    await first.fill("");
    await recordFirst();
    await failFirst();
    const micCallsAfterSecondRecord = getUserMediaSpy.mock.calls.length;

    env.disconnect("offline");
    env.reconnect();
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
    const retryKeptOffline = speak(env);
    await screen.getByRole("button", { name: "Retry transcription" }).click();
    retryKeptOffline("Kept while offline");
    await expect.element(first).toHaveValue("Kept while offline");
    expect(getUserMediaSpy.mock.calls.length).toBe(micCallsAfterSecondRecord);

    await first.fill("");
    await recordFirst();
    await failFirst();

    await first.fill("On Friday");
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();
    const retryAfterTyping = speak(env);
    await screen.getByRole("button", { name: "Retry transcription" }).click();
    retryAfterTyping("after lunch");
    await expect.element(first).toHaveValue("On Friday after lunch");

    await first.fill("");
    await recordFirst();
    await failFirst();

    await first.fill("On Saturday");
    await screen.getByRole("button", { name: "Discard recording" }).click();
    await expect
      .element(screen.getByRole("button", { name: "Retry transcription" }))
      .not.toBeInTheDocument();
    await send();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({
      when: { typed: "On Saturday" },
    });
  });

  it("withdraws a waiting dictated Send when another device edits the same field or another field, keeps both across reopen, and offers Copy when words no longer fit", async () => {
    {
      const { m1 } = makeCaseIds(68);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Release plan",
          agent: "Release bot",
          body: "Review this plan.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [typedQuestion("when", "When do we ship?")],
          draft: {
            savedAt: "2026-12-26T10:02:00.000Z",
            reply: { text: "", answers: { when: { typed: "Ship" } }, comments: [], files: [] },
          },
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;
        const whenInput = screen.getByRole("textbox", {
          name: 'Your answer to "When do we ship?"',
        });
        await expect.element(whenInput).toHaveValue("Ship");

        const finish = speak(env);
        await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
        await expect
          .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
          .toBeVisible();
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Sending", exact: true }))
          .toBeDisabled();

        env.draftElsewhere(
          m1,
          { text: "", answers: { when: { typed: "Remote rewrite" } }, comments: [], files: [] },
          { bumpRevision: true },
        );
        await expect
          .element(page.getByText("Your answer changed on another device, so it wasn't sent."))
          .toBeVisible();
        await expect
          .element(screen.getByRole("button", { name: "Send", exact: true }))
          .toBeEnabled();

        finish("tomorrow");
        await expect.element(whenInput).toHaveValue("Remote rewrite tomorrow");
        expect(env.replyCalls()).toHaveLength(0);
        await vi.waitFor(() =>
          expect(env.mail(m1).detail.draft?.reply.answers.when).toEqual({
            typed: "Remote rewrite tomorrow",
          }),
        );
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(
            reopened.screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' }),
          )
          .toHaveValue("Remote rewrite tomorrow");
      }
    }

    {
      const { m1 } = makeCaseIds(69);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Release checklist",
          agent: "Release bot",
          body: "Two questions.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [
            typedQuestion("when", "When do we ship?"),
            typedQuestion("who", "Who tells support?"),
          ],
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;
        const whenInput = screen.getByRole("textbox", {
          name: 'Your answer to "When do we ship?"',
        });
        const whoInput = screen.getByRole("textbox", {
          name: 'Your answer to "Who tells support?"',
        });
        const replyInput = screen.getByRole("textbox", { name: "Reply to Release bot" });

        const finish = speak(env);
        await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
        await expect
          .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
          .toBeVisible();
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Sending", exact: true }))
          .toBeDisabled();

        env.draftElsewhere(
          m1,
          {
            text: "Phone note",
            answers: { who: { typed: "Support team" } },
            comments: [],
            files: [],
          },
          { bumpRevision: true },
        );
        await expect
          .element(page.getByText("Your answer changed on another device, so it wasn't sent."))
          .toBeVisible();
        await expect
          .element(screen.getByRole("button", { name: "Send", exact: true }))
          .toBeEnabled();

        finish("On Friday");
        await expect.element(whenInput).toHaveValue("On Friday");
        await expect.element(whoInput).toHaveValue("Support team");
        await expect.element(replyInput).toHaveValue("Phone note");
        expect(env.replyCalls()).toHaveLength(0);
        await vi.waitFor(() =>
          expect(env.mail(m1).detail.draft?.reply).toEqual({
            text: "Phone note",
            answers: {
              when: { typed: "On Friday" },
              who: { typed: "Support team" },
            },
            comments: [],
            files: [],
          }),
        );
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(
            reopened.screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' }),
          )
          .toHaveValue("On Friday");
        await expect
          .element(
            reopened.screen.getByRole("textbox", { name: 'Your answer to "Who tells support?"' }),
          )
          .toHaveValue("Support team");
        await expect
          .element(reopened.screen.getByRole("textbox", { name: "Reply to Release bot" }))
          .toHaveValue("Phone note");
      }
    }

    {
      const { m1 } = makeCaseIds(74);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Ship decision",
          agent: "Release bot",
          body: "Confirm ship.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [typedQuestion("when", "When do we ship?")],
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      const copied: Array<string> = [];
      using _clipboard = vi
        .spyOn(navigator.clipboard, "writeText")
        .mockImplementation(async (text) => {
          copied.push(text);
        });
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;
        const whenInput = screen.getByRole("textbox", {
          name: 'Your answer to "When do we ship?"',
        });
        const yesOption = screen
          .getByRole("group", { name: "When do we ship?" })
          .getByRole("button", { name: "Yes", exact: true });

        const finish = speak(env);
        await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
        await expect
          .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
          .toBeVisible();
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Sending", exact: true }))
          .toBeDisabled();

        env.draftElsewhere(
          m1,
          { text: "", answers: { when: { picked: ["yes"] } }, comments: [], files: [] },
          { bumpRevision: true },
        );
        await expect
          .element(page.getByText("Your answer changed on another device, so it wasn't sent."))
          .toBeVisible();

        finish("Wait until Monday");
        await expect.element(yesOption).toHaveAttribute("aria-pressed", "true");
        await expect.element(whenInput).toHaveValue("");
        await expect.element(page.getByText("Wait until Monday")).toBeVisible();
        expect(env.replyCalls()).toHaveLength(0);
        await page.getByRole("button", { name: "Copy", exact: true }).click();
        await vi.waitFor(() => expect(copied).toEqual(["Wait until Monday"]));
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(
            reopened.screen
              .getByRole("group", { name: "When do we ship?" })
              .getByRole("button", { name: "Yes", exact: true }),
          )
          .toHaveAttribute("aria-pressed", "true");
      }
    }
  });

  it("withdraws a waiting bundle Send when another device edits the same field or another row, and keeps both across reopen", async () => {
    {
      const { m1, m2, bundle } = makeCaseIds(75);
      const deployBundle = bundle("Same field bundle");
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
        }),
        makeStoredMail({
          id: m2,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;
        const shared = screen.getByRole("textbox", { name: "Reply to all 2" });
        await expect.element(shared).toBeEnabled();

        const finish = speak(env);
        await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
          .toBeVisible();
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Sending", exact: true }))
          .toBeDisabled();

        env.draftElsewhere(
          m1,
          { text: "Phone row 1", answers: {}, comments: [], files: [] },
          { bumpRevision: true },
        );
        await expect
          .element(page.getByText("Your answer changed on another device, so it wasn't sent."))
          .toBeVisible();
        await expect
          .element(screen.getByRole("button", { name: "Send", exact: true }))
          .toBeEnabled();

        finish("Ship together");
        await expect.element(shared).toHaveValue("Ship together");
        expect(env.replyCalls()).toHaveLength(0);
        await vi.waitFor(() => {
          expect(env.mail(m1).detail.draft?.reply.text).toBe("Phone row 1\n\nShip together");
          expect(env.mail(m2).detail.draft?.reply.text).toBe("Ship together");
        });
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(reopened.screen.getByRole("textbox", { name: "Reply to all 2" }))
          .toHaveValue("Ship together");
        await expect.element(rowOf(reopened.screen, m1).getByText("Phone row 1")).toBeVisible();
      }
    }

    {
      const { m1, m2, bundle } = makeCaseIds(76);
      const deployBundle = bundle("Other row bundle");
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
          questions: [typedQuestion("when", "When do we ship?")],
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
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;
        const whenInput = screen.getByRole("textbox", {
          name: 'Your answer to "When do we ship?"',
        });

        const finish = speak(env);
        await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
        await expect
          .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
          .toBeVisible();
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Sending", exact: true }))
          .toBeDisabled();

        env.draftElsewhere(
          m2,
          { text: "Hold CI", answers: { proceed: { picked: ["no"] } }, comments: [], files: [] },
          { bumpRevision: true },
        );
        await expect
          .element(page.getByText("Your answer changed on another device, so it wasn't sent."))
          .toBeVisible();
        await expect
          .element(screen.getByRole("button", { name: "Send", exact: true }))
          .toBeEnabled();

        finish("Next Tuesday");
        await expect.element(whenInput).toHaveValue("Next Tuesday");
        await expect
          .element(rowOf(screen, m2).getByRole("button", { name: "No", exact: true }))
          .toHaveAttribute("aria-pressed", "true");
        await expect.element(rowOf(screen, m2).getByText("Hold CI")).toBeVisible();
        expect(env.replyCalls()).toHaveLength(0);
        await vi.waitFor(() => {
          expect(env.mail(m1).detail.draft?.reply.answers.when).toEqual({
            typed: "Next Tuesday",
          });
          expect(env.mail(m2).detail.draft?.reply).toEqual({
            text: "Hold CI",
            answers: { proceed: { picked: ["no"] } },
            comments: [],
            files: [],
          });
        });
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(
            reopened.screen.getByRole("textbox", { name: 'Your answer to "When do we ship?"' }),
          )
          .toHaveValue("Next Tuesday");
        await expect
          .element(rowOf(reopened.screen, m2).getByRole("button", { name: "No", exact: true }))
          .toHaveAttribute("aria-pressed", "true");
        await expect.element(rowOf(reopened.screen, m2).getByText("Hold CI")).toBeVisible();
      }
    }
  });

  it("keeps and retries the recorded PCM when the connection drops while a streaming finish waits for Send", async () => {
    const started = startWithTwoQuestions(70);
    using env = started.env;
    env.setVoiceStreaming({ supportsStreaming: true, supportsBufferedStreaming: true });
    let finishSent = false;
    using _socket = stubGlobal(
      "WebSocket",
      class extends EventTarget {
        constructor(_url: string) {
          super();
          queueMicrotask(() => this.dispatchEvent(new Event("open")));
        }
        send(data: string | Uint8Array) {
          if (typeof data !== "string") return;
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "start") {
            queueMicrotask(() =>
              this.dispatchEvent(
                new MessageEvent("message", { data: JSON.stringify({ type: "ready" }) }),
              ),
            );
          } else if (parsed.type === "finish") {
            finishSent = true;
          }
        }
        close() {}
      },
    );
    using _microphone = stubMicrophone();
    using getUserMediaSpy = vi.spyOn(navigator.mediaDevices, "getUserMedia");
    await using opened = await openBundleScreen(started.path);
    const { screen } = opened;
    const { first, recordFirst, send } = twoSpokenQuestions(env, opened);

    await recordFirst();
    const micCallsAfterRecord = getUserMediaSpy.mock.calls.length;
    await send();
    await vi.waitFor(() => expect(finishSent).toBe(true));
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();

    env.disconnect("offline");
    await expect.element(screen.getByRole("button", { name: "Retry transcription" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();
    expect(env.replyCalls()).toHaveLength(0);

    env.reconnect();
    const retryWords = speak(env);
    await screen.getByRole("button", { name: "Retry transcription" }).click();
    retryWords("Recovered from stream drop");
    await expect.element(first).toHaveValue("Recovered from stream drop");
    expect(getUserMediaSpy.mock.calls.length).toBe(micCallsAfterRecord);
    expect(env.voiceTranscribeAudio()).toEqual([[Math.fround(0.1), Math.fround(0.2)]]);

    await send();
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({
      when: { typed: "Recovered from stream drop" },
    });
  });

  it("preserves buffered PCM and prepares a fresh batch retry when the connection drops during stream preparation", async () => {
    {
      const started = startWithTwoQuestions(71);
      using env = started.env;
      const ticketGate = Promise.withResolvers<Response>();
      void ticketGate.promise.catch(() => undefined);
      let ticketCalls = 0;
      env.setVoiceStreaming({
        supportsStreaming: true,
        supportsBufferedStreaming: true,
        ticket: () => {
          ticketCalls += 1;
          return ticketGate.promise;
        },
      });
      using microphone = stubMicrophone();
      using getUserMediaSpy = vi.spyOn(navigator.mediaDevices, "getUserMedia");
      await using opened = await openBundleScreen(started.path);
      const { screen } = opened;
      const { first, recordFirst, send } = twoSpokenQuestions(env, opened);

      await recordFirst();
      const micCallsAfterRecord = getUserMediaSpy.mock.calls.length;
      await vi.waitFor(() => expect(ticketCalls).toBe(1));
      microphone.feed(new Float32Array([0.3]));

      env.disconnect("offline");
      ticketGate.reject(new Error("socket ticket offline"));
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
        .toBeVisible();

      await screen.getByRole("button", { name: "Stop voice input: When do we ship?" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Retry transcription" }))
        .toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Discard recording" })).toBeVisible();

      env.reconnect();
      const retryWords = speak(env);
      await screen.getByRole("button", { name: "Retry transcription" }).click();
      retryWords("Recovered after failed prep");
      await expect.element(first).toHaveValue("Recovered after failed prep");
      expect(getUserMediaSpy.mock.calls.length).toBe(micCallsAfterRecord);
      expect(env.voiceTranscribeAudio()).toEqual([
        [Math.fround(0.1), Math.fround(0.2), Math.fround(0.3)],
      ]);

      await send();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.reply.answers).toEqual({
        when: { typed: "Recovered after failed prep" },
      });
    }

    {
      const started = startWithTwoQuestions(72);
      using env = started.env;
      let ticketCalls = 0;
      env.setVoiceStreaming({
        supportsStreaming: true,
        supportsBufferedStreaming: true,
        ticket: () => {
          ticketCalls += 1;
          return new Promise<Response>(() => {});
        },
      });
      using _microphone = stubMicrophone();
      using getUserMediaSpy = vi.spyOn(navigator.mediaDevices, "getUserMedia");
      await using opened = await openBundleScreen(started.path);
      const { screen } = opened;
      const { first, recordFirst } = twoSpokenQuestions(env, opened);

      await recordFirst();
      const micCallsAfterRecord = getUserMediaSpy.mock.calls.length;
      await vi.waitFor(() => expect(ticketCalls).toBe(1));
      await screen.getByRole("button", { name: "Stop voice input: When do we ship?" }).click();

      env.disconnect("offline");
      await expect
        .element(screen.getByRole("button", { name: "Retry transcription" }))
        .toBeVisible();

      env.reconnect();
      const retryWords = speak(env);
      await screen.getByRole("button", { name: "Retry transcription" }).click();
      retryWords("Recovered after hanging prep");
      await expect.element(first).toHaveValue("Recovered after hanging prep");
      expect(getUserMediaSpy.mock.calls.length).toBe(micCallsAfterRecord);
      expect(env.voiceTranscribeAudio()).toEqual([[Math.fround(0.1), Math.fround(0.2)]]);
    }
  });

  it("keeps a failed recording for Retry with Copy when an option is picked by number key", async () => {
    const started = startWithTwoQuestions(73);
    using env = started.env;
    using _microphone = stubMicrophone();
    const copied: Array<string> = [];
    using _clipboard = vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (t) => {
      copied.push(t);
    });
    await using opened = await openBundleScreen(started.path);
    const { screen } = opened;
    const { first, recordFirst, failFirst } = twoSpokenQuestions(env, opened);
    const yesOption = screen
      .getByRole("group", { name: "When do we ship?" })
      .getByRole("button", { name: "Yes", exact: true });

    await recordFirst();
    await failFirst();

    (yesOption.element() as HTMLButtonElement).focus();
    await userEvent.keyboard("1");

    await expect.element(yesOption).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByText("Option kept. Retry to get your words, or dismiss to discard."))
      .toBeVisible();

    const retryWords = speak(env);
    await screen.getByRole("button", { name: "Retry transcription" }).click();
    retryWords("Spoken before pressing 1");

    await expect
      .element(page.getByText("You picked an option, so these words weren't used"))
      .toBeVisible();
    await expect.element(page.getByText("Spoken before pressing 1")).toBeVisible();
    await expect.element(yesOption).toHaveAttribute("aria-pressed", "true");
    await expect.element(first).toHaveValue("");
    await page.getByRole("button", { name: "Copy", exact: true }).click();
    await vi.waitFor(() => expect(copied).toEqual(["Spoken before pressing 1"]));
  });

  it("sends basedOn with typed and dictated replies so a late remote draft stays on the server and reappears after send", async () => {
    {
      const { m1 } = makeCaseIds(83);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Typed late draft",
          agent: "Release bot",
          body: "Confirm release.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          draft: {
            savedAt: "2026-12-26T10:02:00.000Z",
            reply: { text: "Web typed", answers: {}, comments: [], files: [] },
          },
        }),
      ]);
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;
        await expect
          .element(screen.getByRole("textbox", { name: "Reply to Release bot" }))
          .toHaveValue("Web typed");

        const releaseReply = env.holdNextReply();
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
        expect(env.replyCalls()[0]!.mails[0]!.basedOn).toBe("2026-12-26T10:02:00.000Z");

        env.draftElsewhere(m1, {
          text: "Phone late edit",
          answers: {},
          comments: [],
          files: [],
        });
        releaseReply();

        await vi.waitFor(() => expect(env.mail(m1).detail.messages).toHaveLength(2));
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Phone late edit");
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(reopened.screen.getByRole("textbox", { name: "Reply to Release bot" }))
          .toHaveValue("Phone late edit");
      }
    }

    {
      const { m1 } = makeCaseIds(84);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Dictated late draft",
          agent: "Release bot",
          body: "Confirm deploy.",
          queuedAt: "2026-12-26T10:01:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      {
        await using opened = await openBundleScreen(`/mailbox/${m1}`);
        const { screen } = opened;

        const finish = speak(env);
        await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
        await expect
          .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
          .toBeVisible();
        await screen.getByRole("button", { name: "Send", exact: true }).click();

        const releaseReply = env.holdNextReply();
        finish("Ship now");
        await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
        expect(env.replyCalls()[0]!.mails[0]!.basedOn).toBeNull();

        env.draftElsewhere(m1, {
          text: "Phone draft after click",
          answers: {},
          comments: [],
          files: [],
        });
        releaseReply();

        await vi.waitFor(() => expect(env.mail(m1).detail.messages).toHaveLength(2));
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Phone draft after click");
      }
      {
        await using reopened = await openBundleScreen(`/mailbox/${m1}`);
        await expect
          .element(reopened.screen.getByRole("textbox", { name: "Reply to Release bot" }))
          .toHaveValue("Phone draft after click");
      }
    }
  });

  it("does not withdraw a dictated Send when an acknowledged local draft clear lands before the transcript commits", async () => {
    const { m1 } = makeCaseIds(85);
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Cleared locally",
        agent: "Release bot",
        body: "Review plan.",
        queuedAt: "2026-12-26T10:01:00.000Z",
        draft: {
          savedAt: "2026-12-26T10:02:00.000Z",
          reply: { text: "Old saved draft", answers: {}, comments: [], files: [] },
        },
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const composer = screen.getByRole("textbox", { name: "Reply to Release bot" });
    await expect.element(composer).toHaveValue("Old saved draft");

    const releaseClearSave = env.holdNextSaveDraft({ publishOnSave: true });
    await composer.fill("");
    await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(1));

    const finish = speak(env);
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();

    releaseClearSave();
    await vi.waitFor(() => expect(env.mail(m1).detail.draft).toBeNull());

    finish("Fresh spoken reply");
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Fresh spoken reply");
    expect(
      page.getByText("Your answer changed on another device, so it wasn't sent.").query(),
    ).toBeNull();
  });

  it("reconciles a committed local draft save whose acknowledgement was lost without withdrawing Send", async () => {
    const { m1 } = makeCaseIds(86);
    using env = controller.start([
      makeStoredMail({
        id: m1,
        title: "Lost save ack",
        agent: "Release bot",
        body: "Confirm release.",
        queuedAt: "2026-12-26T10:01:00.000Z",
      }),
    ]);
    chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
    using _microphone = stubMicrophone();
    await using opened = await openBundleScreen(`/mailbox/${m1}`);
    const { screen } = opened;
    const composer = screen.getByRole("textbox", { name: "Reply to Release bot" });

    const releaseLostAck = env.holdNextSaveDraft({ dropAck: true });
    await composer.fill("Local draft");
    await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(1));
    releaseLostAck();
    await vi.waitFor(() => expect(env.mail(m1).detail.draft?.reply.text).toBe("Local draft"));
    const committedSavedAt = env.mail(m1).detail.draft!.savedAt;

    const finish = speak(env);
    await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Send", exact: true }).click();
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();

    env.publishMail(m1);
    await expect
      .element(screen.getByRole("button", { name: "Sending", exact: true }))
      .toBeDisabled();

    finish("and spoken");
    await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
    expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Local draft and spoken");
    expect(env.replyCalls()[0]!.mails[0]!.basedOn).toBe(committedSavedAt);
    expect(env.mail(m1).detail.draft).toBeNull();
    expect(
      page.getByText("Your answer changed on another device, so it wasn't sent.").query(),
    ).toBeNull();
  });

  it("waits for an in-flight local draft save before sending basedOn so the just-sent draft is cleared while keeping a concurrent remote draft", async () => {
    {
      const { m1 } = makeCaseIds(87);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "In-flight own autosave",
          agent: "Release bot",
          body: "Confirm release.",
          queuedAt: "2026-12-26T10:01:00.000Z",
        }),
      ]);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      const composer = screen.getByRole("textbox", { name: "Reply to Release bot" });

      const releaseOwnSave = env.holdNextSaveDraft({ publishOnSave: false });
      await composer.fill("Ready to ship");
      await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(1));

      await screen.getByRole("button", { name: "Send", exact: true }).click();
      releaseOwnSave();

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Ready to ship");
      expect(env.replyCalls()[0]!.mails[0]!.basedOn).not.toBeNull();
      expect(env.mail(m1).detail.draft).toBeNull();
    }

    {
      const { m1 } = makeCaseIds(88);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "In-flight save hitting remote draft",
          agent: "Deploy bot",
          body: "Confirm deploy.",
          queuedAt: "2026-12-26T10:02:00.000Z",
        }),
      ]);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      const composer = screen.getByRole("textbox", { name: "Reply to Deploy bot" });

      const releaseCompetingSave = env.holdNextSaveDraft({ publishOnSave: false });
      await composer.fill("Web deploy note");
      await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(1));

      env.draftElsewhere(m1, {
        text: "Phone deploy note",
        answers: {},
        comments: [],
        files: [],
      });

      await screen.getByRole("button", { name: "Send", exact: true }).click();
      releaseCompetingSave();

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Web deploy note");
      expect(env.replyCalls()[0]!.mails[0]!.basedOn).toBeNull();
      expect(env.mail(m1).detail.draft?.reply.text).toBe("Phone deploy note");
    }
  });

  it("clears a lost-ack draft without a push before Send, bounds waiting on a hanging save to 2s, and keeps only the newer draft in a bundle", async () => {
    {
      const { m1 } = makeCaseIds(89);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Lost ack without push",
          agent: "Release bot",
          body: "Confirm release.",
          queuedAt: "2026-12-26T10:01:00.000Z",
        }),
      ]);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      const composer = screen.getByRole("textbox", { name: "Reply to Release bot" });

      const releaseLostAck = env.holdNextSaveDraft({ dropAck: true, publishOnSave: false });
      await composer.fill("Lost ack no push");
      await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(1));
      releaseLostAck();
      await vi.waitFor(() =>
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Lost ack no push"),
      );

      await screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Lost ack no push");
      expect(env.replyCalls()[0]!.mails[0]!.basedOn).toBeNull();
      expect(env.mail(m1).detail.draft).toBeNull();
    }

    {
      const { m1 } = makeCaseIds(90);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Hanging draft save",
          agent: "Release bot",
          body: "Confirm deploy.",
          queuedAt: "2026-12-26T10:02:00.000Z",
        }),
      ]);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      const composer = screen.getByRole("textbox", { name: "Reply to Release bot" });

      const releaseStuckSave = env.holdNextSaveDraft({ publishOnSave: false });
      try {
        await composer.fill("Save never answers");
        await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(1));

        env.failNextReplyRefused(m1, "Temporary refusal");
        await screen.getByRole("button", { name: "Send", exact: true }).click();
        await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1), { timeout: 5_000 });
        expect(env.replyCalls()[0]!.mails[0]!.reply.text).toBe("Save never answers");
        expect(env.replyCalls()[0]!.mails[0]!.basedOn).toBeNull();

        await expect
          .element(screen.getByRole("button", { name: "Send", exact: true }))
          .toBeEnabled();
        await composer.fill("Edited after abandoned save");
        await vi.waitFor(() => expect(env.saveDraftCalls()).toHaveLength(2));
        expect(env.saveDraftCalls()[1]!.reply.text).toBe("Edited after abandoned save");
        await vi.waitFor(() =>
          expect(env.mail(m1).detail.draft?.reply.text).toBe("Edited after abandoned save"),
        );

        releaseStuckSave();
        await expect.element(composer).toHaveValue("Edited after abandoned save");
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Edited after abandoned save");
      } finally {
        releaseStuckSave();
      }
    }

    {
      const { m1 } = makeCaseIds(92);
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Hanging autosave 30s timeout",
          agent: "Release bot",
          body: "Confirm rollout.",
          queuedAt: "2026-12-26T10:02:30.000Z",
        }),
      ]);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      await expect
        .element(screen.getByRole("textbox", { name: "Reply to Release bot" }))
        .toBeVisible();

      const releaseHangingSave = env.holdNextSaveDraft({ publishOnSave: false });
      try {
        using _timers = fakeTimers();
        changeMailDraft({ environmentId: ENV_ID, mailId: m1 }, (before) => ({
          ...before,
          text: "First hanging draft",
        }));
        await vi.advanceTimersByTimeAsync(800);
        expect(env.saveDraftCalls()).toHaveLength(1);

        changeMailDraft({ environmentId: ENV_ID, mailId: m1 }, (before) => ({
          ...before,
          text: "Edited after 30s hang",
        }));

        await vi.advanceTimersByTimeAsync(29_000);
        expect(env.saveDraftCalls()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1_500);
        expect(env.saveDraftCalls()).toHaveLength(2);
        expect(env.saveDraftCalls()[1]!.reply.text).toBe("Edited after 30s hang");
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Edited after 30s hang");

        releaseHangingSave();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(env.saveDraftCalls()).toHaveLength(2);
        expect(env.mail(m1).detail.draft?.reply.text).toBe("Edited after 30s hang");
      } finally {
        releaseHangingSave();
      }
    }

    {
      const { m1, m2, bundle } = makeCaseIds(91);
      const deployBundle = bundle();
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Bundle one",
          agent: "Bot A",
          body: "Confirm A.",
          bundle: deployBundle,
          queuedAt: "2026-12-26T10:03:00.000Z",
          draft: {
            savedAt: "2026-12-26T10:04:00.000Z",
            reply: { text: "Shared reply", answers: {}, comments: [], files: [] },
          },
        }),
        makeStoredMail({
          id: m2,
          title: "Bundle two",
          agent: "Bot B",
          body: "Confirm B.",
          bundle: deployBundle,
          queuedAt: "2026-12-26T10:03:01.000Z",
          draft: {
            savedAt: "2026-12-26T10:04:05.000Z",
            reply: { text: "Shared reply", answers: {}, comments: [], files: [] },
          },
        }),
      ]);
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;
      await expect
        .element(screen.getByRole("textbox", { name: "Reply to all 2" }))
        .toHaveValue("Shared reply");

      const releaseReply = env.holdNextReply();
      await screen.getByRole("button", { name: "Send", exact: true }).click();
      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(
        env.replyCalls()[0]!.mails.map(({ mailId, basedOn }) => ({ mailId, basedOn })),
      ).toEqual([
        { mailId: m1, basedOn: "2026-12-26T10:04:00.000Z" },
        { mailId: m2, basedOn: "2026-12-26T10:04:05.000Z" },
      ]);

      env.draftElsewhere(m2, {
        text: "Phone edit on B",
        answers: {},
        comments: [],
        files: [],
      });
      releaseReply();

      await vi.waitFor(() => expect(env.mail(m1).detail.messages).toHaveLength(2));
      expect(env.mail(m1).detail.draft).toBeNull();
      expect(env.mail(m2).detail.draft?.reply.text).toBe("Phone edit on B");
    }
  });

  it("shows at most one spinner while transcribing a pending Send and swaps once actual sending starts", async () => {
    const { m1, m2, m3, bundle } = makeCaseIds(97);

    {
      using env = controller.start([
        makeStoredMail({
          id: m1,
          title: "Single spinner web mail",
          agent: "Release bot",
          body: "Confirm release.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          questions: [typedQuestion("when", "When do we ship?")],
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      await using opened = await openBundleScreen(`/mailbox/${m1}`);
      const { screen } = opened;

      const finishQuestion = speak(env);
      await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
        .toBeVisible();
      await screen.getByRole("button", { name: "Send", exact: true }).click();

      const sendingButton = screen.getByRole("button", { name: "Sending", exact: true });
      await expect.element(sendingButton).toBeDisabled();
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).toBeNull();
      expect(
        screen.container.querySelector(
          '[aria-label="Transcribing…: When do we ship?"] svg[role="status"]',
        ),
      ).not.toBeNull();

      await expect
        .element(screen.getByRole("textbox", { name: "Reply to Release bot" }))
        .toBeDisabled();
      const releaseQuestionReply = env.holdNextReply();
      finishQuestion("On Tuesday");

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).not.toBeNull();

      releaseQuestionReply();
      await vi.waitFor(() =>
        expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(0),
      );
    }

    {
      const { m1: singleMainId } = makeCaseIds(98);
      using env = controller.start([
        makeStoredMail({
          id: singleMainId,
          title: "Single spinner web reply",
          agent: "Release bot",
          body: "Confirm release.",
          queuedAt: "2026-12-26T10:01:00.000Z",
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      await using opened = await openBundleScreen(`/mailbox/${singleMainId}`);
      const { screen } = opened;

      const finishReply = speak(env);
      await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
        .toBeVisible();
      await screen.getByRole("button", { name: "Send", exact: true }).click();

      const sendingButton = screen.getByRole("button", { name: "Sending", exact: true });
      await expect.element(sendingButton).toBeDisabled();
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).toBeNull();
      expect(
        screen.container.querySelector('[aria-label="Transcribing…"] svg[role="status"]'),
      ).not.toBeNull();

      const releaseMainReply = env.holdNextReply();
      finishReply("Ship main reply");

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).not.toBeNull();

      releaseMainReply();
      await vi.waitFor(() =>
        expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(0),
      );
    }

    {
      const deployBundle = bundle("Single spinner bundle");
      using env = controller.start([
        makeStoredMail({
          id: m2,
          title: "Deploy API",
          agent: "Deploy bot",
          body: "API ready.",
          queuedAt: "2026-12-26T10:01:00.000Z",
          bundle: deployBundle,
          questions: [typedQuestion("when", "When do we ship?")],
        }),
        makeStoredMail({
          id: m3,
          title: "Run CI",
          agent: "CI watcher",
          body: "CI ready.",
          queuedAt: "2026-12-26T10:02:00.000Z",
          bundle: deployBundle,
        }),
      ]);
      chooseAudioDestination({ kind: "environment", environmentId: ENV_ID });
      using _microphone = stubMicrophone();
      await using opened = await openBundleScreen(`/mailbox/${m2}`);
      const { screen } = opened;

      const finishBundleQuestion = speak(env);
      await screen.getByRole("button", { name: "Start voice input: When do we ship?" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input: When do we ship?" }))
        .toBeVisible();
      await screen.getByRole("button", { name: "Send", exact: true }).click();

      const sendingButton = screen.getByRole("button", { name: "Sending", exact: true });
      await expect.element(sendingButton).toBeDisabled();
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).toBeNull();
      expect(
        screen.container.querySelector(
          '[aria-label="Transcribing…: When do we ship?"] svg[role="status"]',
        ),
      ).not.toBeNull();

      await userEvent.keyboard("{Escape}");
      await expect
        .element(screen.getByRole("button", { name: "Send", exact: true }))
        .toBeDisabled();
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(0);
      finishBundleQuestion("Discarded");

      const finishBundle = speak(env);
      await screen.getByRole("button", { name: "Start voice input", exact: true }).click();
      await expect
        .element(screen.getByRole("button", { name: "Stop voice input", exact: true }))
        .toBeVisible();
      await screen.getByRole("button", { name: "Send", exact: true }).click();

      await expect.element(sendingButton).toBeDisabled();
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).toBeNull();
      expect(
        screen.container.querySelector('[aria-label="Transcribing…"] svg[role="status"]'),
      ).not.toBeNull();

      const releaseBundleReply = env.holdNextReply();
      finishBundle("Ship both");

      await vi.waitFor(() => expect(env.replyCalls()).toHaveLength(1));
      expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(1);
      expect(sendingButton.element().querySelector('svg[role="status"]')).not.toBeNull();

      releaseBundleReply();
      await vi.waitFor(() =>
        expect(screen.container.querySelectorAll('svg[role="status"]')).toHaveLength(0),
      );
    }
  });

  it("auto-expands a collapsed bundle row when a new agent correction arrives without replacing its question", async () => {
    const { m1, m2, bundle } = makeCaseIds(99);
    const deployBundle = bundle("Correction check", undefined);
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
    await expect
      .element(opened.screen.getByRole("textbox", { name: "Reply to all 2" }))
      .toBeEnabled();

    const row1Toggle = rowOf(opened.screen, m1).getByRole("button", { name: /Deploy API/u });
    await expect.element(row1Toggle).toHaveAttribute("aria-expanded", "false");

    await rowOf(opened.screen, m1)
      .getByRole("group", { name: "Deploy API?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await expect.element(row1Toggle).toHaveAttribute("aria-expanded", "false");

    env.appendAgentMessage(m1, {
      body: "Correction: do not proceed",
    });

    await expect.element(row1Toggle).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(rowOf(opened.screen, m1).getByText("Correction: do not proceed"))
      .toBeVisible();

    await row1Toggle.click();
    await expect.element(row1Toggle).toHaveAttribute("aria-expanded", "false");

    await rowOf(opened.screen, m2)
      .getByRole("group", { name: "Run CI?" })
      .getByRole("button", { name: "Yes", exact: true })
      .click();
    await expect.element(row1Toggle).toHaveAttribute("aria-expanded", "false");

    env.appendAgentMessage(m1, {
      body: "Second correction: hold release",
    });
    await expect.element(row1Toggle).toHaveAttribute("aria-expanded", "true");
    await expect
      .element(rowOf(opened.screen, m1).getByText("Second correction: hold release"))
      .toBeVisible();
  });
});
