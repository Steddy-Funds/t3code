import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionCatalogEntry,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  AuthOrchestrationOperateScope,
  type ComposerAction,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MAIL_REPLY_MAX_CHARS,
  MAIL_REPLY_MAX_FILES,
  type MailBundle,
  type MailCombinedAnswer,
  type MailDelayInput,
  type MailDetail,
  type MailDoneInput,
  type MailFile,
  type MailHeldResult,
  MailId,
  MailMessageId,
  type MailMessageView,
  MailMovedOnError,
  type MailReplyDraft,
  type MailReplyInput,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailSummary,
  type MailUndoInput,
  MailUndoTooLateError,
  type MailboxSnapshot,
  MailboxUnreachableError,
  type OpenMailQuestion,
  type ServerConfig,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import {
  NavigationContext,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { RpcClientError } from "effect/rpc";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, type Atom } from "effect/reactivity";
import * as Clipboard from "expo-clipboard";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system";
import { act, Profiler, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AccessibilityInfo } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import {
  deriveFileInspectorPaneLayout,
  deriveLayout,
  deriveWorkspacePaneLayout,
} from "../../../lib/layout";
import { appAtomRegistry } from "../../../state/atom-registry";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { serverEnvironment } from "../../../state/server";
import { environmentSession } from "../../../state/session";
import {
  AdaptiveWorkspaceContext,
  WorkspacePaneStateContext,
} from "../../layout/adaptive-workspace-context";
import { AppearancePreferencesProvider } from "../../settings/appearance/AppearancePreferencesProvider";
import { MailboxScreen } from "../MailboxScreen";
import { mailboxEnvironment } from "../mailboxState";
import { changeMailDraft, clearSentMailDraft, readMailDraft } from "../mailDraft";
import { MailRouteScreen } from "../MailRouteScreen";
import { clearAllBundleRowActions, readBundleRowActions } from "./bundleRowActions";
import { MailBundleDetailsPane } from "./MailBundleDetailsPane";
import { clearBundleNotices, pushBundleNotice } from "./MailBundleNotice";
import { type MailBundleControl, useMailBundle } from "./useMailBundle";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-mobile-bundle-tests");
const OFFICE_ENV = EnvironmentId.make("env-mobile-bundle-office");
const AT = IsoDateTime.make("2026-12-26T10:00:00.000Z");
const UNDO_UNTIL = IsoDateTime.make("2026-12-26T10:00:10.000Z");

let nextIdNum = 5000;
const nextMailId = () =>
  MailId.make(`00000000-0000-4000-8000-${String(nextIdNum++).padStart(12, "0")}`);
const nextMsgId = () =>
  MailMessageId.make(`00000000-0000-4000-8000-${String(nextIdNum++).padStart(12, "0")}`);

const yesNoQuestion = (id: string, question: string): OpenMailQuestion => ({
  id,
  header: "Confirm",
  question,
  options: [
    { label: "Yes", value: "yes" },
    { label: "No", value: "no" },
  ],
});

const policyQuestion = (id: string, question: string): OpenMailQuestion => ({
  id,
  header: "Standing rule",
  question,
  options: [{ label: "Always" }, { label: "Ask me" }],
  askedBy: "policy_agent",
});

interface StoredMail {
  detail: MailDetail;
  revision: number;
  readonly environmentId?: EnvironmentId;
}

function makeMail({
  id = nextMailId(),
  title,
  originalTitle,
  agent,
  body,
  kind = "decision",
  originType = "internal",
  machine = "desk",
  projectTitle,
  risk,
  threadId,
  bundle,
  questions = [],
  combined = [],
  actions = [],
  draft = null,
  written = null,
  status = { state: "open" } as MailDetail["status"],
  extraMessages = [],
}: {
  readonly id?: MailId;
  readonly title: string;
  readonly originalTitle?: string;
  readonly agent: string;
  readonly body: string;
  readonly kind?: MailDetail["kind"];
  readonly originType?: "internal" | "external" | "t3";
  readonly machine?: string;
  readonly projectTitle?: string;
  readonly risk?: string;
  readonly threadId?: ThreadId;
  readonly bundle?: MailBundle;
  readonly questions?: ReadonlyArray<OpenMailQuestion>;
  readonly combined?: ReadonlyArray<MailCombinedAnswer>;
  readonly actions?: ReadonlyArray<ComposerAction>;
  readonly draft?: MailReplyDraft | null;
  readonly written?: MailDetail["written"];
  readonly status?: MailDetail["status"];
  readonly extraMessages?: ReadonlyArray<MailMessageView>;
}): StoredMail {
  const origin = {
    arrivedOver: { via: "this_machine" as const, machine },
    claimed: {
      environmentId: ENV,
      machine,
      origin: originType,
      client: agent,
      ...(projectTitle ? { project: { title: projectTitle } } : {}),
    },
  };
  const first: AgentMailMessage = {
    id: nextMsgId(),
    seq: 1,
    at: AT,
    by: "agent",
    body,
    files: [],
    ...(questions.length > 0 ? { questions: [...questions] } : {}),
    ...(combined.length > 0 ? { combined: [...combined] } : {}),
    ...(actions.length > 0 ? { actions: [...actions] } : {}),
  };
  const detail = {
    id,
    revision: 1,
    kind,
    title,
    originalTitle: originalTitle ?? title,
    origin,
    sentAt: AT,
    queuedAt: AT,
    ...(risk ? { risk } : {}),
    ...(bundle ? { bundle } : {}),
    status,
    opened: false,
    questionCount: questions.length,
    fileCount: 0,
    written,
    questions: [...questions],
    combined: [...combined],
    actions: [...actions],
    panel: null,
    predictions: {},
    draft,
    messages: [first, ...extraMessages],
    about: threadId ? [{ environmentId: ENV, threadId, title: "Deploy thread" }] : [],
    closing: null,
  } as unknown as MailDetail;
  return { detail, revision: 1 };
}

function toSummary({ detail, revision }: StoredMail): MailSummary {
  return {
    id: detail.id,
    revision,
    kind: detail.kind,
    title: detail.title,
    origin: detail.origin,
    sentAt: detail.sentAt,
    ...(detail.queuedAt === undefined ? {} : { queuedAt: detail.queuedAt }),
    ...(detail.risk === undefined ? {} : { risk: detail.risk }),
    ...(detail.bundle === undefined ? {} : { bundle: detail.bundle }),
    status: detail.status,
    opened: detail.opened,
    questionCount: detail.questionCount,
    fileCount: detail.fileCount,
  };
}

const lostTransportError = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "socket closed",
      cause: new Error("socket closed"),
    }),
  });

type ReplyMode = "ok" | "cut_before" | "cut_after";

interface BundleHarness {
  readonly mails: Map<MailId, StoredMail>;
  readonly replyCalls: Array<MailReplyInput>;
  readonly doneCalls: Array<MailDoneInput>;
  readonly delayCalls: Array<MailDelayInput>;
  readonly undoCalls: Array<MailUndoInput>;
  readonly addedFiles: Array<{ readonly mailId: MailId; readonly name: string }>;
  readonly failGetIds: Set<MailId>;
  readonly holdGetResolvers: Map<MailId, () => void>;
  readonly suppressSubscribeEnvs: Set<EnvironmentId>;
  undoWindowMs: number;
  nextReplyMode: ReplyMode;
  nextDoneMode: "ok" | "cut_before";
  movedOnOnce: { readonly mailId: MailId; readonly body: string } | null;
  undoTooLateOnce: boolean;
  onUndoApply: ((input: MailUndoInput) => void) | null;
  publish: () => void;
  add: (stored: StoredMail) => StoredMail;
  updateMail: (mailId: MailId, mutate: (detail: MailDetail) => MailDetail) => void;
}

const subscribers = new Set<{
  readonly environmentId: EnvironmentId;
  readonly queue: Queue.Queue<MailboxSnapshot>;
}>();
let activeHarness: BundleHarness | null = null;
let rpcInstalled = false;

function createHarness(): BundleHarness {
  const mails = new Map<MailId, StoredMail>();
  const replyCalls: Array<MailReplyInput> = [];
  const doneCalls: Array<MailDoneInput> = [];
  const delayCalls: Array<MailDelayInput> = [];
  const undoCalls: Array<MailUndoInput> = [];
  const addedFiles: Array<{ readonly mailId: MailId; readonly name: string }> = [];
  const failGetIds = new Set<MailId>();
  const holdGetResolvers = new Map<MailId, () => void>();
  const suppressSubscribeEnvs = new Set<EnvironmentId>();
  let closedRevision = 0;

  const snapshot = (envId: EnvironmentId): MailboxSnapshot => {
    const active = [...mails.values()].filter(
      ({ detail, environmentId }) =>
        (environmentId ?? ENV) === envId && detail.status.state !== "closed",
    );
    return {
      now: AT,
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
    for (const sub of subscribers) {
      if (suppressSubscribeEnvs.has(sub.environmentId)) continue;
      Queue.offerUnsafe(sub.queue, snapshot(sub.environmentId));
    }
  };

  const harness: BundleHarness = {
    mails,
    replyCalls,
    doneCalls,
    delayCalls,
    undoCalls,
    addedFiles,
    failGetIds,
    holdGetResolvers,
    suppressSubscribeEnvs,
    undoWindowMs: 0,
    nextReplyMode: "ok",
    nextDoneMode: "ok",
    movedOnOnce: null,
    undoTooLateOnce: false,
    onUndoApply: null,
    publish,
    add: (stored) => {
      mails.set(stored.detail.id, stored);
      return stored;
    },
    updateMail: (mailId, mutate) => {
      const stored = mails.get(mailId);
      if (stored === undefined) return;
      stored.revision += 1;
      stored.detail = { ...mutate(stored.detail), revision: stored.revision };
      if (stored.detail.status.state === "closed") closedRevision += 1;
      publish();
      appAtomRegistry.refresh(mailboxEnvironment.mail({ environmentId: ENV, input: { mailId } }));
    },
  };
  return harness;
}

function commitBatchReply(
  harness: BundleHarness,
  input: MailReplyInput,
  { publish = true }: { readonly publish?: boolean } = {},
): MailHeldResult {
  const heldUntil = harness.undoWindowMs > 0 ? UNDO_UNTIL : AT;
  const held: MailHeldResult = { now: AT, undoUntil: heldUntil };
  for (const entry of input.mails) {
    const stored = harness.mails.get(entry.mailId);
    if (stored === undefined) continue;
    const alreadyCommitted = stored.detail.messages.some(({ id }) => id === entry.messageId);
    if (alreadyCommitted) continue;
    const policyOnly = isPolicyOnlyReply(stored.detail.messages, entry.reply);
    const nextSeq = stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
    const nextStatus: MailDetail["status"] = policyOnly
      ? stored.detail.status
      : harness.undoWindowMs > 0
        ? { state: "held", outcome: "answered", undoUntil: heldUntil }
        : { state: "closed", outcome: "answered", closedAt: AT };
    stored.revision += 1;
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
          at: AT,
          by: "user",
          lastSeen: entry.lastSeen,
          surface: input.surface,
          reply: entry.reply,
          ...(harness.undoWindowMs > 0 ? { undoUntil: heldUntil } : {}),
          delivery: { reached: "not_yet" },
        } as MailMessageView,
      ],
    };
  }
  if (publish) {
    harness.publish();
    for (const entry of input.mails) {
      const stored = harness.mails.get(entry.mailId);
      appAtomRegistry.refresh(
        mailboxEnvironment.mail({
          environmentId: stored?.environmentId ?? ENV,
          input: { mailId: entry.mailId },
        }),
      );
    }
  }
  return held;
}

function installBundleRpc(harness: BundleHarness) {
  activeHarness = harness;
  if (!rpcInstalled) {
    rpcInstalled = true;
    const envRegistryLayer = Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const target = new PrimaryConnectionTarget({
          environmentId: ENV,
          label: "desk",
          httpBaseUrl: "https://desk.local",
          wsBaseUrl: "wss://desk.local",
        });
        const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
          desired: true,
          network: "online" as const,
          attempt: 1,
          generation: 1,
        });
        const makeClientFor = (envId: EnvironmentId) => ({
          [WS_METHODS.mailboxSubscribe]: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const queue = yield* Queue.unbounded<MailboxSnapshot>();
                const sub = { environmentId: envId, queue };
                subscribers.add(sub);
                if (activeHarness !== null && !activeHarness.suppressSubscribeEnvs.has(envId)) {
                  const active = [...activeHarness.mails.values()].filter(
                    ({ detail, environmentId }) =>
                      (environmentId ?? ENV) === envId && detail.status.state !== "closed",
                  );
                  yield* Queue.offer(queue, {
                    now: AT,
                    mails: active.map(toSummary),
                    newIcons: {},
                    counts: {
                      open: active.filter(({ detail }) => detail.status.state === "open").length,
                      incoming: active.filter(({ detail }) => detail.status.state === "incoming")
                        .length,
                    },
                    closedRevision: 0,
                    stuck: [],
                  });
                }
                return Stream.fromQueue(queue).pipe(
                  Stream.ensuring(
                    Effect.sync(() => {
                      subscribers.delete(sub);
                    }),
                  ),
                );
              }),
            ),
          [WS_METHODS.mailboxGet]: (input: { readonly mailId: MailId }) =>
            Effect.suspend(() => {
              const current = activeHarness!;
              if (current.failGetIds.has(input.mailId)) {
                return Effect.fail(new MailboxUnreachableError({ environmentId: ENV }));
              }
              if (current.holdGetResolvers.has(input.mailId)) {
                return Effect.callback<MailDetail>((resume) => {
                  current.holdGetResolvers.set(input.mailId, () => {
                    const latest = activeHarness?.mails.get(input.mailId)?.detail;
                    if (latest !== undefined) resume(Effect.succeed(latest));
                  });
                });
              }
              const stored = current.mails.get(input.mailId);
              if (stored === undefined) {
                return Effect.fail(new MailboxUnreachableError({ environmentId: ENV }));
              }
              return Effect.succeed(stored.detail);
            }),
          [WS_METHODS.mailboxReply]: (input: MailReplyInput) =>
            Effect.suspend<MailHeldResult, MailMovedOnError | RpcClientError.RpcClientError, never>(
              () => {
                const current = activeHarness!;
                current.replyCalls.push(input);
                if (current.movedOnOnce !== null) {
                  const moved = current.movedOnOnce;
                  current.movedOnOnce = null;
                  const stored = current.mails.get(moved.mailId);
                  if (stored !== undefined) {
                    const newest =
                      stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
                    stored.revision += 1;
                    stored.detail = {
                      ...stored.detail,
                      revision: stored.revision,
                      messages: [
                        ...stored.detail.messages,
                        {
                          id: nextMsgId(),
                          seq: newest,
                          at: AT,
                          by: "agent",
                          body: moved.body,
                          files: [],
                        },
                      ],
                    };
                    current.publish();
                    return Effect.fail(new MailMovedOnError({ mailId: moved.mailId, newest }));
                  }
                }
                const mode = current.nextReplyMode;
                current.nextReplyMode = "ok";
                if (mode === "cut_before") {
                  return Effect.fail(lostTransportError());
                }
                const held = commitBatchReply(current, input, {
                  publish: mode !== "cut_after",
                });
                if (mode === "cut_after") {
                  return Effect.fail(lostTransportError());
                }
                return Effect.succeed(held);
              },
            ),
          [WS_METHODS.mailboxDone]: (input: MailDoneInput) =>
            Effect.suspend<MailHeldResult, RpcClientError.RpcClientError, never>(() => {
              const current = activeHarness!;
              current.doneCalls.push(input);
              const mode = current.nextDoneMode;
              current.nextDoneMode = "ok";
              if (mode === "cut_before") {
                return Effect.fail(lostTransportError());
              }
              const heldUntil = current.undoWindowMs > 0 ? UNDO_UNTIL : AT;
              for (const item of input.mails) {
                const stored = current.mails.get(item.mailId);
                if (stored === undefined) continue;
                stored.revision += 1;
                stored.detail = {
                  ...stored.detail,
                  revision: stored.revision,
                  status:
                    current.undoWindowMs > 0
                      ? { state: "held", outcome: "done", undoUntil: heldUntil }
                      : { state: "closed", outcome: "done", closedAt: AT },
                };
              }
              current.publish();
              return Effect.succeed({ now: AT, undoUntil: heldUntil } satisfies MailHeldResult);
            }),
          [WS_METHODS.mailboxDelay]: (input: MailDelayInput) =>
            Effect.sync(() => {
              const current = activeHarness!;
              current.delayCalls.push(input);
              for (const mailId of input.mailIds) {
                const stored = current.mails.get(mailId);
                if (stored === undefined) continue;
                stored.revision += 1;
                stored.detail = {
                  ...stored.detail,
                  revision: stored.revision,
                  status:
                    input.until === null
                      ? { state: "open" }
                      : { state: "delayed", until: input.until },
                };
              }
              current.publish();
              return { delayed: true };
            }),
          [WS_METHODS.mailboxUndo]: (input: MailUndoInput) =>
            Effect.suspend(() => {
              const current = activeHarness!;
              current.undoCalls.push(input);
              if (current.undoTooLateOnce) {
                current.undoTooLateOnce = false;
                return Effect.fail(new MailUndoTooLateError({ mailId: input.mails[0]!.mailId }));
              }
              if (current.onUndoApply !== null) {
                current.onUndoApply(input);
                current.publish();
                for (const item of input.mails) {
                  appAtomRegistry.refresh(
                    mailboxEnvironment.mail({
                      environmentId: ENV,
                      input: { mailId: item.mailId },
                    }),
                  );
                }
                return Effect.succeed({ undone: true });
              }
              for (const item of input.mails) {
                const stored = current.mails.get(item.mailId);
                if (stored === undefined) continue;
                stored.revision += 1;
                stored.detail = {
                  ...stored.detail,
                  revision: stored.revision,
                  status: { state: "open" },
                  messages: (item.messageId === null
                    ? stored.detail.messages
                    : stored.detail.messages.filter(
                        ({ id }) => id !== item.messageId,
                      )) as MailDetail["messages"],
                };
              }
              current.publish();
              for (const item of input.mails) {
                appAtomRegistry.refresh(
                  mailboxEnvironment.mail({
                    environmentId: ENV,
                    input: { mailId: item.mailId },
                  }),
                );
              }
              return Effect.succeed({ undone: true });
            }),
          [WS_METHODS.mailboxSaveDraft]: (input: MailSaveDraftInput) =>
            Effect.sync((): MailSaveDraftResult => {
              const stored = activeHarness?.mails.get(input.mailId);
              const draft: MailReplyDraft = { reply: input.reply, savedAt: AT };
              if (stored !== undefined) {
                stored.detail = { ...stored.detail, draft };
              }
              return { outcome: "saved", draft };
            }),
          [WS_METHODS.attachmentsCreateUploadUrl]: () =>
            Effect.sync(() => {
              const attachmentId = `att-${nextIdNum++}`;
              return {
                attachmentId,
                relativeUrl: `/api/attachments/upload/${attachmentId}`,
                expiresAt: Date.parse(AT) + 60_000,
              };
            }),
          [WS_METHODS.attachmentsDelete]: () => Effect.void,
          [WS_METHODS.mailboxAddFile]: (input: {
            readonly mailId: MailId;
            readonly attachmentId: string;
            readonly name: string;
          }) =>
            Effect.sync(() => {
              activeHarness?.addedFiles.push({ mailId: input.mailId, name: input.name });
              const hex = `${nextIdNum++}`.padStart(64, "a").slice(-64);
              return {
                sha256: hex,
                name: input.name,
                mimeType: "application/pdf",
                bytes: 256,
              } as unknown as MailFile;
            }),
          [WS_METHODS.mailboxOpened]: () => Effect.void,
          [WS_METHODS.mailboxLeft]: () => Effect.void,
        });
        const prepared = yield* SubscriptionRef.make(
          Option.some({ httpBaseUrl: "https://desk.local" } as unknown as PreparedConnection),
        );
        const makeSupervisor = (envId: EnvironmentId) =>
          Effect.gen(function* () {
            const envSession = yield* SubscriptionRef.make(
              Option.some({
                client: makeClientFor(envId),
                ready: Effect.void,
              } as unknown as RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target,
              state,
              session: envSession,
              prepared,
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            });
          });
        const envSupervisor = yield* makeSupervisor(ENV);
        const officeSupervisor = yield* makeSupervisor(OFFICE_ENV);
        const supervisorFor = (envId: EnvironmentId) =>
          envId === OFFICE_ENV ? officeSupervisor : envSupervisor;
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map());
        const envRegistry = {
          entries,
          run: (id, effect) =>
            Effect.provideService(
              effect,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisorFor(id),
            ),
          followStream: (id, stream) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisorFor(id),
            ),
          stateChanges: () => SubscriptionRef.changes(state),
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "entries" | "run" | "followStream" | "stateChanges"
        >;
        return envRegistry as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      }),
    );

    const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
      appAtomRegistry.ensureNode(atom).setInitialValue(value);
      appAtomRegistry.mount(atom);
    };
    const target = new PrimaryConnectionTarget({
      environmentId: ENV,
      label: "desk",
      httpBaseUrl: "https://desk.local",
      wsBaseUrl: "wss://desk.local",
    });
    const officeTarget = new PrimaryConnectionTarget({
      environmentId: OFFICE_ENV,
      label: "Office",
      httpBaseUrl: "https://office.local",
      wsBaseUrl: "wss://office.local",
    });
    const catalogEntries = new Map<EnvironmentId, ConnectionCatalogEntry>([
      [
        ENV,
        {
          target,
          profile: Option.none(),
          enabled: true,
        },
      ],
      [
        OFFICE_ENV,
        {
          target: officeTarget,
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]);
    hold(
      connectionAtomRuntime.layer,
      Layer.mergeAll(
        envRegistryLayer,
        Layer.succeed(
          EnvironmentSessions.EnvironmentSessions,
          EnvironmentSessions.EnvironmentSessions.of({
            initialConfig: () => Stream.make(Option.none()),
            preparedConnection: () =>
              Stream.make(
                Option.some({
                  httpBaseUrl: "https://desk.local",
                } as unknown as PreparedConnection),
              ),
            transportSession: () => Stream.make(Option.none()),
            sessionGeneration: () => Stream.make(1),
            authorize: () => Effect.void,
          }),
        ),
      ) as never,
    );
    hold(mobilePreferencesAtom, AsyncResult.success({}));
    hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: catalogEntries });
    hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    hold(environmentCatalog.stateAtom(OFFICE_ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    hold(serverEnvironment.connectedProvidersAtom(ENV), []);
    hold(serverEnvironment.connectedProvidersAtom(OFFICE_ENV), []);
    hold(serverEnvironment.configValueAtom(ENV), {
      environment: {
        environmentId: ENV,
        label: "desk",
        capabilities: {
          mailbox: true,
          mailboxDelay: true,
          fileAttachments: { maxUploadBytes: 10 * 1024 * 1024 },
        },
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
    } as unknown as ServerConfig);
    hold(serverEnvironment.configValueAtom(OFFICE_ENV), {
      environment: {
        environmentId: OFFICE_ENV,
        label: "Office",
        capabilities: { mailbox: false },
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
      },
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [],
    } as unknown as ServerConfig);
    hold(
      environmentSession.sessionStateAtom(ENV),
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "session",
        },
        scopes: [AuthOrchestrationOperateScope],
      }),
    );
    hold(
      environmentSession.sessionStateAtom(OFFICE_ENV),
      AsyncResult.success({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "session",
        },
        scopes: [AuthOrchestrationOperateScope],
      }),
    );
  }
  harness.publish();
}

function makeTestNavigation(overrides?: {
  readonly navigate?: ReturnType<typeof vi.fn>;
  readonly goBack?: ReturnType<typeof vi.fn>;
  readonly setOptions?: ReturnType<typeof vi.fn>;
  readonly setParams?: ReturnType<typeof vi.fn>;
  readonly state?: {
    readonly index: number;
    readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
  };
}): NavigationProp<ParamListBase> {
  return {
    addListener: () => () => undefined,
    canGoBack: () => true,
    isFocused: () => true,
    getParent: () => undefined,
    getState: () => overrides?.state ?? { index: 0, routes: [] },
    dispatch: vi.fn(),
    goBack: overrides?.goBack ?? vi.fn(),
    navigate: overrides?.navigate ?? vi.fn(),
    setOptions: overrides?.setOptions ?? vi.fn(),
    setParams: overrides?.setParams ?? vi.fn(),
  } as unknown as NavigationProp<ParamListBase>;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReactNode) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(
      <RegistryContext value={appAtomRegistry}>
        <AppearancePreferencesProvider>{node}</AppearancePreferencesProvider>
      </RegistryContext>,
    );
  });
  return container;
}

async function flush(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function openRoute(mailId: MailId, nav?: NavigationProp<ParamListBase>) {
  const navigation =
    nav ??
    makeTestNavigation({
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
        ],
      },
    });
  return {
    navigation,
    element: (
      <NavigationContext value={navigation}>
        <MailRouteScreen
          route={
            {
              key: `mail-${mailId}`,
              name: "Mail",
              params: { environmentId: String(ENV), mailId: String(mailId) },
            } as never
          }
        />
      </NavigationContext>
    ),
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearAllBundleRowActions();
  clearBundleNotices();
  if (activeHarness !== null) {
    for (const stored of activeHarness.mails.values()) {
      clearSentMailDraft({ environmentId: ENV, mailId: stored.detail.id }, stored.detail);
    }
    activeHarness.mails.clear();
    activeHarness.publish();
  }
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("mobile mailbox bundles", () => {
  it("collapses bundled open mails into one queue row, excludes money/T3 mails, and falls back to single mail at 1", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-queue", title: "Staging deploys", message: "Deploy batch" };
    const m1 = harness.add(
      makeMail({
        title: "Deploy API",
        agent: "API Bot",
        body: "Deploy API?",
        bundle,
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Deploy Web",
        agent: "Web Bot",
        body: "Deploy Web?",
        bundle,
        questions: [yesNoQuestion("q2", "Deploy Web?")],
      }),
    );
    harness.add(
      makeMail({
        title: "Approve invoice",
        agent: "Billing Bot",
        body: "$500",
        kind: "money",
        bundle,
      }),
    );
    harness.add(
      makeMail({
        title: "T3 system notice",
        agent: "T3",
        body: "Update",
        originType: "t3",
        bundle,
      }),
    );
    installBundleRpc(harness);

    const dom = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();

    expect(dom.textContent).toContain("Staging deploys");
    expect(dom.textContent).toContain("2 asks");
    expect(dom.textContent).toContain("API Bot, Web Bot");
    expect(dom.textContent).toContain("Approve invoice");
    expect(dom.textContent).toContain("T3 system notice");
    expect(dom.textContent).not.toContain("Deploy API");
    expect(dom.textContent).not.toContain("Deploy Web");

    // Closing one mail collapses the queue row back to a single normal mail row.
    harness.updateMail(m2.detail.id, (detail) => ({
      ...detail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
    }));
    await flush();

    expect(dom.textContent).not.toContain("2 asks");
    expect(dom.textContent).toContain(m1.detail.title);
  });

  it("broadcasts shared words, routes per-row answers/notes/comments strictly, displays existing files with remove, and exposes row and composer attach menus", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-route", title: "Release checks", message: "Review both" };
    const existingFile = {
      sha256: "b".repeat(64),
      name: "report.pdf",
      mimeType: "application/pdf",
      bytes: 1200,
    } as unknown as MailFile;
    const m1 = harness.add(
      makeMail({
        title: "Check A",
        agent: "Alpha",
        body: "Inspect canary window on Alpha.",
        bundle,
        questions: [yesNoQuestion("qa", "Approve Alpha?")],
        draft: { reply: { ...EMPTY_MAIL_REPLY, files: [existingFile] }, savedAt: AT },
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Check B",
        agent: "Beta",
        body: "Inspect metrics on Beta.",
        bundle,
        questions: [yesNoQuestion("qb", "Approve Beta?")],
      }),
    );
    installBundleRpc(harness);

    const { element } = openRoute(m1.detail.id);
    const dom = await renderNode(element);
    await flush();

    // Existing file from another device is visible with Remove, and both row and composer attach menus exist.
    expect(dom.textContent).toContain("report.pdf");
    expect(dom.querySelector('[aria-label="Remove report.pdf for Alpha"]')).not.toBeNull();
    expect(dom.querySelector('[aria-label="Attach file for Alpha"]')).not.toBeNull();
    expect(dom.querySelector('[aria-label="Attach file for Beta"]')).not.toBeNull();
    const composerAttachMenu = dom.querySelector<HTMLElement>(
      '[aria-label="Attach file to a row"]',
    );
    expect(composerAttachMenu).not.toBeNull();
    expect(composerAttachMenu?.dataset.menuTitle).toBe("Attach file to…");

    // Broadcast composer text.
    const composer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!;
    await setInputValue(composer, "Ship together");

    // Pick Yes on Alpha and No on Beta.
    const alphaGroup = dom.querySelector('[role="radiogroup"][aria-label="Approve Alpha?"]')!;
    const betaGroup = dom.querySelector('[role="radiogroup"][aria-label="Approve Beta?"]')!;
    await act(async () => {
      alphaGroup.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!.click();
      betaGroup.querySelector<HTMLElement>('[role="radio"][aria-label="No"]')!.click();
    });

    // Add a private note on Alpha only.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment for Alpha"]')!.click();
    });
    const alphaNote = dom.querySelector<HTMLInputElement>('input[aria-label="Note for Alpha"]')!;
    await setInputValue(alphaNote, "Check logs first");

    // Expand Alpha and leave a text comment open when Send is clicked (pending comment settles before send).
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Approve Alpha?, Alpha"]')!.click();
    });
    await flush();
    const bodyNode = dom.querySelector<HTMLElement>("[data-enriched-markdown]")!;
    bodyNode.dataset.selectedText = "canary window";
    bodyNode.dataset.selectedStart = "8";
    bodyNode.dataset.selectedEnd = "21";
    await act(async () => {
      bodyNode.querySelector<HTMLButtonElement>('[data-selection-menu-item="Comment"]')!.click();
    });
    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!,
      "Extend to 15m",
    );

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    const [sentA, sentB] = harness.replyCalls[0]!.mails;
    expect(sentA!.mailId).toBe(m1.detail.id);
    expect(sentA!.reply.text).toBe("Check logs first\n\nShip together");
    expect(sentA!.reply.answers).toEqual({ qa: { picked: ["yes"] } });
    expect(sentA!.reply.comments.map((c) => c.text)).toEqual(["Extend to 15m"]);
    expect(sentA!.reply.files.map((f) => f.name)).toEqual(["report.pdf"]);

    expect(sentB!.mailId).toBe(m2.detail.id);
    expect(sentB!.reply.text).toBe("Ship together");
    expect(sentB!.reply.answers).toEqual({ qb: { picked: ["no"] } });
    expect(sentB!.reply.comments).toEqual([]);
    expect(sentB!.reply.files).toEqual([]);
  });

  it("invariants 1 & 5: blocks Send while a row fails to load, writes shared words only to loaded rows, and unblocks after Retry", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-load", title: "Load check" };
    const m1 = harness.add(
      makeMail({
        title: "Row 1",
        agent: "Alpha",
        body: "First",
        bundle,
        questions: [yesNoQuestion("q1", "Ship 1?")],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Row 2",
        agent: "Beta",
        body: "Second",
        bundle,
        questions: [yesNoQuestion("q2", "Ship 2?")],
      }),
    );
    harness.failGetIds.add(m2.detail.id);
    installBundleRpc(harness);

    const { element } = openRoute(m1.detail.id);
    const dom = await renderNode(element);
    await flush();

    expect(dom.textContent).toContain("Couldn't load");
    const composer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!;
    expect(composer.disabled).toBe(true);
    expect(dom.querySelector('[aria-label="Send"]')?.getAttribute("aria-disabled")).toBe("true");

    // Retry loads row 2 and unlocks the composer.
    harness.failGetIds.delete(m2.detail.id);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Retry"]')!.click();
    });
    await flush();

    expect(dom.textContent).not.toContain("Couldn't load");
    expect(composer.disabled).toBe(false);

    // Now a 3rd row joins while failing to load: typing shared words writes ONLY to loaded open rows.
    const m3 = harness.add(
      makeMail({
        title: "Row 3",
        agent: "Gamma",
        body: "Third",
        bundle,
        questions: [yesNoQuestion("q3", "Ship 3?")],
        draft: { reply: { ...EMPTY_MAIL_REPLY, text: "Saved on desktop" }, savedAt: AT },
      }),
    );
    harness.failGetIds.add(m3.detail.id);
    harness.publish();
    await flush();

    const composer3 = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 3"]')!;
    await setInputValue(composer3, "All go");
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).text).toBe(
      "All go",
    );
    expect(readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).text).toBe(
      "All go",
    );
    // Unloaded row 3's draft was NOT overwritten.
    expect(readMailDraft({ environmentId: ENV, mailId: m3.detail.id }, m3.detail).text).toBe(
      "Saved on desktop",
    );
    expect(dom.querySelector('[aria-label="Send"]')?.getAttribute("aria-disabled")).toBe("true");

    // Retry row 3: syncLoadedRows composes its private note + shared words and unlocks Send.
    harness.failGetIds.delete(m3.detail.id);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Retry"]')!.click();
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m3.detail.id }, m3.detail).text).toBe(
      "Saved on desktop\n\nAll go",
    );
  });

  it("invariants 2 & 3: splits initial drafts and drifted rows into notes, never promotes a single-row note, and aborts Send on missing shared words", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-split", title: "Split check" };
    const m1 = harness.add(
      makeMail({
        title: "Row 1",
        agent: "Alpha",
        body: "One",
        bundle,
        draft: { reply: { ...EMPTY_MAIL_REPLY, text: "Private note\n\nShared line" }, savedAt: AT },
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Row 2",
        agent: "Beta",
        body: "Two",
        bundle,
        draft: { reply: { ...EMPTY_MAIL_REPLY, text: "Shared line" }, savedAt: AT },
      }),
    );
    installBundleRpc(harness);

    const { element } = openRoute(m1.detail.id);
    const dom = await renderNode(element);
    await flush();

    const composer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!;
    expect(composer.value).toBe("Shared line");
    const alphaNote = dom.querySelector<HTMLInputElement>('input[aria-label="Note for Alpha"]')!;
    expect(alphaNote.value).toBe("Private note");

    // Another device clears row 2's draft -> shared composer drops to "" and row 1 keeps its text as a private note.
    changeMailDraft({ environmentId: ENV, mailId: m2.detail.id }, (before) => ({
      ...before,
      text: "",
    }));
    await flush();

    expect(composer.value).toBe("");
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).text).toBe(
      "Private note\n\nShared line",
    );

    // Re-set shared text, then simulate row 2 missing shared text right at send time without triggering layout resync.
    await setInputValue(composer, "Final broadcast");
    await flush();

    let capturedControl: MailBundleControl | null = null;
    function Capture() {
      capturedControl = useMailBundle(
        ENV,
        {
          id: bundle.id,
          title: bundle.title,
          leadMailId: m1.detail.id,
          queuedAt: AT,
          opened: false,
          senders: ["Alpha", "Beta"],
          isExternal: false,
          mails: [toSummary(m1), toSummary(m2)],
        },
        { onSent: () => undefined },
      );
      return null;
    }

    await renderNode(<Capture />);
    await flush();
    expect(capturedControl!.composerText).toBe("Final broadcast");

    // Mutate m2 draft out-of-band synchronously and call send() with stale on-screen text before re-render.
    changeMailDraft({ environmentId: ENV, mailId: m2.detail.id }, (before) => ({
      ...before,
      text: "Different draft",
    }));
    await act(async () => {
      await capturedControl!.send("Final broadcast", "normal");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(0);
    expect(capturedControl!.blocker?.title).toContain("Row 2");
    expect(capturedControl!.blocker?.description).toContain("doesn't have the shared reply");
    expect(capturedControl!.expandedMailIds.has(m2.detail.id)).toBe(true);
    expect(capturedControl!.composerText).toBe("");
  });

  it("invariant 4: keeps picked row action out of draft, drops on newer seq, and names every lost row on Undo", async () => {
    const harness = createHarness();
    harness.undoWindowMs = 10_000;
    const bundle: MailBundle = { id: "b-actions", title: "Action picks" };
    const m1 = harness.add(
      makeMail({
        title: "Merge PR 1",
        agent: "Alpha",
        body: "Ready to merge 1",
        bundle,
        actions: [{ id: "merge", label: "Merge now" }],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Merge PR 2",
        agent: "Beta",
        body: "Ready to merge 2",
        bundle,
        actions: [{ id: "ship", label: "Ship it" }],
      }),
    );
    installBundleRpc(harness);

    const { element } = openRoute(m1.detail.id);
    const dom = await renderNode(element);
    await flush();

    // Pick actions on both rows: stays out of mail drafts, stored in bundleRowActions.
    await act(async () => {
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Merge now"]')!.click();
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Ship it"]')!.click();
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).action).toBe(
      undefined,
    );
    expect(readBundleRowActions(ENV, bundle.id)[m1.detail.id]?.action.label).toBe("Merge now");
    expect(readBundleRowActions(ENV, bundle.id)[m2.detail.id]?.action.label).toBe("Ship it");

    // When Undo runs, simulate both rows advancing to a newer agent message without those actions.
    harness.onUndoApply = (input) => {
      for (const item of input.mails) {
        const stored = harness.mails.get(item.mailId)!;
        stored.revision += 1;
        stored.detail = {
          ...stored.detail,
          revision: stored.revision,
          status: { state: "open" },
          actions: [],
          messages: [
            stored.detail.messages[0],
            ...stored.detail.messages.slice(1).filter(({ id }) => id !== item.messageId),
            {
              id: nextMsgId(),
              seq: 2,
              at: AT,
              by: "agent",
              body: "Hold on, CI failed.",
              files: [],
            },
          ],
        };
      }
    };

    // Send both actions in one batch.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails.map(({ reply }) => reply.action?.label)).toEqual([
      "Merge now",
      "Ship it",
    ]);

    // Render queue with Undo notice and tap Undo, then re-open bundle to verify action_lost blocker names BOTH rows.
    const queueDom = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    await act(async () => {
      queueDom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!.click();
    });
    await flush();

    const reopened = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    expect(reopened.textContent).toContain("Couldn't restore 2 picked actions");
    expect(reopened.textContent).toContain('"Merge now" on "Merge PR 1"');
    expect(reopened.textContent).toContain('"Ship it" on "Merge PR 2"');
    // Both rows are expanded to show the newer agent message.
    expect(reopened.textContent).toContain("Hold on, CI failed.");
    expect(readBundleRowActions(ENV, bundle.id)).toEqual({});
  });

  it("invariant 5: handles MailMovedOnError with View row N and blocks send on snapshot drift", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-drift", title: "Drift check" };
    const m1 = harness.add(
      makeMail({
        title: "First check",
        agent: "Alpha",
        body: "Ready?",
        bundle,
        questions: [yesNoQuestion("q1", "Go 1?")],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Second check",
        agent: "Beta",
        body: "Ready?",
        bundle,
        questions: [yesNoQuestion("q2", "Go 2?")],
      }),
    );
    harness.movedOnOnce = { mailId: m2.detail.id, body: "Wait, new diff landed." };
    installBundleRpc(harness);

    const { element } = openRoute(m1.detail.id);
    const dom = await renderNode(element);
    await flush();

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Yes to all 2"]')!.click();
    });
    await flush();

    expect(dom.textContent).toContain('Beta wrote in "Second check"');
    expect(dom.querySelector('[aria-label="View row 2"]')).not.toBeNull();
    expect(dom.textContent).toContain("Wait, new diff landed.");

    // Retry sends cleanly.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Yes to all 2"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(2);

    // Click-time snapshot drift: a new mail joins between captureSendSnapshot() and send().
    const driftBundle: MailBundle = { id: "b-snap-drift", title: "Snapshot drift" };
    const s1 = harness.add(
      makeMail({ title: "Snap 1", agent: "Alpha", body: "1", bundle: driftBundle }),
    );
    const s2 = harness.add(
      makeMail({ title: "Snap 2", agent: "Beta", body: "2", bundle: driftBundle }),
    );
    harness.publish();

    let capturedControl: MailBundleControl | null = null;
    function CaptureDrift(props: { readonly summaries: ReadonlyArray<MailSummary> }) {
      capturedControl = useMailBundle(
        ENV,
        {
          id: driftBundle.id,
          title: driftBundle.title,
          leadMailId: s1.detail.id,
          queuedAt: AT,
          opened: false,
          senders: props.summaries.map((m) => m.origin.claimed.client ?? ""),
          isExternal: false,
          mails: props.summaries,
        },
        { onSent: () => undefined },
      );
      return null;
    }

    await renderNode(<CaptureDrift summaries={[toSummary(s1), toSummary(s2)]} />);
    await flush();
    const snapshotBeforeJoin = capturedControl!.captureSendSnapshot();
    const s3 = harness.add(
      makeMail({ title: "Late arrival", agent: "Gamma", body: "3", bundle: driftBundle }),
    );
    harness.publish();
    await renderNode(<CaptureDrift summaries={[toSummary(s1), toSummary(s2), toSummary(s3)]} />);
    await flush();

    await act(async () => {
      await capturedControl!.send("Ship it", "normal", snapshotBeforeJoin);
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(2);
    expect(capturedControl!.blocker?.title).toContain('"Late arrival" joined this bundle');
  });

  it("invariant 6: offers Yes to all / Yes to remaining strictly on plain 2-choice Yes/No and omits for 3-choice or policy-only rows", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-yesall", title: "Quick approvals" };
    harness.undoWindowMs = 10_000;
    const m1 = harness.add(
      makeMail({
        title: "Approve 1",
        agent: "Alpha",
        body: "One",
        bundle,
        questions: [yesNoQuestion("q1", "Proceed 1?")],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Approve 2",
        agent: "Beta",
        body: "Two",
        bundle,
        questions: [yesNoQuestion("q2", "Proceed 2?")],
      }),
    );
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    expect(dom.querySelector('[aria-label="Yes to all 2"]')).not.toBeNull();

    // Answering row 1 switches chip to "Yes to remaining 1".
    const group1 = dom.querySelector('[role="radiogroup"][aria-label="Proceed 1?"]')!;
    await act(async () => {
      group1.querySelector<HTMLElement>('[role="radio"][aria-label="No"]')!.click();
    });
    await flush();
    expect(dom.querySelector('[aria-label="Yes to remaining 1"]')).not.toBeNull();

    // Add a 3-choice row -> Yes to all disappears.
    const m3 = harness.add(
      makeMail({
        title: "Pick region",
        agent: "Gamma",
        body: "Three",
        bundle,
        questions: [
          {
            id: "q3",
            header: "Region",
            question: "Which region?",
            options: [{ label: "Yes" }, { label: "No" }, { label: "Staging" }],
          },
        ],
      }),
    );
    harness.publish();
    await flush();
    expect(dom.querySelector('[aria-label^="Yes to"]')).toBeNull();

    // Replace row 3 with a policy-only row -> still no Yes to all.
    harness.updateMail(m3.detail.id, (detail) => ({
      ...detail,
      messages: [
        {
          id: nextMsgId(),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Policy only",
          files: [],
          questions: [policyQuestion("policy-agent:r1", "Allow always?")],
        },
      ],
    }));
    await flush();
    expect(dom.querySelector('[aria-label^="Yes to"]')).toBeNull();

    // Close row 3, send Yes to remaining 1, then Undo restores drafts.
    harness.updateMail(m3.detail.id, (detail) => ({
      ...detail,
      status: { state: "closed", outcome: "done", closedAt: AT },
    }));
    await flush();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Yes to remaining 1"]')!.click();
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails.map(({ reply }) => reply.answers)).toEqual([
      { q1: { picked: ["no"] } },
      { q2: { picked: ["yes"] } },
    ]);

    const queueDom = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    await act(async () => {
      queueDom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!.click();
    });
    await flush();
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).answers).toEqual({
      q1: { picked: ["no"] },
    });
    expect(readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).answers).toEqual({
      q2: { picked: ["yes"] },
    });
  });

  it("invariant 7: notifies when 2->1 collapse drops a picked action or unsaved shared words, and Copy writes to clipboard", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-collapse", title: "Collapse check" };
    const m1 = harness.add(
      makeMail({
        title: "Keep me",
        agent: "Alpha",
        body: "First",
        bundle,
        actions: [{ id: "go", label: "Run now" }],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Leaving",
        agent: "Beta",
        body: "Second",
        bundle,
      }),
    );
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    await act(async () => {
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Run now"]')!.click();
    });
    await flush();

    // Collapse 2 -> 1 by closing m2: OpenMailBundle unmounts into MailPage and shows the drop notice.
    harness.updateMail(m2.detail.id, (detail) => ({
      ...detail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
    }));
    await flush();

    expect(dom.textContent).toContain('"Run now" wasn\'t kept');
    expect(readBundleRowActions(ENV, bundle.id)).toEqual({});

    // Now test unsaved shared words collapsing onto an unloaded surviving mail -> Copy toast.
    clearBundleNotices();
    const bundle2: MailBundle = { id: "b-collapse-copy", title: "Unsaved words" };
    const a1 = harness.add(makeMail({ title: "A1", agent: "Alpha", body: "1", bundle: bundle2 }));
    const a2 = harness.add(makeMail({ title: "A2", agent: "Beta", body: "2", bundle: bundle2 }));
    harness.publish();

    const dom2 = await renderNode(openRoute(a1.detail.id).element);
    await flush();

    const a3 = harness.add(makeMail({ title: "A3", agent: "Gamma", body: "3", bundle: bundle2 }));
    harness.failGetIds.add(a3.detail.id);
    harness.publish();
    await flush();

    const composer = dom2.querySelector<HTMLInputElement>('input[aria-label="Reply to all 3"]')!;
    await setInputValue(composer, "Important shared text");
    await flush();

    // Close a1 and a2 while a3 is unloaded -> collapses to a3, OpenMailBundle unmounts, toast appears with Copy!
    harness.failGetIds.delete(a3.detail.id);
    harness.mails.get(a1.detail.id)!.detail = {
      ...a1.detail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
    };
    harness.mails.get(a2.detail.id)!.detail = {
      ...a2.detail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
    };
    harness.publish();
    await flush();

    expect(dom2.textContent).toContain("Couldn't keep shared reply");
    expect(dom2.textContent).toContain("Important shared text");
    await act(async () => {
      dom2.querySelector<HTMLElement>('[aria-label="Copy"]')!.click();
    });
    await flush();

    expect(await Clipboard.getStringAsync()).toBe("Important shared text");
    expect(dom2.textContent).not.toContain("Couldn't keep shared reply");
  });

  it("invariant 8: shows unclear connection warning on cut and reuses messageIds without double-sending on retry", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-unclear", title: "Flaky link" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "1", bundle }));
    const m2 = harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "2", bundle }));
    harness.nextReplyMode = "cut_after";
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    const composer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!;
    await setInputValue(composer, "Go live");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(dom.textContent).toContain("Lost the connection while sending");
    expect(harness.replyCalls).toHaveLength(1);
    const firstIds = harness.replyCalls[0]!.mails.map(({ messageId }) => messageId);

    // Retry Send: reuses exact same messageIds and settles cleanly without double-sending.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(2);
    expect(harness.replyCalls[1]!.mails.map(({ messageId }) => messageId)).toEqual(firstIds);
    expect(
      harness.mails.get(m1.detail.id)!.detail.messages.filter((msg) => msg.by === "user"),
    ).toHaveLength(1);
    expect(
      harness.mails.get(m2.detail.id)!.detail.messages.filter((msg) => msg.by === "user"),
    ).toHaveLength(1);
  });

  it("supports policy-only stay-open, combined choices, original toggle, note limit, BundleCommentStrip Clear+Undo, Done+Undo, Put off+Undo, and Details pane", async () => {
    const harness = createHarness();
    harness.undoWindowMs = 10_000;
    const bundle: MailBundle = { id: "b-rich", title: "Full features" };
    const t1 = ThreadId.make("00000000-0000-4000-8000-000000009001");
    const m1 = harness.add(
      makeMail({
        title: "Summary title 1",
        originalTitle: "Original raw title 1",
        agent: "Alpha",
        body: "Raw original body 1",
        projectTitle: "Core",
        risk: "medium",
        threadId: t1,
        written: {
          title: "Summary title 1",
          message: "Summarized body 1",
          writtenBy: "Screener",
        },
        bundle,
        questions: [
          yesNoQuestion("qa", "Ship A?"),
          policyQuestion("policy-agent:a", "Always ship A?"),
        ],
        combined: [{ label: "Ship + Always", answers: { qa: ["yes"] } }],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Summary title 2",
        agent: "Beta",
        body: "Body 2",
        projectTitle: "Core",
        risk: "high",
        threadId: t1,
        bundle,
        questions: [
          yesNoQuestion("qb", "Ship B?"),
          policyQuestion("policy-agent:b", "Always ship B?"),
        ],
      }),
    );
    installBundleRpc(harness);

    const goBack = vi.fn();
    type HeaderRightItem = {
      readonly type?: string;
      readonly menu?: {
        readonly items?: ReadonlyArray<{
          readonly title?: string;
          readonly onPress?: () => void;
        }>;
      };
    };
    const headerRightRef: { current: (() => ReadonlyArray<HeaderRightItem>) | null } = {
      current: null,
    };
    const setOptions = vi.fn(
      (opts: { readonly unstable_headerRightItems?: () => ReadonlyArray<HeaderRightItem> }) => {
        if (opts.unstable_headerRightItems) {
          headerRightRef.current = opts.unstable_headerRightItems;
        }
      },
    );
    const nav = makeTestNavigation({
      goBack,
      setOptions,
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(m1.detail.id) } },
        ],
      },
    });

    const dom = await renderNode(openRoute(m1.detail.id, nav).element);
    await flush();

    // Original / summarized toggle inside expanded row 1.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Ship A?, Alpha"]')!.click();
    });
    await flush();
    expect(dom.textContent).toContain("Summarized body 1");
    const originalButton = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.textContent?.includes("Original message"),
    )!;
    await act(async () => {
      originalButton.click();
    });
    await flush();
    expect(dom.textContent).toContain("Showing original message");
    expect(dom.textContent).toContain("Raw original body 1");

    // Per-row note character limit error.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment for Alpha"]')!.click();
    });
    const noteInput = dom.querySelector<HTMLInputElement>('input[aria-label="Note for Alpha"]')!;
    await setInputValue(noteInput, "x".repeat(MAIL_REPLY_MAX_CHARS + 5));
    await flush();
    expect(dom.textContent).toContain("Too long for one message.");

    // Combined answer chip selects its answer.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Ship + Always"]')!.click();
    });
    await flush();
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).answers).toEqual({
      qa: { picked: ["yes"] },
    });
    // Toggle off combined chip so we can test policy-only stay-open.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Ship + Always"]')!.click();
    });

    // Policy-only answers across both rows keep the bundle open on Send (goBack NOT called).
    const policySections = Array.from(dom.querySelectorAll('[aria-label="Policy agent"]'));
    expect(policySections).toHaveLength(2);
    for (const section of policySections) {
      await act(async () => {
        section.querySelector<HTMLElement>('[role="radio"][aria-label="Always"]')!.click();
      });
    }
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(1);
    expect(goBack).not.toHaveBeenCalled();

    // Undo the policy-only reply cleanly.
    await act(async () => {
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!.click();
    });
    await flush();
    expect(harness.undoCalls).toHaveLength(1);

    // Clear comments across rows via BundleCommentStrip and restore via Undo.
    changeMailDraft({ environmentId: ENV, mailId: m1.detail.id }, (before) => ({
      ...before,
      comments: [
        {
          id: "c-a",
          seq: 1,
          on: {
            what: "text",
            file: null,
            quote: "Summarized",
            start: 0,
            end: 10,
            prefix: "",
            suffix: "",
          },
          text: "Comment A",
        },
      ],
    }));
    changeMailDraft({ environmentId: ENV, mailId: m2.detail.id }, (before) => ({
      ...before,
      comments: [
        {
          id: "c-b",
          seq: 1,
          on: {
            what: "text",
            file: null,
            quote: "Body 2",
            start: 0,
            end: 6,
            prefix: "",
            suffix: "",
          },
          text: "Comment B",
        },
      ],
    }));
    await flush();
    expect(dom.textContent).toContain("2 comments ready");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Clear"]')!.click();
    });
    await flush();
    expect(dom.textContent).toContain("Removed 2 comments");
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).comments).toEqual(
      [],
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!.click();
    });
    await flush();
    expect(
      readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).comments[0]?.text,
    ).toBe("Comment A");
    expect(
      readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).comments[0]?.text,
    ).toBe("Comment B");

    // Put off via AppBar menu delays both mails in one call, and Undo brings both back.
    const headerItems = headerRightRef.current?.() ?? [];
    const delayMenu = headerItems.find((item) => item.type === "menu")?.menu?.items?.[0];
    expect(delayMenu).toBeDefined();
    await act(async () => {
      delayMenu!.onPress?.();
    });
    await flush();
    expect(harness.delayCalls).toHaveLength(1);
    expect(harness.delayCalls[0]!.mailIds).toEqual([m1.detail.id, m2.detail.id]);

    const queueDom = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    await act(async () => {
      queueDom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!.click();
    });
    await flush();
    expect(harness.delayCalls).toHaveLength(2);
    expect(harness.delayCalls[1]!.until).toBeNull();

    // Done + Undo on a question-free bundle.
    const doneBundle: MailBundle = { id: "b-done", title: "FYI updates" };
    const d1 = harness.add(
      makeMail({ title: "FYI 1", agent: "Alpha", body: "Done 1", bundle: doneBundle }),
    );
    const d2 = harness.add(
      makeMail({ title: "FYI 2", agent: "Beta", body: "Done 2", bundle: doneBundle }),
    );
    harness.publish();
    const doneDom = await renderNode(openRoute(d1.detail.id).element);
    await flush();
    await act(async () => {
      doneDom.querySelector<HTMLElement>('[aria-label="Done"]')!.click();
    });
    await flush();
    expect(harness.doneCalls).toHaveLength(1);
    expect(harness.doneCalls[0]!.mails.map(({ mailId }) => mailId)).toEqual([
      d1.detail.id,
      d2.detail.id,
    ]);
    const queueAfterDone = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    await act(async () => {
      queueAfterDone.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]')!.click();
    });
    await flush();
    expect(harness.undoCalls).toHaveLength(2);

    // MailBundleDetailsPane deduplicates Machines, Projects, Risks, and Threads.
    const detailsDom = await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailBundleDetailsPane
          environmentId={ENV}
          rows={[
            {
              index: 0,
              summary: toSummary(m1),
              agent: "Alpha",
              detail: m1.detail,
              isLoading: false,
              hasError: false,
              shownMessages: m1.detail.messages,
              seen: 1,
              openQuestions: [],
              draft: EMPTY_MAIL_REPLY,
              action: undefined,
              note: "",
              noteLimitError: null,
              uploads: [],
              usersTurn: true,
            },
            {
              index: 1,
              summary: toSummary(m2),
              agent: "Beta",
              detail: m2.detail,
              isLoading: false,
              hasError: false,
              shownMessages: m2.detail.messages,
              seen: 1,
              openQuestions: [],
              draft: EMPTY_MAIL_REPLY,
              action: undefined,
              note: "",
              noteLimitError: null,
              uploads: [],
              usersTurn: true,
            },
          ]}
        />
      </NavigationContext>,
    );
    await flush();
    expect(detailsDom.textContent?.match(/desk/g)).toHaveLength(1);
    expect(detailsDom.textContent?.match(/Core/g)).toHaveLength(1);
    expect(detailsDom.textContent).toContain("medium");
    expect(detailsDom.textContent).toContain("high");
    expect(detailsDom.textContent).toContain("Threads");
    expect(detailsDom.textContent?.match(/Deploy thread/g)).toHaveLength(1);
  });

  it("attaches files from a row paperclip and composer Attach file to… menu strictly to the target row, gates Send while uploading, and enforces file limits", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-attach", title: "Attach checks" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "One", bundle }));
    const m2 = harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Two", bundle }));
    installBundleRpc(harness);

    let finishUpload: ((result: Awaited<ReturnType<FileSystem.File["upload"]>>) => void) | null =
      null;
    vi.spyOn(FileSystem.File.prototype, "upload").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
    );
    const docPicker = vi.spyOn(DocumentPicker, "getDocumentAsync").mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000001.pdf",
          name: "beta-row.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    const composer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!;
    await setInputValue(composer, "Attached for Beta");

    const row2FilesButton = dom.querySelector<HTMLButtonElement>(
      '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
    );
    expect(row2FilesButton).not.toBeNull();
    await act(async () => {
      row2FilesButton!.click();
    });
    await flush();

    expect(dom.textContent).toContain("beta-row.pdf");
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Send"]')?.getAttribute("aria-disabled"),
    ).toBe("true");

    await act(async () => {
      finishUpload?.({ status: 200, body: "", headers: {} });
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).files).toEqual(
      [],
    );
    expect(
      readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).files.map(
        ({ name }) => name,
      ),
    ).toEqual(["beta-row.pdf"]);

    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000002.pdf",
          name: "composer-beta.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    const composerRow2Files = dom.querySelector<HTMLButtonElement>(
      `[aria-label="Attach file to a row"] [data-menu-action="files:${m2.detail.id}"]`,
    );
    expect(composerRow2Files).not.toBeNull();
    await act(async () => {
      composerRow2Files!.click();
    });
    await flush();
    await act(async () => {
      finishUpload?.({ status: 200, body: "", headers: {} });
    });
    await flush();

    expect(
      readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).files.map(
        ({ name }) => name,
      ),
    ).toEqual(["beta-row.pdf", "composer-beta.pdf"]);
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail).files).toEqual(
      [],
    );

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails[0]!.reply.files).toEqual([]);
    expect(harness.replyCalls[0]!.mails[1]!.reply.files.map(({ name }) => name)).toEqual([
      "beta-row.pdf",
      "composer-beta.pdf",
    ]);

    // Exceeding MAIL_REPLY_MAX_FILES surfaces the composer notice and rejects the extra file.
    const fullFiles = Array.from({ length: MAIL_REPLY_MAX_FILES }, (_, index) => ({
      sha256: `${index}`.padStart(64, "c").slice(-64),
      name: `f-${index}.pdf`,
      mimeType: "application/pdf",
      bytes: 100,
    })) as unknown as ReadonlyArray<MailFile>;
    const fullBundle: MailBundle = { id: "b-attach-limit", title: "Full files" };
    const f1 = harness.add(
      makeMail({
        title: "Full 1",
        agent: "Alpha",
        body: "1",
        bundle: fullBundle,
        draft: { reply: { ...EMPTY_MAIL_REPLY, files: fullFiles }, savedAt: AT },
      }),
    );
    harness.add(makeMail({ title: "Full 2", agent: "Beta", body: "2", bundle: fullBundle }));
    harness.publish();

    const limitDom = await renderNode(openRoute(f1.detail.id).element);
    await flush();
    await act(async () => {
      limitDom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Alpha"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();
    expect(limitDom.textContent).toContain(String(MAIL_REPLY_MAX_FILES));
  });

  it("keeps the picker error visible when a valid file and an oversized file are picked together", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-mixed-pick", title: "Mixed pick" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "One", bundle }));
    const m2 = harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Two", bundle }));
    installBundleRpc(harness);

    vi.spyOn(FileSystem.File.prototype, "upload").mockResolvedValue({
      status: 200,
      body: "",
      headers: {},
    });
    const docPicker = vi.spyOn(DocumentPicker, "getDocumentAsync").mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000010.pdf",
          name: "small.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000011.bin",
          name: "huge.bin",
          mimeType: "application/octet-stream",
          size: 64 * 1024 * 1024,
          lastModified: Date.parse(AT),
        },
      ],
    });

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    expect(dom.textContent).toContain("huge.bin");
    expect(
      readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).files.map(
        ({ name }) => name,
      ),
    ).toEqual(["small.pdf"]);

    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000012.pdf",
          name: "small-2.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000013.bin",
          name: "huge-2.bin",
          mimeType: "application/octet-stream",
          size: 64 * 1024 * 1024,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          `[aria-label="Attach file to a row"] [data-menu-action="files:${m2.detail.id}"]`,
        )!
        .click();
    });
    await flush();

    expect(dom.textContent).toContain("huge-2.bin");
    expect(
      readMailDraft({ environmentId: ENV, mailId: m2.detail.id }, m2.detail).files.map(
        ({ name }) => name,
      ),
    ).toEqual(["small.pdf", "small-2.pdf"]);
  });

  it("releases persisted picker copies after upload, failure, cancellation, and refusal without touching external originals", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-release-copy", title: "Release copies" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "One", bundle }));
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Two", bundle }));
    installBundleRpc(harness);

    const externalOriginal = new FileSystem.File("file:///external/user-docs/report.pdf");
    externalOriginal.create();

    const copiedUris: Array<string> = [];
    const originalCopy = FileSystem.File.prototype.copy;
    vi.spyOn(FileSystem.File.prototype, "copy").mockImplementation(async function (
      this: FileSystem.File,
      destination: FileSystem.Directory | FileSystem.File,
    ) {
      copiedUris.push(destination.uri);
      return originalCopy.call(this, destination);
    });

    const resolvers: Array<
      (result: Awaited<ReturnType<FileSystem.File["upload"]>> | Error) => void
    > = [];
    vi.spyOn(FileSystem.File.prototype, "upload").mockImplementation(
      (_url, options?: { readonly signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          options?.signal?.addEventListener("abort", onAbort, { once: true });
          resolvers.push((outcome) => {
            options?.signal?.removeEventListener("abort", onAbort);
            if (outcome instanceof Error) reject(outcome);
            else resolve(outcome);
          });
        }),
    );

    const docPicker = vi.spyOn(DocumentPicker, "getDocumentAsync");
    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: externalOriginal.uri,
          name: "report.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    const uploadedCopy = copiedUris.at(-1)!;
    expect(new FileSystem.File(uploadedCopy).exists).toBe(true);
    await act(async () => {
      resolvers.shift()?.({ status: 200, body: "", headers: {} });
    });
    await flush();
    expect(new FileSystem.File(uploadedCopy).exists).toBe(false);
    expect(externalOriginal.exists).toBe(true);

    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: externalOriginal.uri,
          name: "fails.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    const failedCopy = copiedUris.at(-1)!;
    expect(new FileSystem.File(failedCopy).exists).toBe(true);
    await act(async () => {
      resolvers.shift()?.({ status: 500, body: "", headers: {} });
    });
    await flush();
    expect(new FileSystem.File(failedCopy).exists).toBe(false);
    expect(externalOriginal.exists).toBe(true);

    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: externalOriginal.uri,
          name: "cancel-me.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    const cancelledCopy = copiedUris.at(-1)!;
    expect(new FileSystem.File(cancelledCopy).exists).toBe(true);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Remove cancel-me.pdf for Beta"]')!.click();
    });
    await flush();
    expect(new FileSystem.File(cancelledCopy).exists).toBe(false);
    expect(externalOriginal.exists).toBe(true);

    const beforeQueuedCount = copiedUris.length;
    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [1, 2, 3, 4].map((index) => ({
        uri: externalOriginal.uri,
        name: `batch-${index}.pdf`,
        mimeType: "application/pdf",
        size: 256,
        lastModified: Date.parse(AT),
      })),
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Alpha"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    const queuedCopies = copiedUris.slice(beforeQueuedCount);
    expect(queuedCopies).toHaveLength(4);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Remove batch-4.pdf for Alpha"]')!.click();
    });
    await flush();
    await act(async () => {
      while (resolvers.length > 0) {
        resolvers.shift()?.({ status: 200, body: "", headers: {} });
      }
    });
    await flush();
    for (const uri of queuedCopies) {
      expect(new FileSystem.File(uri).exists).toBe(false);
    }

    const fullFiles = Array.from({ length: MAIL_REPLY_MAX_FILES }, (_, index) => ({
      sha256: `${index}`.padStart(64, "d").slice(-64),
      name: `full-${index}.pdf`,
      mimeType: "application/pdf",
      bytes: 100,
    })) as unknown as ReadonlyArray<MailFile>;
    const fullBundle: MailBundle = { id: "b-refuse-copy", title: "Refuse copies" };
    const f1 = harness.add(
      makeMail({
        title: "Full 1",
        agent: "Alpha",
        body: "1",
        bundle: fullBundle,
        draft: { reply: { ...EMPTY_MAIL_REPLY, files: fullFiles }, savedAt: AT },
      }),
    );
    harness.add(makeMail({ title: "Full 2", agent: "Beta", body: "2", bundle: fullBundle }));
    harness.publish();

    const beforeRefuseCount = copiedUris.length;
    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: externalOriginal.uri,
          name: "extra.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    const limitDom = await renderNode(openRoute(f1.detail.id).element);
    await flush();
    await act(async () => {
      limitDom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Alpha"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();
    for (const uri of copiedUris.slice(beforeRefuseCount)) {
      expect(new FileSystem.File(uri).exists).toBe(false);
    }
    expect(externalOriginal.exists).toBe(true);
    externalOriginal.delete();
  });

  it("keeps the bundle open when the lead mail leaves with 2+ open, falls back to the 1 remaining mail, offers unsaved shared words for any unloaded open row, and switches cleanly to another mail", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-lead-leave", title: "Three-row batch" };
    const a = harness.add(makeMail({ title: "Mail A", agent: "Alpha", body: "Body A", bundle }));
    const b = harness.add(makeMail({ title: "Mail B", agent: "Beta", body: "Body B", bundle }));
    const c = harness.add(makeMail({ title: "Mail C", agent: "Gamma", body: "Body C", bundle }));
    const unrelated = harness.add(
      makeMail({ title: "Unrelated Mail X", agent: "Delta", body: "Standalone X" }),
    );
    installBundleRpc(harness);

    const setParams = vi.fn();
    const nav = makeTestNavigation({
      setParams,
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(a.detail.id) } },
        ],
      },
    });
    const dom = await renderNode(openRoute(a.detail.id, nav).element);
    await flush();

    const composer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 3"]')!;
    await setInputValue(composer, "Keep going together");
    await flush();

    // A closes while B and C remain open: stay on bundle with 2 rows and sync route params in place.
    harness.updateMail(a.detail.id, (detail) => ({
      ...detail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
    }));
    await flush();

    const composer2 = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]');
    expect(composer2).not.toBeNull();
    expect(composer2?.value).toBe("Keep going together");
    expect(dom.textContent).not.toContain("This mail is already closed");
    expect(setParams).toHaveBeenCalledWith({
      environmentId: String(ENV),
      mailId: String(b.detail.id),
    });

    // B also closes leaving only C: switch to C's single-mail page, not A's closed page.
    harness.updateMail(b.detail.id, (detail) => ({
      ...detail,
      status: { state: "closed", outcome: "answered", closedAt: AT },
    }));
    await flush();

    expect(dom.querySelector('input[aria-label="Reply to Gamma"]')).not.toBeNull();
    expect(dom.textContent).toContain("Mail C");
    expect(setParams).toHaveBeenCalledWith({
      environmentId: String(ENV),
      mailId: String(c.detail.id),
    });

    // Switching the route to an unrelated mail renders that mail rather than sticking on the old bundle.
    const bundle2: MailBundle = { id: "b-lead-switch", title: "Switch batch" };
    const s1 = harness.add(makeMail({ title: "S1", agent: "Alpha", body: "1", bundle: bundle2 }));
    harness.add(makeMail({ title: "S2", agent: "Beta", body: "2", bundle: bundle2 }));
    harness.publish();
    await renderNode(openRoute(s1.detail.id, nav).element);
    await flush();
    expect(dom.querySelector('input[aria-label="Reply to all 2"]')).not.toBeNull();
    await renderNode(openRoute(unrelated.detail.id, nav).element);
    await flush();
    expect(dom.querySelector('input[aria-label="Reply to Delta"]')).not.toBeNull();

    // Offer Copy for unsaved shared words whenever ANY open row never received them (even if 2+ remain).
    clearBundleNotices();
    const bundle3: MailBundle = { id: "b-unloaded-two-left", title: "Unloaded row copy" };
    const u1 = harness.add(makeMail({ title: "U1", agent: "Alpha", body: "1", bundle: bundle3 }));
    harness.add(makeMail({ title: "U2", agent: "Beta", body: "2", bundle: bundle3 }));
    harness.publish();
    await renderNode(openRoute(u1.detail.id).element);
    await flush();
    const u3 = harness.add(makeMail({ title: "U3", agent: "Gamma", body: "3", bundle: bundle3 }));
    harness.failGetIds.add(u3.detail.id);
    harness.publish();
    await flush();
    const uComposer = dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 3"]')!;
    await setInputValue(uComposer, "Shared note not on U3");
    await flush();

    // Navigate away while U2 and U3 are both still open (U3 never loaded/received the shared words).
    await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    expect(dom.textContent).toContain("Couldn't keep shared reply");
    expect(dom.textContent).toContain("Shared note not on U3");
  });

  it("shows connection-cut notices in the list, replaces repeats, clears on settle or delivery, and uses plural wording on unclear Done", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-scoped-notice", title: "Scoped cut" };
    const m1 = harness.add(makeMail({ title: "S1", agent: "Alpha", body: "1", bundle }));
    harness.add(makeMail({ title: "S2", agent: "Beta", body: "2", bundle }));
    harness.nextReplyMode = "cut_before";
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!,
      "Try send",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(dom.textContent).toContain("Lost the connection while sending");

    harness.nextReplyMode = "cut_before";
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(dom.textContent?.match(/Lost the connection while sending/g)).toHaveLength(1);

    await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    expect(dom.textContent).toContain("Lost the connection while sending");

    await renderNode(openRoute(m1.detail.id).element);
    await flush();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(dom.textContent).not.toContain("Lost the connection while sending");

    const deliveredBundle: MailBundle = { id: "b-cut-after-clear", title: "Cut after clear" };
    const c1 = harness.add(
      makeMail({ title: "C1", agent: "Alpha", body: "1", bundle: deliveredBundle }),
    );
    harness.add(makeMail({ title: "C2", agent: "Beta", body: "2", bundle: deliveredBundle }));
    harness.nextReplyMode = "cut_after";
    harness.publish();
    await renderNode(openRoute(c1.detail.id).element);
    await flush();
    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!,
      "Went through",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(dom.textContent).toContain("Lost the connection while sending");

    await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    expect(dom.textContent).toContain("Lost the connection while sending");

    await act(async () => {
      harness.publish();
    });
    await flush();
    expect(dom.textContent).not.toContain("Lost the connection while sending");

    const doneBundle: MailBundle = { id: "b-scoped-done", title: "Done cut" };
    const d1 = harness.add(
      makeMail({ title: "D1", agent: "Alpha", body: "1", bundle: doneBundle }),
    );
    harness.add(makeMail({ title: "D2", agent: "Beta", body: "2", bundle: doneBundle }));
    harness.nextDoneMode = "cut_before";
    harness.publish();
    const doneDom = await renderNode(openRoute(d1.detail.id).element);
    await flush();
    await act(async () => {
      doneDom.querySelector<HTMLElement>('[aria-label="Done"]')!.click();
    });
    await flush();
    expect(doneDom.textContent).toContain("Lost the connection while sending");
    expect(doneDom.textContent).toContain("These mails may be closed already.");
  });

  it("shows signed-only delivery wait in collapsed and expanded bundle rows without an Environments link", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-signed-only", title: "Signed waits" };
    const m1 = harness.add(
      makeMail({
        title: "Signed row",
        agent: "Alpha",
        body: "Approve?",
        bundle,
        extraMessages: [
          {
            id: nextMsgId(),
            seq: 2,
            at: AT,
            by: "user",
            lastSeen: 1,
            surface: "mobile",
            reply: { ...EMPTY_MAIL_REPLY, text: "Approved" },
            delivery: {
              reached: "not_yet",
              waits: {
                reason: "signed_only",
                thread: {
                  environmentId: OFFICE_ENV,
                  threadId: ThreadId.make("thread-signed-bundle"),
                },
              },
            },
          } as MailMessageView,
        ],
      }),
    );
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Check", bundle }));
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    // Collapsed row shows signed_only wait without Environments link.
    expect(dom.textContent).toContain("Waiting: Office takes only signed messages");
    expect(dom.querySelector('[role="button"][aria-label="Open environments"]')).toBeNull();

    // Expanded row also shows signed_only wait without Environments link.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Signed row, Alpha"]')!.click();
    });
    await flush();
    expect(dom.textContent).toContain("Waiting: Office takes only signed messages");
    expect(dom.querySelector('[role="button"][aria-label="Open environments"]')).toBeNull();
  });

  it("scrolls to the blocker card and announces it to screen readers on every blocked send", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-blocker-scroll", title: "Blocker scroll" };
    const m1 = harness.add(
      makeMail({
        title: "Row 1",
        agent: "Alpha",
        body: "1",
        bundle,
        questions: [yesNoQuestion("q1", "Ship 1?")],
      }),
    );
    harness.add(
      makeMail({
        title: "Row 2",
        agent: "Beta",
        body: "2",
        bundle,
        questions: [yesNoQuestion("q2", "Ship 2?")],
      }),
    );
    installBundleRpc(harness);

    const announceSpy = vi.spyOn(AccessibilityInfo, "announceForAccessibility");
    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    // Answer row 1 only so row 2 is empty and Send triggers a blocker.
    await act(async () => {
      dom
        .querySelector('[role="radiogroup"][aria-label="Ship 1?"]')!
        .querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!
        .click();
    });
    const scrollView = dom.querySelector<HTMLElement>("[data-scroll-view]")!;
    scrollView.dataset.scrollY = "600";

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(dom.textContent).toContain("has nothing to send");
    expect(scrollView.dataset.scrollY).toBe("0");
    expect(announceSpy).toHaveBeenCalledTimes(1);
    expect(announceSpy.mock.calls[0]?.[0]).toContain("has nothing to send");

    // Pressing Send a second time with the same blocker re-scrolls and re-announces.
    scrollView.dataset.scrollY = "500";
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(scrollView.dataset.scrollY).toBe("0");
    expect(announceSpy).toHaveBeenCalledTimes(2);
  });

  it("shows every mailbox notice once, in the list when visible and on the page when the tablet list is closed", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-split-notice", title: "Split notices" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "1", bundle }));
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "2", bundle }));
    const solo = harness.add(makeMail({ title: "Solo", agent: "Gamma", body: "Solo body" }));
    harness.nextReplyMode = "cut_before";
    installBundleRpc(harness);

    const splitLayout = deriveLayout({ width: 1180, height: 820 });
    expect(splitLayout.usesSplitView).toBe(true);
    const workspaceValue = {
      layout: splitLayout,
      startNewTask: () => undefined,
      registerWorkspaceInspector: () => () => undefined,
      setPrimarySidebarSearchQuery: () => undefined,
      showInspector: () => undefined,
      toggleAuxiliaryPane: () => undefined,
      togglePrimarySidebar: () => undefined,
      revealPrimarySidebar: () => undefined,
      setPrimarySidebarVisible: () => undefined,
      openWorkspaceTab: () => undefined,
      setAuxiliaryPaneWidth: () => undefined,
      nativeInspectorWidth: 0,
      setNativeInspectorWidth: () => undefined,
    };
    const makePaneState = (primarySidebarPreferredVisible: boolean) => ({
      panes: deriveWorkspacePaneLayout({
        layout: splitLayout,
        viewportWidth: 1180,
        primarySidebarPreferredVisible,
        auxiliaryPanePreferredVisible: false,
      }),
      fileInspector: deriveFileInspectorPaneLayout({
        layout: splitLayout,
        viewportWidth: 1180,
      }),
      primarySidebarSearchQuery: "",
      sidebarToggleable: true,
      sidebarByOrientation: null,
    });

    pushBundleNotice({
      tone: "warning",
      title: "Couldn't keep shared reply",
      description: "Saved tablet words",
      copyText: "Saved tablet words",
      copyLabel: "Copy",
    });

    const dom = await renderNode(
      <AdaptiveWorkspaceContext value={workspaceValue}>
        <WorkspacePaneStateContext value={makePaneState(true)}>
          <div data-pane="list">
            <NavigationContext value={makeTestNavigation()}>
              <MailboxScreen sidebar />
            </NavigationContext>
          </div>
          <div data-pane="bundle">{openRoute(m1.detail.id).element}</div>
          <div data-pane="solo">{openRoute(solo.detail.id).element}</div>
        </WorkspacePaneStateContext>
      </AdaptiveWorkspaceContext>,
    );
    await flush();

    expect(dom.textContent?.match(/Couldn't keep shared reply/g)).toHaveLength(1);
    expect(dom.querySelector('[data-pane="list"]')!.textContent).toContain(
      "Couldn't keep shared reply",
    );
    expect(dom.querySelector('[data-pane="bundle"]')!.textContent).not.toContain(
      "Couldn't keep shared reply",
    );
    expect(dom.querySelector('[data-pane="solo"]')!.textContent).not.toContain(
      "Couldn't keep shared reply",
    );

    const bundlePane = dom.querySelector('[data-pane="bundle"]')!;
    await setInputValue(
      bundlePane.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!,
      "Split send",
    );
    await act(async () => {
      bundlePane.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(dom.textContent?.match(/Lost the connection while sending/g)).toHaveLength(1);
    expect(dom.querySelector('[data-pane="list"]')!.textContent).toContain(
      "Lost the connection while sending",
    );

    await renderNode(
      <AdaptiveWorkspaceContext value={workspaceValue}>
        <WorkspacePaneStateContext value={makePaneState(false)}>
          <div data-pane="list">
            <NavigationContext value={makeTestNavigation()}>
              <MailboxScreen sidebar />
            </NavigationContext>
          </div>
          <div data-pane="bundle">{openRoute(m1.detail.id).element}</div>
        </WorkspacePaneStateContext>
      </AdaptiveWorkspaceContext>,
    );
    await flush();

    expect(dom.querySelector('[data-pane="list"]')!.textContent).not.toContain(
      "Couldn't keep shared reply",
    );
    expect(dom.querySelector('[data-pane="bundle"]')!.textContent).toContain(
      "Couldn't keep shared reply",
    );
    expect(dom.querySelector('[data-pane="bundle"]')!.textContent).toContain("Saved tablet words");
    expect(dom.querySelector('[data-pane="bundle"]')!.textContent).toContain(
      "Lost the connection while sending",
    );
  });

  it("shows upload failure notices in the list when a bundle or single-mail upload fails after leaving the page", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-leave-upload", title: "Upload after leave" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "1", bundle }));
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "2", bundle }));
    const solo = harness.add(makeMail({ title: "Solo upload", agent: "Gamma", body: "Solo" }));
    installBundleRpc(harness);

    let finishUpload: ((result: Awaited<ReturnType<FileSystem.File["upload"]>>) => void) | null =
      null;
    vi.spyOn(FileSystem.File.prototype, "upload").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
    );
    const docPicker = vi.spyOn(DocumentPicker, "getDocumentAsync");

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();
    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000050.pdf",
          name: "late-row.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    await act(async () => {
      finishUpload?.({ status: 500, body: "", headers: {} });
    });
    await flush();
    expect(dom.textContent).toContain('"late-row.pdf" couldn\'t be attached');

    clearBundleNotices();
    await renderNode(openRoute(solo.detail.id).element);
    await flush();
    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000051.pdf",
          name: "late-solo.pdf",
          mimeType: "application/pdf",
          size: 256,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Add attachment"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    await renderNode(
      <NavigationContext value={makeTestNavigation()}>
        <MailboxScreen />
      </NavigationContext>,
    );
    await flush();
    await act(async () => {
      finishUpload?.({ status: 500, body: "", headers: {} });
    });
    await flush();
    expect(dom.textContent).toContain('"late-solo.pdf" couldn\'t be attached');
  });

  it("keeps pull-to-refresh active while bundle mail refreshes are in flight", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-refresh", title: "Pull refresh" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "1", bundle }));
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "2", bundle }));
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    const refreshButton = dom.querySelector<HTMLButtonElement>("[data-refresh-control]");
    expect(refreshButton).not.toBeNull();
    expect(refreshButton?.dataset.refreshing).toBe("false");

    harness.holdGetResolvers.set(m1.detail.id, () => undefined);
    await act(async () => {
      refreshButton!.click();
    });
    await flush();
    expect(refreshButton?.dataset.refreshing).toBe("true");

    const release = harness.holdGetResolvers.get(m1.detail.id);
    harness.holdGetResolvers.delete(m1.detail.id);
    await act(async () => {
      release?.();
    });
    await flush();
    expect(refreshButton?.dataset.refreshing).toBe("false");
  });

  it("scrolls to the specific question node when tapping a question comment in BundleCommentStrip", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-question-scroll", title: "Question scroll" };
    const q1: OpenMailQuestion = {
      id: "q-first",
      header: "First",
      question: "Which region first?",
      options: [
        { label: "US", value: "us" },
        { label: "EU", value: "eu" },
        { label: "AP", value: "ap" },
      ],
    };
    const q2: OpenMailQuestion = {
      id: "q-second",
      header: "Second",
      question: "Which cluster second?",
      options: [
        { label: "Alpha", value: "a" },
        { label: "Beta", value: "b" },
        { label: "Gamma", value: "g" },
      ],
    };
    const m1 = harness.add(
      makeMail({
        title: "Multi-question row",
        agent: "Alpha",
        body: "Pick both",
        bundle,
        questions: [q1, q2],
        draft: {
          reply: {
            ...EMPTY_MAIL_REPLY,
            comments: [
              {
                id: "c-q2",
                seq: 1,
                on: { what: "question", question: "q-second" },
                text: "Clarify cluster choice",
              },
            ],
          },
          savedAt: AT,
        },
      }),
    );
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Second", bundle }));
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    // Assign synthetic vertical positions: row root at y=100, q2 section subtree at y=520.
    const rowHeaderButton = dom.querySelector<HTMLElement>(
      '[role="button"][aria-label="Multi-question row, Alpha"]',
    )!;
    const q2TextNode = Array.from(dom.querySelectorAll<HTMLElement>("span")).find((el) =>
      el.textContent?.includes("Which cluster second?"),
    )!;
    // Find row root: lowest ancestor div that contains BOTH rowHeaderButton and q2TextNode.
    let rowRoot: HTMLElement | null = q2TextNode.parentElement;
    while (rowRoot !== null && !rowRoot.contains(rowHeaderButton)) {
      rowRoot = rowRoot.parentElement;
    }
    expect(rowRoot).not.toBeNull();
    // Mark the row root at y=100 and every div between q2TextNode and rowRoot at y=520.
    rowRoot!.dataset.layoutY = "100";
    if (rowRoot!.parentElement) rowRoot!.parentElement.dataset.layoutY = "100";
    let cursor: HTMLElement | null = q2TextNode.parentElement;
    while (cursor !== null && cursor !== rowRoot) {
      cursor.dataset.layoutY = "520";
      cursor = cursor.parentElement;
    }

    const scrollView = dom.querySelector<HTMLElement>("[data-scroll-view]")!;
    const commentButton = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (el) => el.getAttribute("aria-label")?.includes("Clarify cluster choice"),
    )!;
    expect(commentButton).toBeDefined();
    await act(async () => {
      commentButton.click();
    });
    await flush();

    expect(scrollView.dataset.scrollY).toBe("496");
  });

  it("uses the route environment's own queue instead of the active mailbox when answering a mail from another mailbox", async () => {
    const harness = createHarness();
    const b1 = harness.add(makeMail({ title: "Mailbox B Mail", agent: "Beta", body: "In B" }));
    const a1 = harness.add({
      ...makeMail({ title: "Mailbox A First", agent: "Alpha", body: "In A1" }),
      environmentId: OFFICE_ENV,
    });
    const a2 = harness.add({
      ...makeMail({ title: "Mailbox A Second", agent: "Alpha", body: "In A2" }),
      environmentId: OFFICE_ENV,
    });
    harness.suppressSubscribeEnvs.add(OFFICE_ENV);
    installBundleRpc(harness);

    const splitLayout = deriveLayout({ width: 1180, height: 820 });
    const selectDetail = vi.fn();
    const goBack = vi.fn();
    const workspaceValue = {
      layout: splitLayout,
      selectDetail,
      startNewTask: () => undefined,
      registerWorkspaceInspector: () => () => undefined,
      setPrimarySidebarSearchQuery: () => undefined,
      showInspector: () => undefined,
      toggleAuxiliaryPane: () => undefined,
      togglePrimarySidebar: () => undefined,
      revealPrimarySidebar: () => undefined,
      setPrimarySidebarVisible: () => undefined,
      openWorkspaceTab: () => undefined,
      setAuxiliaryPaneWidth: () => undefined,
      nativeInspectorWidth: 0,
      setNativeInspectorWidth: () => undefined,
    };

    const nav = makeTestNavigation({
      goBack,
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          {
            name: "Mail",
            params: { environmentId: String(OFFICE_ENV), mailId: String(a1.detail.id) },
          },
        ],
      },
    });

    const dom = await renderNode(
      <AdaptiveWorkspaceContext value={workspaceValue}>
        <NavigationContext value={nav}>
          <MailRouteScreen
            route={
              {
                key: "mail-other-env-empty",
                name: "Mail",
                params: { environmentId: String(OFFICE_ENV), mailId: String(a1.detail.id) },
              } as never
            }
          />
        </NavigationContext>
      </AdaptiveWorkspaceContext>,
    );
    await flush();

    expect(b1.detail.id).not.toBe(a1.detail.id);
    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to Alpha"]')!,
      "Answer A1",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(selectDetail).not.toHaveBeenCalled();
    expect(goBack).toHaveBeenCalledTimes(1);

    const a3 = harness.add({
      ...makeMail({ title: "Mailbox A Third", agent: "Alpha", body: "In A3" }),
      environmentId: OFFICE_ENV,
    });
    harness.suppressSubscribeEnvs.delete(OFFICE_ENV);
    harness.publish();
    await flush();

    const nav2 = makeTestNavigation({
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          {
            name: "Mail",
            params: { environmentId: String(OFFICE_ENV), mailId: String(a3.detail.id) },
          },
        ],
      },
    });
    await renderNode(
      <AdaptiveWorkspaceContext value={workspaceValue}>
        <NavigationContext value={nav2}>
          <MailRouteScreen
            route={
              {
                key: "mail-other-env-queue",
                name: "Mail",
                params: { environmentId: String(OFFICE_ENV), mailId: String(a3.detail.id) },
              } as never
            }
          />
        </NavigationContext>
      </AdaptiveWorkspaceContext>,
    );
    await flush();

    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to Alpha"]')!,
      "Answer A3",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(selectDetail).toHaveBeenCalledWith({
      name: "Mail",
      params: { environmentId: String(OFFICE_ENV), mailId: String(a2.detail.id) },
    });
  });

  it("blocks Send from the moment the picker closes while picked files are still being prepared", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-prep-gate", title: "Prep gate" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "One", bundle }));
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Two", bundle }));
    const solo = harness.add(makeMail({ title: "Solo mail", agent: "Gamma", body: "Solo" }));
    installBundleRpc(harness);

    const finishCopies: Array<() => void> = [];
    const originalCopy = FileSystem.File.prototype.copy;
    vi.spyOn(FileSystem.File.prototype, "copy").mockImplementation(function (
      this: FileSystem.File,
      destination: FileSystem.Directory | FileSystem.File,
    ) {
      return new Promise<void>((resolve) => {
        finishCopies.push(() => {
          void originalCopy.call(this, destination).then(resolve);
        });
      });
    });
    const finishUploads: Array<(result: Awaited<ReturnType<FileSystem.File["upload"]>>) => void> =
      [];
    vi.spyOn(FileSystem.File.prototype, "upload").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUploads.push(resolve);
        }),
    );

    const docPicker = vi.spyOn(DocumentPicker, "getDocumentAsync");
    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to all 2"]')!,
      "See video",
    );
    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000040.mp4",
          name: "big.mp4",
          mimeType: "video/mp4",
          size: 512,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Attach file for Beta"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    expect(dom.textContent).toContain("Preparing 1 file");
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Send"]')?.getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(0);

    await act(async () => {
      finishCopies.shift()?.();
    });
    await flush();
    expect(dom.textContent).not.toContain("Preparing 1 file");
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Send"]')?.getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => {
      finishUploads.shift()?.({ status: 200, body: "", headers: {} });
    });
    await flush();
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Send"]')?.getAttribute("aria-disabled"),
    ).toBeNull();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails[1]!.reply.files.map(({ name }) => name)).toEqual([
      "big.mp4",
    ]);

    await renderNode(openRoute(solo.detail.id).element);
    await flush();
    await setInputValue(
      dom.querySelector<HTMLInputElement>('input[aria-label="Reply to Gamma"]')!,
      "Solo file",
    );
    docPicker.mockResolvedValueOnce({
      canceled: false,
      assets: [
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000041.mp4",
          name: "solo.mp4",
          mimeType: "video/mp4",
          size: 512,
          lastModified: Date.parse(AT),
        },
        {
          uri: "file:///sandbox/Cache/DocumentPicker/00000000-0000-4000-8000-000000000042.mp4",
          name: "solo2.mp4",
          mimeType: "video/mp4",
          size: 512,
          lastModified: Date.parse(AT),
        },
      ],
    });
    await act(async () => {
      dom
        .querySelector<HTMLButtonElement>(
          '[aria-label="Add attachment"] [data-menu-action="files"]',
        )!
        .click();
    });
    await flush();

    expect(dom.textContent).toContain("Preparing 2 files");
    expect(
      dom.querySelector<HTMLElement>('[aria-label="Send"]')?.getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(1);

    await act(async () => {
      finishCopies.shift()?.();
    });
    await flush();
    await act(async () => {
      finishCopies.shift()?.();
    });
    await flush();
    expect(dom.textContent).not.toContain("Preparing 2 files");
    await act(async () => {
      while (finishUploads.length > 0) {
        finishUploads.shift()?.({ status: 200, body: "", headers: {} });
      }
    });
    await flush();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(2);
    expect(harness.replyCalls[1]!.mails[0]!.reply.files.map(({ name }) => name)).toEqual([
      "solo.mp4",
      "solo2.mp4",
    ]);
  });

  it("loads a 100-row bundle with bounded renders and without looping on unchanged layout sizes", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-100", title: "Hundred asks" };
    const mails: StoredMail[] = [];
    for (let index = 0; index < 100; index += 1) {
      const stored = harness.add(
        makeMail({
          title: `Ask ${index + 1}`,
          agent: `Agent ${index + 1}`,
          body: `Body ${index + 1}`,
          bundle,
          questions: [yesNoQuestion(`q-${index + 1}`, `Proceed ${index + 1}?`)],
        }),
      );
      mails.push(stored);
      harness.holdGetResolvers.set(stored.detail.id, () => {});
    }
    installBundleRpc(harness);

    let renderCount = 0;
    const onRender = () => {
      renderCount += 1;
    };

    const dom = await renderNode(
      <Profiler id="bundle-100" onRender={onRender}>
        {openRoute(mails[0]!.detail.id).element}
      </Profiler>,
    );
    await flush();

    for (let wave = 0; wave < 10; wave += 1) {
      await act(async () => {
        for (let offset = 0; offset < 10; offset += 1) {
          const mailId = mails[wave * 10 + offset]!.detail.id;
          const release = harness.holdGetResolvers.get(mailId);
          harness.holdGetResolvers.delete(mailId);
          release?.();
        }
      });
    }
    await flush();

    expect(dom.textContent).toContain("100 asks");
    expect(dom.textContent).toContain("Proceed 1?");
    expect(dom.textContent).toContain("Proceed 100?");
    expect(dom.querySelectorAll('[aria-label="Loading"]')).toHaveLength(0);
    expect(renderCount).toBeLessThanOrEqual(20);
  });

  it("shows arriving agent messages immediately and updates lastSeen while another bundle row finishes loading", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-early-seq", title: "Early answer" };
    const m1 = harness.add(
      makeMail({
        title: "Row 1",
        agent: "Alpha",
        body: "Original ask",
        bundle,
        questions: [yesNoQuestion("q1", "Proceed 1?")],
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Row 2",
        agent: "Beta",
        body: "Second ask",
        bundle,
        questions: [yesNoQuestion("q2", "Proceed 2?")],
      }),
    );
    harness.holdGetResolvers.set(m2.detail.id, () => {});
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    const group1 = dom.querySelector('[role="radiogroup"][aria-label="Proceed 1?"]')!;
    await act(async () => {
      group1.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!.click();
    });
    await flush();

    harness.updateMail(m1.detail.id, (detail) => ({
      ...detail,
      messages: [
        ...detail.messages,
        {
          id: nextMsgId(),
          seq: 2,
          at: AT,
          by: "agent",
          body: "Correction: do not proceed",
          files: [],
        },
      ],
    }));
    await flush();

    await act(async () => {
      const release = harness.holdGetResolvers.get(m2.detail.id);
      harness.holdGetResolvers.delete(m2.detail.id);
      release?.();
    });
    await flush();

    expect(dom.textContent).not.toContain("New message");
    expect(dom.querySelector('[aria-label="Alpha wrote"]')).toBeNull();
    expect(
      dom
        .querySelector<HTMLElement>('[role="button"][aria-label="Proceed 1?, Alpha"]')!
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(dom.textContent).toContain("Correction: do not proceed");

    const group2 = dom.querySelector('[role="radiogroup"][aria-label="Proceed 2?"]')!;
    await act(async () => {
      group2.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!.click();
    });
    await flush();

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    const sentM1 = harness.replyCalls[0]!.mails.find((entry) => entry.mailId === m1.detail.id)!;
    const sentM2 = harness.replyCalls[0]!.mails.find((entry) => entry.mailId === m2.detail.id)!;
    expect(sentM1.lastSeen).toBe(2);
    expect(sentM1.reply.answers).toEqual({ q1: { picked: ["yes"] } });
    expect(sentM2.lastSeen).toBe(1);
  });

  it("scrolls to the bundle row container when focusing a row note so its title stays clear of the top bar", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-note-scroll", title: "Long bundle" };
    const m1 = harness.add(makeMail({ title: "Row 1", agent: "Alpha", body: "Body 1", bundle }));
    harness.add(makeMail({ title: "Row 2", agent: "Beta", body: "Body 2", bundle }));
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment for Beta"]')!.click();
    });
    await flush();

    const rowHeaderButton = dom.querySelector<HTMLElement>(
      '[role="button"][aria-label="Row 2, Beta"]',
    )!;
    const noteInput = dom.querySelector<HTMLInputElement>('input[aria-label="Note for Beta"]')!;
    let rowRoot: HTMLElement | null = noteInput.parentElement;
    while (rowRoot !== null && !rowRoot.contains(rowHeaderButton)) {
      rowRoot = rowRoot.parentElement;
    }
    expect(rowRoot).not.toBeNull();
    rowRoot!.dataset.layoutY = "300";
    if (rowRoot!.parentElement) rowRoot!.parentElement.dataset.layoutY = "300";
    let cursor: HTMLElement | null = noteInput.parentElement;
    while (cursor !== null && cursor !== rowRoot) {
      cursor.dataset.layoutY = "420";
      cursor = cursor.parentElement;
    }

    const scrollView = dom.querySelector<HTMLElement>("[data-scroll-view]")!;
    await act(async () => {
      noteInput.blur();
      noteInput.focus();
    });
    expect(scrollView.dataset.scrollY).toBe("276");

    // When a tall row header pushes the note below the remaining viewport, fall back to the note.
    let tallCursor: HTMLElement | null = noteInput.parentElement;
    while (tallCursor !== null && tallCursor !== rowRoot) {
      tallCursor.dataset.layoutY = "1100";
      tallCursor = tallCursor.parentElement;
    }
    await act(async () => {
      noteInput.blur();
      noteInput.focus();
    });
    expect(scrollView.dataset.scrollY).toBe("1076");
  });

  it("auto-expands a collapsed bundle row when an agent correction arrives without replacing its question", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-auto-expand", title: "Correction check" };
    const m1 = harness.add(
      makeMail({
        title: "Deploy API",
        agent: "Alpha",
        body: "API ready.",
        bundle,
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    harness.add(
      makeMail({
        title: "Run CI",
        agent: "Beta",
        body: "CI ready.",
        bundle,
        questions: [yesNoQuestion("q2", "Run CI?")],
      }),
    );
    installBundleRpc(harness);

    const dom = await renderNode(openRoute(m1.detail.id).element);
    await flush();

    const row1Toggle = () =>
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Deploy API?, Alpha"]')!;
    expect(row1Toggle().getAttribute("aria-expanded")).toBe("false");
    expect(dom.textContent).not.toContain("Correction: do not proceed");

    const group1 = dom.querySelector('[role="radiogroup"][aria-label="Deploy API?"]')!;
    await act(async () => {
      group1.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!.click();
    });
    await flush();
    expect(row1Toggle().getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      harness.updateMail(m1.detail.id, (detail) => ({
        ...detail,
        messages: [
          ...detail.messages,
          {
            id: nextMsgId(),
            seq: 2,
            at: AT,
            by: "agent",
            body: "Correction: do not proceed",
            files: [],
          },
        ],
      }));
    });
    await flush();

    expect(row1Toggle().getAttribute("aria-expanded")).toBe("true");
    expect(dom.textContent).toContain("Correction: do not proceed");

    await act(async () => {
      row1Toggle().click();
    });
    await flush();
    expect(row1Toggle().getAttribute("aria-expanded")).toBe("false");

    const group2 = dom.querySelector('[role="radiogroup"][aria-label="Run CI?"]')!;
    await act(async () => {
      group2.querySelector<HTMLElement>('[role="radio"][aria-label="Yes"]')!.click();
    });
    await flush();
    expect(row1Toggle().getAttribute("aria-expanded")).toBe("false");

    await act(async () => {
      harness.updateMail(m1.detail.id, (detail) => ({
        ...detail,
        messages: [
          ...detail.messages,
          {
            id: nextMsgId(),
            seq: 3,
            at: AT,
            by: "agent",
            body: "Second correction: hold release",
            files: [],
          },
        ],
      }));
    });
    await flush();

    expect(row1Toggle().getAttribute("aria-expanded")).toBe("true");
    expect(dom.textContent).toContain("Second correction: hold release");
  });
});
