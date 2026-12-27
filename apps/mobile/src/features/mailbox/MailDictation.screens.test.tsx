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
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import type {
  PreparedVoiceTranscription,
  VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthOrchestrationOperateScope,
  type ComposerAction,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MAIL_REPLY_MAX_CHARS,
  type MailBundle,
  type MailCombinedAnswer,
  type MailDelayInput,
  type MailDetail,
  MailFileHash,
  type MailHeldResult,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReplyDraft,
  type MailReplyInput,
  type MailSaveDraftInput,
  type MailSaveDraftResult,
  type MailSummary,
  type MailboxSnapshot,
  MailboxUnreachableError,
  type OpenMailQuestion,
  type ServerConfig,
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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, type Atom } from "effect/reactivity";
import { AudioModule } from "expo-audio";
import * as Clipboard from "expo-clipboard";
import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Keyboard } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import {
  acquireAudioSession,
  isAudioSessionOwned,
  isAudioSessionOwner,
  releaseAudioSession,
} from "../../lib/audioSession";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { FireAndForgetHost } from "../fire-and-forget/FireAndForgetHost";
import {
  closeFireVoiceRecorder,
  openFireVoiceRecorder,
} from "../fire-and-forget/fireAndForgetRuntime";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { ComposerDictationButton } from "../voice-input/ComposerDictationControl";
import { GlobalVoiceInputControl } from "../voice-input/GlobalVoiceInputControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import { localVoiceTranscriberAtom, voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { clearAllBundleRowActions } from "./bundle/bundleRowActions";
import { clearBundleNotices, MailBundleNotice } from "./bundle/MailBundleNotice";
import { mailboxEnvironment } from "./mailboxState";
import { changeMailDraft, clearSentMailDraft, readMailDraft } from "./mailDraft";
import { MailRouteScreen } from "./MailRouteScreen";
import { delayMailBatch } from "./mailSend";
import { MailDictationEnabledContext } from "./MailVoice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-mobile-dictation-tests");
const AT = IsoDateTime.make("2026-12-26T10:00:00.000Z");
const LATER = IsoDateTime.make("2026-12-26T18:00:00.000Z");

let nextIdNum = 9000;
const nextMailId = () =>
  MailId.make(`00000000-0000-4000-8000-${String(nextIdNum++).padStart(12, "0")}`);
const nextMsgId = () =>
  MailMessageId.make(`00000000-0000-4000-8000-${String(nextIdNum++).padStart(12, "0")}`);

const yesNoQuestion = (id: string, question: string): OpenMailQuestion => ({
  id,
  header: "Confirm",
  question,
  allowCustomAnswer: true,
  options: [
    { label: "Yes", value: "yes" },
    { label: "No", value: "no" },
  ],
});

interface StoredMail {
  detail: MailDetail;
  revision: number;
}

function makeMail({
  id = nextMailId(),
  title,
  agent,
  body,
  bundle,
  questions = [],
  combined = [],
  actions = [],
  draft = null,
  status = { state: "open" } as MailDetail["status"],
}: {
  readonly id?: MailId;
  readonly title: string;
  readonly agent: string;
  readonly body: string;
  readonly bundle?: MailBundle;
  readonly questions?: ReadonlyArray<OpenMailQuestion>;
  readonly combined?: ReadonlyArray<MailCombinedAnswer>;
  readonly actions?: ReadonlyArray<ComposerAction>;
  readonly draft?: MailReplyDraft | null;
  readonly status?: MailDetail["status"];
}): StoredMail {
  const origin = {
    arrivedOver: { via: "this_machine" as const, machine: "desk" },
    claimed: {
      environmentId: ENV,
      machine: "desk",
      origin: "internal" as const,
      client: agent,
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
    kind: "decision",
    title,
    originalTitle: title,
    origin,
    sentAt: AT,
    queuedAt: AT,
    ...(bundle ? { bundle } : {}),
    status,
    opened: false,
    questionCount: questions.length,
    fileCount: 0,
    written: null,
    questions: [...questions],
    combined: [...combined],
    actions: [...actions],
    panel: null,
    predictions: {},
    draft,
    messages: [first],
    about: [],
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
    ...(detail.bundle === undefined ? {} : { bundle: detail.bundle }),
    status: detail.status,
    opened: detail.opened,
    questionCount: detail.questionCount,
    fileCount: detail.fileCount,
  };
}

interface DictationHarness {
  readonly mails: Map<MailId, StoredMail>;
  readonly replyCalls: Array<MailReplyInput>;
  readonly doneCalls: Array<{
    readonly mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>;
  }>;
  readonly delayCalls: Array<MailDelayInput>;
  readonly publish: () => void;
  readonly add: (stored: StoredMail) => StoredMail;
  readonly updateMail: (mailId: MailId, mutate: (detail: MailDetail) => MailDetail) => void;
  readonly holdNextReply: () => () => void;
  readonly takeHeldReply: () => Promise<void> | null;
}

const subscribers = new Set<Queue.Queue<MailboxSnapshot>>();
let activeHarness: DictationHarness | null = null;
let rpcInstalled = false;

function createHarness(): DictationHarness {
  const mails = new Map<MailId, StoredMail>();
  const replyCalls: Array<MailReplyInput> = [];
  const doneCalls: Array<{
    readonly mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>;
  }> = [];
  const delayCalls: Array<MailDelayInput> = [];
  let heldReply: PromiseWithResolvers<void> | null = null;
  let closedRevision = 0;

  const snapshot = (): MailboxSnapshot => {
    const active = [...mails.values()].filter(({ detail }) => detail.status.state !== "closed");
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
    for (const queue of subscribers) {
      Queue.offerUnsafe(queue, snapshot());
    }
  };

  return {
    mails,
    replyCalls,
    doneCalls,
    delayCalls,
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
    holdNextReply: () => {
      const gate = Promise.withResolvers<void>();
      heldReply = gate;
      return () => gate.resolve();
    },
    takeHeldReply: () => {
      const gate = heldReply;
      heldReply = null;
      return gate ? gate.promise : null;
    },
  };
}

function installRpc(harness: DictationHarness) {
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
        const client = {
          [WS_METHODS.mailboxSubscribe]: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const queue = yield* Queue.unbounded<MailboxSnapshot>();
                subscribers.add(queue);
                if (activeHarness !== null) {
                  const active = [...activeHarness.mails.values()].filter(
                    ({ detail }) => detail.status.state !== "closed",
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
                      subscribers.delete(queue);
                    }),
                  ),
                );
              }),
            ),
          [WS_METHODS.mailboxGet]: (input: { readonly mailId: MailId }) =>
            Effect.suspend(() => {
              const stored = activeHarness?.mails.get(input.mailId);
              if (stored === undefined) {
                return Effect.fail(new MailboxUnreachableError({ environmentId: ENV }));
              }
              return Effect.succeed(stored.detail);
            }),
          [WS_METHODS.mailboxReply]: (input: MailReplyInput) => {
            const current = activeHarness!;
            const applyReply = (): MailHeldResult => {
              current.replyCalls.push(input);
              for (const entry of input.mails) {
                const stored = current.mails.get(entry.mailId);
                if (stored === undefined) continue;
                const policyOnly = isPolicyOnlyReply(stored.detail.messages, entry.reply);
                const nextSeq =
                  stored.detail.messages.reduce((max, { seq }) => Math.max(max, seq), 0) + 1;
                stored.revision += 1;
                stored.detail = {
                  ...stored.detail,
                  revision: stored.revision,
                  status: policyOnly
                    ? stored.detail.status
                    : { state: "closed", outcome: "answered", closedAt: AT },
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
                      delivery: { reached: "not_yet" },
                    } as MailMessageView,
                  ],
                };
              }
              current.publish();
              for (const entry of input.mails) {
                appAtomRegistry.refresh(
                  mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: entry.mailId } }),
                );
              }
              return { now: AT, undoUntil: AT };
            };
            const gate = current.takeHeldReply();
            if (gate === null) return Effect.sync(applyReply);
            return Effect.promise(async () => {
              await gate;
              return applyReply();
            });
          },
          [WS_METHODS.mailboxDone]: (input: {
            readonly mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>;
          }) =>
            Effect.sync((): MailHeldResult => {
              const current = activeHarness!;
              current.doneCalls.push(input);
              for (const entry of input.mails) {
                const stored = current.mails.get(entry.mailId);
                if (stored === undefined) continue;
                stored.revision += 1;
                stored.detail = {
                  ...stored.detail,
                  revision: stored.revision,
                  status: { state: "closed", outcome: "done", closedAt: AT },
                  draft: null,
                };
              }
              current.publish();
              for (const entry of input.mails) {
                appAtomRegistry.refresh(
                  mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: entry.mailId } }),
                );
              }
              return { now: AT, undoUntil: AT };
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
              for (const mailId of input.mailIds) {
                appAtomRegistry.refresh(
                  mailboxEnvironment.mail({ environmentId: ENV, input: { mailId } }),
                );
              }
              return { delayed: true };
            }),
          [WS_METHODS.mailboxUndo]: (input: {
            readonly mails: ReadonlyArray<{
              readonly mailId: MailId;
              readonly messageId: MailMessageId | null;
            }>;
          }) =>
            Effect.sync(() => {
              const current = activeHarness!;
              for (const entry of input.mails) {
                const stored = current.mails.get(entry.mailId);
                if (stored === undefined) continue;
                stored.revision += 1;
                const [firstMessage, ...restMessages] = stored.detail.messages;
                stored.detail = {
                  ...stored.detail,
                  revision: stored.revision,
                  status: { state: "open" },
                  messages: [
                    firstMessage,
                    ...restMessages.filter(({ id }) => id !== entry.messageId),
                  ],
                };
              }
              current.publish();
              for (const entry of input.mails) {
                appAtomRegistry.refresh(
                  mailboxEnvironment.mail({ environmentId: ENV, input: { mailId: entry.mailId } }),
                );
              }
              return { undone: true };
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
          [WS_METHODS.mailboxOpened]: () => Effect.void,
          [WS_METHODS.mailboxLeft]: () => Effect.void,
        };
        const prepared = yield* SubscriptionRef.make(
          Option.some({ httpBaseUrl: "https://desk.local" } as unknown as PreparedConnection),
        );
        const envSession = yield* SubscriptionRef.make(
          Option.some({ client, ready: Effect.void } as unknown as RpcSession),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state,
          session: envSession,
          prepared,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map());
        const envRegistry = {
          entries,
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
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
    hold(mobilePreferencesAtom, AsyncResult.success({ dictationEnabled: true }));
    hold(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map([[ENV, { target, profile: Option.none(), enabled: true }]]),
    });
    hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
    hold(serverEnvironment.connectedProvidersAtom(ENV), []);
    hold(serverEnvironment.configValueAtom(ENV), {
      environment: {
        environmentId: ENV,
        label: "desk",
        capabilities: { mailbox: true, mailboxDelay: true },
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
    appAtomRegistry.mount(localVoiceTranscriberAtom);
  }
  harness.publish();
}

interface ControlledTranscriber {
  readonly transcriber: VoiceTranscriber;
  readonly pending: Array<PromiseWithResolvers<string>>;
  readonly prepareCalls: () => number;
  readonly transcribeCalls: () => number;
}

function makeControlledTranscriber(): ControlledTranscriber {
  const pending: Array<PromiseWithResolvers<string>> = [];
  let prepares = 0;
  let transcribes = 0;
  const transcriber: VoiceTranscriber = {
    prepare: async (): Promise<PreparedVoiceTranscription> => {
      prepares += 1;
      return {
        locale: "en-US",
        transcribe: (_uri, options) => {
          transcribes += 1;
          const deferred = Promise.withResolvers<string>();
          options?.signal?.addEventListener(
            "abort",
            () => deferred.reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          pending.push(deferred);
          return deferred.promise;
        },
      };
    },
  };
  return {
    transcriber,
    pending,
    prepareCalls: () => prepares,
    transcribeCalls: () => transcribes,
  };
}

function makeTestNavigation(mailId?: MailId): NavigationProp<ParamListBase> {
  const state =
    mailId === undefined
      ? { index: 0, routes: [{ name: "Home" }] }
      : {
          index: 1,
          routes: [
            { name: "Home" },
            { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
          ],
        };
  return {
    addListener: () => () => undefined,
    canGoBack: () => true,
    isFocused: () => true,
    getParent: () => undefined,
    getState: () => state,
    dispatch: vi.fn(),
    goBack: vi.fn(),
    navigate: vi.fn(),
    setOptions: vi.fn(),
    setParams: vi.fn(),
  } as unknown as NavigationProp<ParamListBase>;
}

function OtherComposer() {
  const [text, setText] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const voice = useVoiceInputController({
    ownerKey: "other-draft",
    label: "Other draft",
    readDraftMessage: () => text,
    readResetGeneration: () => 0,
    selection,
    onChangeDraftMessage: (next) => setText(next),
    onChangeSelection: setSelection,
  });
  const presentation = resolveVoiceComposerPresentation(voice.state);
  return (
    <ComposerDictationButton
      state={voice.state}
      statusLabel={presentation.statusLabel}
      fieldName="Other draft"
      isAvailable={voice.isAvailable}
      onStart={voice.start}
      onStop={voice.stop}
      onCancel={voice.cancel}
    />
  );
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
        <AppearancePreferencesProvider>
          <GlobalVoiceInputControl>{node}</GlobalVoiceInputControl>
        </AppearancePreferencesProvider>
      </RegistryContext>,
    );
  });
  return container;
}

async function flush(turns = 12) {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function armTranscriber(): Promise<ControlledTranscriber> {
  await flush(4);
  const controlled = makeControlledTranscriber();
  await act(async () => {
    appAtomRegistry.set(localVoiceTranscriberAtom, controlled.transcriber);
  });
  await flush(4);
  return controlled;
}

async function click(element: Element | null) {
  expect(element).not.toBeNull();
  await act(async () => {
    element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await flush();
}

async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush(4);
}

function mailScreen(mailId: MailId, extra?: ReactNode) {
  const navigation = makeTestNavigation(mailId);
  return (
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
      {extra}
    </NavigationContext>
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  const { session } = appAtomRegistry.get(voiceInputAtom);
  session.cancel(session.ownerKey);
  session.controller.cancel();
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
  await flush(4);
});

describe("mobile mailbox dictation", () => {
  it("writes a question mic into its own question while another is typed and never sends", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Release checklist",
        agent: "Release Bot",
        body: "Two questions before rollout.",
        questions: [yesNoQuestion("q1", "Deploy API?"), yesNoQuestion("q2", "Run migrations?")],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    const q1Input = dom.querySelector(
      "input[aria-label='Your answer to \"Deploy API?\"']",
    ) as HTMLInputElement;
    const q2Input = dom.querySelector(
      "input[aria-label='Your answer to \"Run migrations?\"']",
    ) as HTMLInputElement;
    expect(q1Input.disabled).toBe(true);
    expect(q2Input.disabled).toBe(false);

    await typeInto(q2Input, "Yes, after backup");
    await click(dom.querySelector('[aria-label="Stop voice input: Deploy API?"]'));
    expect(voice.pending).toHaveLength(1);

    await act(async () => {
      voice.pending[0]!.resolve("Only in staging");
    });
    await flush();

    expect(q1Input.value).toBe("Only in staging");
    expect(q2Input.value).toBe("Yes, after backup");
    expect(harness.replyCalls).toHaveLength(0);
  });

  it("enforces one recording at a time with sibling handoff, queued cancel, and outside mic hiding", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Rollout order",
        agent: "Release Bot",
        body: "Answer both.",
        questions: [yesNoQuestion("q1", "Deploy API?"), yesNoQuestion("q2", "Run migrations?")],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id, <OtherComposer />));
    await flush();

    expect(dom.querySelector('[aria-label="Start dictation: Other draft"]')).not.toBeNull();
    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    expect(dom.querySelector('[aria-label="Start dictation: Other draft"]')).toBeNull();

    await click(dom.querySelector('[aria-label="Start dictation: Run migrations?"]'));
    expect(dom.querySelector('[aria-label="Preparing: Run migrations?"]')).not.toBeNull();
    expect(voice.pending).toHaveLength(1);

    await act(async () => {
      voice.pending[0]!.resolve("Stage first");
    });
    await flush();

    const q1Input = dom.querySelector(
      "input[aria-label='Your answer to \"Deploy API?\"']",
    ) as HTMLInputElement;
    expect(q1Input.value).toBe("Stage first");
    expect(dom.querySelector('[aria-label="Stop voice input: Run migrations?"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    const queuedReply = dom.querySelector('[aria-label="Preparing"]');
    expect(queuedReply).not.toBeNull();

    await act(async () => {
      queuedReply!.dispatchEvent(
        new CustomEvent("t3-accessibility-action", { detail: { actionName: "cancel" } }),
      );
    });
    await flush();

    expect(voice.pending).toHaveLength(2);
    await act(async () => {
      voice.pending[1]!.resolve("Zero downtime");
    });
    await flush();

    const q2Input = dom.querySelector(
      "input[aria-label='Your answer to \"Run migrations?\"']",
    ) as HTMLInputElement;
    const replyInput = dom.querySelector(
      'input[aria-label="Reply to Release Bot"]',
    ) as HTMLInputElement;
    expect(q2Input.value).toBe("Zero downtime");
    expect(replyInput.value).toBe("");
  });

  it("stops on leave keeping draft, waits on Send, and notifies Nothing was sent if left after Send", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Budget check",
        agent: "Finance Bot",
        body: "Approve?",
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Second approval",
        agent: "Finance Bot",
        body: "Approve second?",
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await renderNode(<MailBundleNotice />);
    await flush();
    expect(voice.pending).toHaveLength(1);

    await act(async () => {
      voice.pending[0]!.resolve("Keep this draft");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).text).toBe(
      "Keep this draft",
    );
    expect(harness.replyCalls).toHaveLength(0);

    await renderNode(mailScreen(m1.detail.id));
    await flush();
    await click(dom.querySelector('[aria-label="Start dictation"]'));
    const sendButton = dom.querySelector('[aria-label="Send"]');
    expect(sendButton).not.toBeNull();
    await act(async () => {
      sendButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      sendButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();
    expect(dom.querySelector('[aria-label="Send"]')).toBeNull();
    expect(dom.querySelector('[aria-label="Sending"]')).not.toBeNull();
    expect(harness.replyCalls).toHaveLength(0);
    expect(voice.pending).toHaveLength(2);

    await act(async () => {
      voice.pending[1]!.resolve("and ship it");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails[0]!.reply.text).toBe("Keep this draft and ship it");

    await renderNode(mailScreen(m2.detail.id));
    await flush();
    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    await renderNode(<MailBundleNotice />);
    await flush();

    expect(voice.pending).toHaveLength(3);
    await act(async () => {
      voice.pending[2]!.resolve("Do not auto send");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(readMailDraft({ environmentId: ENV, mailId: m2.detail.id }).text).toBe(
      "Do not auto send",
    );
    expect(dom.textContent).toContain("Nothing was sent");
    expect(dom.textContent).toContain(
      'You left "Second approval" before dictation finished. Your words were kept in the draft.',
    );
  });

  it("keeps failed audio for retry and reveals the failed field when another mic or Send is tapped", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Retry check",
        agent: "Release Bot",
        body: "Answer both.",
        questions: [yesNoQuestion("q1", "Deploy API?"), yesNoQuestion("q2", "Run migrations?")],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Stop voice input: Deploy API?"]'));
    expect(voice.prepareCalls()).toBe(1);
    expect(voice.transcribeCalls()).toBe(1);

    await act(async () => {
      voice.pending[0]!.reject(new Error("offline"));
    });
    await flush();

    const q1Input = dom.querySelector(
      "input[aria-label='Your answer to \"Deploy API?\"']",
    ) as HTMLInputElement;
    const q2Input = dom.querySelector(
      "input[aria-label='Your answer to \"Run migrations?\"']",
    ) as HTMLInputElement;
    expect(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]')).not.toBeNull();

    q2Input.focus();
    await click(dom.querySelector('[aria-label="Start dictation: Run migrations?"]'));
    expect(document.activeElement).toBe(q1Input);
    expect(voice.prepareCalls()).toBe(1);

    await typeInto(q2Input, "Ready");
    q2Input.focus();
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(harness.replyCalls).toHaveLength(0);
    expect(document.activeElement).toBe(q1Input);

    await click(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]'));
    expect(voice.prepareCalls()).toBe(1);
    expect(voice.transcribeCalls()).toBe(2);

    await act(async () => {
      voice.pending[1]!.resolve("Recovered answer");
    });
    await flush();

    expect(q1Input.value).toBe("Recovered answer");
    expect(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]')).toBeNull();
  });

  it("diverts spoken words on option pick with Copy and still sends combined chips if transcription fails", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Option pick check",
        agent: "Release Bot",
        body: "Pick or speak.",
        questions: [yesNoQuestion("q1", "Deploy API?")],
        combined: [
          {
            label: "Approve all",
            answers: { q1: ["yes"] },
          },
        ],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    const yesOption = [...dom.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Yes"),
    );
    await click(yesOption ?? null);
    expect(voice.pending).toHaveLength(1);

    await act(async () => {
      voice.pending[0]!.resolve("Actually wait");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers.q1).toEqual({
      picked: ["yes"],
    });
    expect(dom.textContent).toContain("You picked an option, so these words weren't used");
    expect(dom.textContent).toContain("Actually wait");

    await click(dom.querySelector('[aria-label="Copy"]'));
    expect(await Clipboard.getStringAsync()).toBe("Actually wait");
    expect(dom.textContent).not.toContain("You picked an option");

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Approve all"]'));
    expect(voice.pending).toHaveLength(2);

    await act(async () => {
      voice.pending[1]!.reject(new Error("transcribe failed"));
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails[0]!.reply.answers).toEqual({ q1: { picked: ["yes"] } });
    expect(dom.textContent).toContain(
      "Option kept. Retry to get your words, or dismiss to discard.",
    );

    await click(dom.querySelector('[aria-label="Discard recording"]'));
    expect(dom.textContent).not.toContain("Option kept.");
  });

  it("keeps a diverted recording for retry with Copy when transcription fails after an option pick", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Diverted retry check",
        agent: "Release Bot",
        body: "Pick or speak.",
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    const yesOption = [...dom.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Yes"),
    );
    await click(yesOption ?? null);
    expect(voice.pending).toHaveLength(1);

    await act(async () => {
      voice.pending[0]!.reject(new Error("offline"));
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers.q1).toEqual({
      picked: ["yes"],
    });
    expect(dom.textContent).toContain(
      "Option kept. Retry to get your words, or dismiss to discard.",
    );
    expect(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]'));
    expect(voice.prepareCalls()).toBe(1);
    expect(voice.transcribeCalls()).toBe(2);

    await act(async () => {
      voice.pending[1]!.resolve("Spoken before picking Yes");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers.q1).toEqual({
      picked: ["yes"],
    });
    expect(dom.textContent).toContain("You picked an option, so these words weren't used");
    expect(dom.textContent).toContain("Spoken before picking Yes");

    await click(dom.querySelector('[aria-label="Copy"]'));
    expect(await Clipboard.getStringAsync()).toBe("Spoken before picking Yes");

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    const noOption = [...dom.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("No"),
    );
    await click(noOption ?? null);
    await act(async () => {
      voice.pending[2]!.reject(new Error("offline again"));
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers.q1).toEqual({
      picked: ["no"],
    });
    expect(dom.textContent).toContain(
      "Option kept. Retry to get your words, or dismiss to discard.",
    );
    await click(dom.querySelector('[aria-label="Dismiss voice input error"]'));
    expect(dom.textContent).not.toContain("Option kept.");
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers.q1).toEqual({
      picked: ["no"],
    });
  });

  it("points to a failed recording in another mail instead of deleting it when tapping a new mic", async () => {
    const harness = createHarness();
    const mailA = harness.add(
      makeMail({
        title: "Deploy API",
        agent: "API Bot",
        body: "First mail.",
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    const mailB = harness.add(
      makeMail({
        title: "Run CI",
        agent: "CI Bot",
        body: "Second mail.",
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(mailA.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Stop voice input: Deploy API?"]'));
    await act(async () => {
      voice.pending[0]!.reject(new Error("offline"));
    });
    await flush();

    await renderNode(mailScreen(mailB.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    expect(voice.prepareCalls()).toBe(1);
    expect(voice.transcribeCalls()).toBe(1);
    expect(dom.textContent).toContain('Finish or discard the recording in "Deploy API" first');
    expect(dom.querySelector('[aria-label="Retry dictation"]')).not.toBeNull();
    expect(dom.querySelector('[aria-label="Discard recording"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Retry dictation"]'));
    expect(voice.prepareCalls()).toBe(1);
    expect(voice.transcribeCalls()).toBe(2);
    await act(async () => {
      voice.pending[1]!.resolve("Recovered for mail A");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: mailA.detail.id }).answers.q1).toEqual({
      typed: "Recovered for mail A",
    });
    expect(readMailDraft({ environmentId: ENV, mailId: mailB.detail.id }).text).toBe("");

    await renderNode(mailScreen(mailA.detail.id));
    await flush();
    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Stop voice input: Deploy API?"]'));
    await act(async () => {
      voice.pending[2]!.reject(new Error("offline again"));
    });
    await flush();

    await renderNode(mailScreen(mailB.detail.id));
    await flush();
    await click(dom.querySelector('[aria-label="Start dictation"]'));
    expect(voice.prepareCalls()).toBe(2);
    expect(dom.textContent).toContain('Finish or discard the recording in "Deploy API" first');

    await click(dom.querySelector('[aria-label="Discard recording"]'));
    expect(dom.textContent).not.toContain("Finish or discard the recording");

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    expect(voice.prepareCalls()).toBe(3);
    await click(dom.querySelector('[aria-label="Stop voice input"]'));
    await act(async () => {
      voice.pending[3]!.resolve("Fresh for mail B");
    });
    await flush();
    expect(readMailDraft({ environmentId: ENV, mailId: mailB.detail.id }).text).toBe(
      "Fresh for mail B",
    );
  });

  it("surfaces Copy warnings when a dictated reply is too long or its mail was withdrawn", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Long reply",
        agent: "Release Bot",
        body: "Reply here.",
      }),
    );
    const m2 = harness.add(
      makeMail({
        title: "Deploy API",
        agent: "Release Bot",
        body: "Reply here.",
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const nearLimit = "a".repeat(MAIL_REPLY_MAX_CHARS - 2);
    changeMailDraft({ environmentId: ENV, mailId: m1.detail.id }, (before) => ({
      ...before,
      text: nearLimit,
    }));

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Stop voice input"]'));
    await act(async () => {
      voice.pending[0]!.resolve("overflowing words");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).text).toBe(nearLimit);
    expect(dom.textContent).toContain("Couldn't save dictated reply: too long for one message");
    expect(dom.querySelector('[aria-label="Copy"]')).not.toBeNull();
    clearBundleNotices();

    await renderNode(mailScreen(m2.detail.id));
    await flush();
    await click(dom.querySelector('[aria-label="Start dictation"]'));

    await renderNode(<MailBundleNotice />);
    await flush();
    await act(async () => {
      harness.updateMail(m2.detail.id, (detail) => ({
        ...detail,
        status: { state: "closed", outcome: "withdrawn", closedAt: AT },
      }));
    });
    await flush();

    expect(voice.pending).toHaveLength(2);
    await act(async () => {
      voice.pending[1]!.resolve("Spoken before close");
    });
    await flush();

    expect(dom.textContent).toContain('"Deploy API" can\'t be answered any more');
    expect(dom.textContent).toContain("Spoken before close");
    expect(dom.querySelector('[aria-label="Copy"]')).not.toBeNull();
  });

  it("keeps spoken words when putting off a single mail or an entire bundle", async () => {
    const harness = createHarness();
    const single = harness.add(
      makeMail({
        title: "Put off single",
        agent: "Release Bot",
        body: "Decide later?",
      }),
    );
    const bundle: MailBundle = { id: "b-delay", title: "Staging deploys", message: "Batch" };
    const b1 = harness.add(
      makeMail({
        title: "Deploy API",
        agent: "API Bot",
        body: "Deploy API?",
        bundle,
      }),
    );
    const b2 = harness.add(
      makeMail({
        title: "Deploy Web",
        agent: "Web Bot",
        body: "Deploy Web?",
        bundle,
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(single.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await act(async () => {
      await delayMailBatch({
        environmentId: ENV,
        mailIds: [single.detail.id],
        until: LATER,
      });
    });
    await flush();

    expect(voice.pending).toHaveLength(1);
    await act(async () => {
      voice.pending[0]!.resolve("Remember for later");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: single.detail.id }).text).toBe(
      "Remember for later",
    );
    expect(dom.textContent).not.toContain("can't be answered any more");

    await renderNode(mailScreen(b1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await act(async () => {
      await delayMailBatch({
        environmentId: ENV,
        bundleId: bundle.id,
        mailIds: [b1.detail.id, b2.detail.id],
        until: LATER,
      });
    });
    await flush();

    expect(voice.pending).toHaveLength(2);
    await act(async () => {
      voice.pending[1]!.resolve("Shared for later");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: b1.detail.id }).text).toBe(
      "Shared for later",
    );
    expect(readMailDraft({ environmentId: ENV, mailId: b2.detail.id }).text).toBe(
      "Shared for later",
    );
    expect(dom.textContent).not.toContain("Couldn't save dictated reply");
  });

  it("dictates into bundle reply-to-all across rows and into individual bundle row questions", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "b-voice", title: "Release batch", message: "Two deploys" };
    const b1 = harness.add(
      makeMail({
        title: "Deploy API",
        agent: "API Bot",
        body: "Deploy API?",
        bundle,
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    const b2 = harness.add(
      makeMail({
        title: "Deploy Web",
        agent: "Web Bot",
        body: "Deploy Web?",
        bundle,
        questions: [yesNoQuestion("q2", "Deploy Web?")],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(b1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Stop voice input"]'));
    expect(voice.pending).toHaveLength(1);
    await act(async () => {
      voice.pending[0]!.resolve("Ship together");
    });
    await flush();

    const sharedInput = dom.querySelector('input[aria-label="Reply to all 2"]') as HTMLInputElement;
    expect(sharedInput.value).toBe("Ship together");
    expect(readMailDraft({ environmentId: ENV, mailId: b1.detail.id }).text).toBe("Ship together");
    expect(readMailDraft({ environmentId: ENV, mailId: b2.detail.id }).text).toBe("Ship together");

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Stop voice input: Deploy API?"]'));
    expect(voice.pending).toHaveLength(2);
    await act(async () => {
      voice.pending[1]!.resolve("Use blue-green");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: b1.detail.id }).answers.q1).toEqual({
      typed: "Use blue-green",
    });
    expect(readMailDraft({ environmentId: ENV, mailId: b2.detail.id }).answers.q2).toBeUndefined();
    expect(sharedInput.value).toBe("Ship together");

    await click(dom.querySelector('[aria-label="Start dictation: Deploy Web?"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(harness.replyCalls).toHaveLength(0);
    expect(voice.pending).toHaveLength(3);

    await act(async () => {
      voice.pending[2]!.resolve("Canary first");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails).toEqual([
      expect.objectContaining({
        mailId: b1.detail.id,
        reply: expect.objectContaining({
          text: "Ship together",
          answers: { q1: { typed: "Use blue-green" } },
        }),
      }),
      expect.objectContaining({
        mailId: b2.detail.id,
        reply: expect.objectContaining({
          text: "Ship together",
          answers: { q2: { typed: "Canary first" } },
        }),
      }),
    ]);
  });

  it("freezes questions, chips, comments, and files while Send waits for dictation and unlocks on cancel", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Freeze check",
        agent: "Release Bot",
        body: "Two questions.",
        questions: [yesNoQuestion("q1", "Deploy API?"), yesNoQuestion("q2", "Run migrations?")],
        combined: [{ label: "Approve all", answers: { q1: ["yes"], q2: ["yes"] } }],
        draft: {
          savedAt: AT,
          reply: {
            text: "",
            answers: {},
            files: [
              {
                sha256: "a".repeat(64) as never,
                name: "plan.txt",
                mimeType: "text/plain",
                bytes: 12,
              },
            ],
            comments: [
              {
                id: "c-freeze-1",
                seq: 1,
                text: "Check order",
                on: {
                  what: "text",
                  file: null,
                  quote: "Two questions.",
                  start: 0,
                  end: 14,
                  prefix: "",
                  suffix: "",
                },
              },
            ],
          },
        },
      }),
    );
    const bundle: MailBundle = { id: "b-freeze", title: "Freeze bundle" };
    const b1 = harness.add(
      makeMail({
        title: "API row",
        agent: "API Bot",
        body: "API body.",
        bundle,
        questions: [yesNoQuestion("bq1", "Deploy API?")],
      }),
    );
    const b2 = harness.add(
      makeMail({
        title: "Web row",
        agent: "Web Bot",
        body: "Web body.",
        bundle,
        questions: [
          {
            id: "bq2",
            header: "Confirm",
            question: "Deploy Web?",
            options: [
              { label: "Yes", value: "yes" },
              { label: "No", value: "no" },
            ],
          },
        ],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(1);
    expect(dom.querySelector('[aria-label="Sending"]')).not.toBeNull();

    const q2Group = dom.querySelector('[role="radiogroup"][aria-label="Run migrations?"]')!;
    const q2Yes = [...q2Group.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Yes"),
    )!;
    const q2Input = dom.querySelector(
      "input[aria-label='Your answer to \"Run migrations?\"']",
    ) as HTMLInputElement;
    const replyInput = dom.querySelector(
      'input[aria-label="Reply to Release Bot"]',
    ) as HTMLInputElement;

    expect(q2Yes.getAttribute("aria-disabled")).toBe("true");
    expect(q2Input.disabled).toBe(true);
    expect(replyInput.disabled).toBe(true);
    expect(dom.querySelector('[aria-label="Approve all"]')?.getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(dom.querySelector('[aria-label="Remove plan.txt"]')).toBeNull();
    expect(dom.querySelector('[aria-label="Clear"]')).toBeNull();

    await click(q2Yes);
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers.q2).toBeUndefined();

    const transcribingMic = dom.querySelector('[aria-label="Transcribing: Deploy API?"]');
    expect(transcribingMic).not.toBeNull();
    await act(async () => {
      transcribingMic!.dispatchEvent(
        new CustomEvent("t3-accessibility-action", { detail: { actionName: "cancel" } }),
      );
    });
    await flush();

    expect(dom.querySelector('[aria-label="Send"]')).not.toBeNull();
    expect(q2Yes.getAttribute("aria-disabled")).toBeNull();
    expect(q2Input.disabled).toBe(false);
    expect(replyInput.disabled).toBe(false);
    expect(dom.querySelector('[aria-label="Remove plan.txt"]')).not.toBeNull();
    expect(dom.querySelector('[aria-label="Clear"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(2);
    await click(q2Yes);

    await act(async () => {
      voice.pending[1]!.resolve("Staging only");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails[0]!.reply.answers).toEqual({
      q1: { typed: "Staging only" },
    });

    await renderNode(mailScreen(b1.detail.id));
    await flush();

    const sharedInput = dom.querySelector('input[aria-label="Reply to all 2"]') as HTMLInputElement;
    await typeInto(sharedInput, "Ship together");
    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(3);
    expect(dom.querySelector('[aria-label="Sending"]')).not.toBeNull();

    const b2Group = dom.querySelector('[role="radiogroup"][aria-label="Deploy Web?"]')!;
    const b2Yes = [...b2Group.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Yes"),
    )!;
    expect(b2Yes.getAttribute("aria-disabled")).toBe("true");
    expect(
      dom.querySelector('[aria-label="Comment for Web Bot"]')?.getAttribute("aria-disabled"),
    ).toBe("true");
    expect(
      dom.querySelector('[aria-label="Attach file for Web Bot"]')?.getAttribute("aria-disabled"),
    ).toBe("true");
    await click(b2Yes);

    await act(async () => {
      voice.pending[2]!.resolve("After tests");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(2);
    expect(harness.replyCalls[1]!.mails).toEqual([
      expect.objectContaining({
        mailId: b1.detail.id,
        reply: expect.objectContaining({
          text: "Ship together",
          answers: { bq1: { typed: "After tests" } },
        }),
      }),
      expect.objectContaining({
        mailId: b2.detail.id,
        reply: expect.objectContaining({ text: "Ship together", answers: {} }),
      }),
    ]);
  });

  it("withdraws a waiting dictated Send when an earlier reply is undone and keeps both drafts", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Undo while dictating",
        agent: "Release Bot",
        body: "Confirm release.",
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    const earlierId = nextMsgId();
    const restoredFile = {
      name: "plan.txt",
      sha256: MailFileHash.make("a".repeat(64)),
      bytes: 120,
      mimeType: "text/plain",
    };
    const futureUndo = IsoDateTime.make("2099-12-27T12:00:00.000Z");
    m1.detail = {
      ...m1.detail,
      messages: [
        ...m1.detail.messages,
        {
          id: earlierId,
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          undoUntil: futureUndo,
          reply: {
            text: "Earlier reply",
            answers: { q1: { typed: "Earlier answer" } },
            comments: [],
            files: [restoredFile],
          },
          delivery: { reached: "not_yet" },
        } as MailMessageView,
      ],
    };
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(1);
    expect(dom.querySelector('[aria-label="Sending"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Undo"]'));
    expect(dom.querySelector('[aria-label="Sending"]')).toBeNull();
    expect(dom.querySelector('[aria-label="Send"]')).not.toBeNull();

    await act(async () => {
      voice.pending[0]!.resolve("Spoken follow-up");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(0);
    const draft = readMailDraft({ environmentId: ENV, mailId: m1.detail.id }, m1.detail);
    expect(draft.text).toContain("Earlier reply");
    expect(draft.text).toContain("Spoken follow-up");
    expect(draft.answers.q1).toEqual({ typed: "Earlier answer" });
    expect(draft.files.map(({ name }) => name)).toContain("plan.txt");
  });

  it("keeps a failed recording when typing in answer, reply, or bundle fields until Retry or Discard", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Keep on type",
        agent: "Release Bot",
        body: "Type while failed.",
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    const bundle: MailBundle = { id: "bundle-keep-type", title: "Release" };
    const b1 = harness.add(makeMail({ title: "Row one", agent: "API Bot", body: "One.", bundle }));
    harness.add(makeMail({ title: "Row two", agent: "Web Bot", body: "Two.", bundle }));
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Stop voice input: Deploy API?"]'));
    await act(async () => {
      voice.pending[0]!.reject(new Error("offline"));
    });
    await flush();

    const q1Input = dom.querySelector(
      "input[aria-label='Your answer to \"Deploy API?\"']",
    ) as HTMLInputElement;
    await typeInto(q1Input, "Typed");
    expect(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Retry transcription: Deploy API?"]'));
    expect(voice.prepareCalls()).toBe(1);
    await act(async () => {
      voice.pending[1]!.resolve("spoken");
    });
    await flush();
    expect(q1Input.value).toBe("Typed spoken");

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Stop voice input"]'));
    await act(async () => {
      voice.pending[2]!.reject(new Error("offline"));
    });
    await flush();

    const replyInput = dom.querySelector(
      'input[aria-label="Reply to Release Bot"]',
    ) as HTMLInputElement;
    await typeInto(replyInput, "Note");
    expect(dom.querySelector('[aria-label="Retry transcription"]')).not.toBeNull();
    await click(dom.querySelector('[aria-label="Dismiss voice input error"]'));
    expect(dom.querySelector('[aria-label="Retry transcription"]')).toBeNull();

    await renderNode(mailScreen(b1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Stop voice input"]'));
    await act(async () => {
      voice.pending[3]!.reject(new Error("offline"));
    });
    await flush();

    const sharedInput = dom.querySelector('input[aria-label="Reply to all 2"]') as HTMLInputElement;
    await typeInto(sharedInput, "All");
    expect(dom.querySelector('[aria-label="Retry transcription"]')).not.toBeNull();
    await click(dom.querySelector('[aria-label="Retry transcription"]'));
    await act(async () => {
      voice.pending[4]!.resolve("good");
    });
    await flush();
    expect(sharedInput.value).toBe("All good");
  });

  it("releases the microphone immediately when fire voice recorder cancels during start and reports busy when mail records", async () => {
    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;

    let resolvePrepare: (() => void) | null = null;
    let preparing = false;
    const recordSpy = vi.fn();
    const releaseSpy = vi.fn();
    const getStatusSpy = vi.fn();
    class PendingRecorder {
      uri = "file:///fire-pending.m4a";
      getStatus() {
        getStatusSpy(preparing);
        if (preparing) throw new Error("native lock held during prepareToRecordAsync");
        return { isRecording: false, durationMillis: 0, metering: undefined, url: this.uri };
      }
      prepareToRecordAsync() {
        preparing = true;
        return new Promise<void>((resolve) => {
          resolvePrepare = () => {
            preparing = false;
            resolve();
          };
        });
      }
      record() {
        recordSpy();
      }
      stop() {
        if (preparing) throw new Error("native lock held during prepareToRecordAsync");
        return Promise.resolve();
      }
      release() {
        if (preparing) throw new Error("native lock held during prepareToRecordAsync");
        releaseSpy();
      }
    }

    audioModule.AudioRecorder = PendingRecorder;
    audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

    let mailToken: ReturnType<typeof acquireAudioSession> | null = null;
    try {
      const dom = await renderNode(<FireAndForgetHost onOpen={vi.fn()} />);
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      expect(resolvePrepare).not.toBeNull();
      expect(isAudioSessionOwned()).toBe(true);

      await click(dom.querySelector('[aria-label="Cancel"]'));
      expect(isAudioSessionOwned()).toBe(false);
      expect(getStatusSpy).not.toHaveBeenCalled();
      expect(releaseSpy).not.toHaveBeenCalled();

      mailToken = acquireAudioSession("recording");
      expect(isAudioSessionOwner(mailToken)).toBe(true);

      await act(async () => {
        resolvePrepare?.();
      });
      await flush();

      expect(recordSpy).not.toHaveBeenCalled();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(isAudioSessionOwner(mailToken)).toBe(true);

      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      expect(dom.textContent).toContain("Another recording is already in progress.");
      expect(dom.textContent).not.toContain("Could not start recording.");
      expect(isAudioSessionOwner(mailToken)).toBe(true);

      closeFireVoiceRecorder();
      await releaseAudioSession(mailToken);
      mailToken = null;
      await flush();

      resolvePrepare = null;
      getStatusSpy.mockClear();
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      expect(resolvePrepare).not.toBeNull();
      expect(isAudioSessionOwned()).toBe(true);

      await click(dom.querySelector('[aria-label="Type"]'));
      expect(isAudioSessionOwned()).toBe(false);
      expect(getStatusSpy).not.toHaveBeenCalled();
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(dom.textContent).toContain("Fire and forget");

      await act(async () => {
        resolvePrepare?.();
      });
      await flush();

      expect(recordSpy).not.toHaveBeenCalled();
      expect(releaseSpy).toHaveBeenCalledTimes(2);
    } finally {
      closeFireVoiceRecorder();
      if (mailToken) await releaseAudioSession(mailToken);
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
    }
  });

  it("keeps the recording for retry without sending when the app backgrounds during dictation", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Background check",
        agent: "Release Bot",
        body: "Keep audio on background.",
        questions: [yesNoQuestion("q1", "Ship tonight?")],
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Ship tonight?"]'));
    await act(async () => {
      await appAtomRegistry.get(voiceInputAtom).session.controller.appMovedToBackground();
    });
    await flush();

    expect(dom.textContent).toContain("Voice recording was interrupted.");
    expect(dom.querySelector('[aria-label="Retry transcription: Ship tonight?"]')).not.toBeNull();
    expect(harness.replyCalls).toHaveLength(0);
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers).toEqual({});

    await click(dom.querySelector('[aria-label="Retry transcription: Ship tonight?"]'));
    await act(async () => {
      voice.pending[0]!.resolve("Hold until morning");
    });
    await flush();

    expect(harness.replyCalls).toHaveLength(0);
    expect(readMailDraft({ environmentId: ENV, mailId: m1.detail.id }).answers).toEqual({
      q1: { typed: "Hold until morning" },
    });
  });

  it("releases the audio session when fire voice recorder construction throws after acquire", async () => {
    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;

    audioModule.AudioRecorder = function ThrowingRecorder() {
      throw new Error("Audio recorder init failed");
    };
    audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

    let mailToken: ReturnType<typeof acquireAudioSession> | null = null;
    try {
      const dom = await renderNode(<FireAndForgetHost onOpen={vi.fn()} />);
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      expect(dom.textContent).toContain("Audio recorder init failed");
      expect(isAudioSessionOwned()).toBe(false);

      mailToken = acquireAudioSession("recording");
      expect(isAudioSessionOwner(mailToken)).toBe(true);
    } finally {
      closeFireVoiceRecorder();
      if (mailToken) await releaseAudioSession(mailToken);
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
    }
  });

  it("keeps recording active when expanding a collapsed bundle row", async () => {
    const harness = createHarness();
    const bundle: MailBundle = { id: "bundle-expand-mic", title: "Release checks" };
    const b1 = harness.add(
      makeMail({
        title: "Row one",
        agent: "API Bot",
        body: "Expanded context for row one.",
        bundle,
        questions: [
          {
            id: "q-open",
            header: "Reason",
            question: "Why deploy now?",
            allowCustomAnswer: true,
            options: [{ label: "Now" }, { label: "Later" }, { label: "Skip" }],
          },
        ],
      }),
    );
    harness.add(makeMail({ title: "Row two", agent: "Web Bot", body: "Row two body.", bundle }));
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(b1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Why deploy now?"]'));
    expect(dom.querySelector('[aria-label="Stop voice input: Why deploy now?"]')).not.toBeNull();
    expect(dom.textContent).not.toContain("Expanded context for row one.");

    await click(dom.querySelector('[aria-label="Row one, API Bot"]'));
    expect(dom.textContent).toContain("Expanded context for row one.");
    expect(dom.querySelector('[aria-label="Stop voice input: Why deploy now?"]')).not.toBeNull();
    expect(voice.pending).toHaveLength(0);

    await click(dom.querySelector('[aria-label="Stop voice input: Why deploy now?"]'));
    await act(async () => {
      voice.pending[0]!.resolve("Critical security patch");
    });
    await flush();

    expect(readMailDraft({ environmentId: ENV, mailId: b1.detail.id }).answers).toEqual({
      "q-open": { typed: "Critical security patch" },
    });
  });

  it("hides microphones while keeping Send, Done, and Yes to all working when mail dictation is disabled", async () => {
    const harness = createHarness();
    const singleReply = harness.add(
      makeMail({
        title: "Single reply",
        agent: "Release Bot",
        body: "Reply with mics off.",
        questions: [yesNoQuestion("q-off", "Proceed?")],
      }),
    );
    const singleDone = harness.add(
      makeMail({
        title: "Single done",
        agent: "Release Bot",
        body: "Close with Done.",
      }),
    );
    const bundle: MailBundle = { id: "bundle-mics-off", title: "Batch with mics off" };
    const b1 = harness.add(
      makeMail({
        title: "Row 1",
        agent: "API Bot",
        body: "Row 1 body",
        bundle,
        questions: [
          {
            id: "q-b1",
            header: "Confirm",
            question: "Deploy API?",
            options: [
              { label: "Yes", value: "yes" },
              { label: "No", value: "no" },
            ],
          },
        ],
      }),
    );
    const b2 = harness.add(
      makeMail({
        title: "Row 2",
        agent: "Web Bot",
        body: "Row 2 body",
        bundle,
        questions: [
          {
            id: "q-b2",
            header: "Confirm",
            question: "Deploy Web?",
            options: [
              { label: "Yes", value: "yes" },
              { label: "No", value: "no" },
            ],
          },
        ],
      }),
    );
    installRpc(harness);
    await armTranscriber();

    const dom = await renderNode(
      <MailDictationEnabledContext value={false}>
        {mailScreen(singleReply.detail.id)}
      </MailDictationEnabledContext>,
    );
    await flush();

    expect(dom.querySelector('[aria-label^="Start dictation"]')).toBeNull();
    const replyInput = dom.querySelector(
      'input[aria-label="Reply to Release Bot"]',
    ) as HTMLInputElement;
    await typeInto(replyInput, "Looks good");
    await click(dom.querySelector('[aria-label="Send"]'));
    await flush();

    expect(harness.replyCalls).toHaveLength(1);
    expect(harness.replyCalls[0]!.mails[0]!.reply.text).toBe("Looks good");

    await renderNode(
      <MailDictationEnabledContext value={false}>
        {mailScreen(singleDone.detail.id)}
      </MailDictationEnabledContext>,
    );
    await flush();

    expect(dom.querySelector('[aria-label^="Start dictation"]')).toBeNull();
    await click(dom.querySelector('[aria-label="Done"]'));
    await flush();
    expect(harness.doneCalls).toHaveLength(1);
    expect(harness.doneCalls[0]!.mails[0]!.mailId).toBe(singleDone.detail.id);

    await renderNode(
      <MailDictationEnabledContext value={false}>
        {mailScreen(b1.detail.id)}
      </MailDictationEnabledContext>,
    );
    await flush();

    expect(dom.querySelector('[aria-label^="Start dictation"]')).toBeNull();
    const yesToAll = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
      el.textContent?.includes("Yes to all 2"),
    );
    expect(yesToAll).toBeDefined();
    await click(yesToAll!);
    await flush();

    expect(harness.replyCalls).toHaveLength(2);
    expect(harness.replyCalls[1]!.mails.map((entry) => entry.mailId)).toEqual([
      b1.detail.id,
      b2.detail.id,
    ]);
  });

  it("keeps the fire typing card above the keyboard and dismisses only the keyboard on backdrop tap", async () => {
    const audioModule = AudioModule as unknown as {
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const dismissSpy = vi.spyOn(Keyboard, "dismiss");
    audioModule.requestRecordingPermissionsAsync = async () => ({ granted: false });

    try {
      const dom = await renderNode(<FireAndForgetHost onOpen={vi.fn()} />);
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      await click(dom.querySelector('[aria-label="Type note"]'));
      await flush();

      const avoiding = dom.querySelector('[data-keyboard-avoiding="padding"]');
      expect(avoiding).not.toBeNull();
      const scrollCard = avoiding?.querySelector(
        '[data-scroll-view][data-keyboard-persist-taps="handled"]',
      );
      expect(scrollCard).not.toBeNull();

      const input = scrollCard?.querySelector(
        'input[placeholder="Type a note to send now or when back online…"]',
      ) as HTMLInputElement | null;
      expect(input).not.toBeNull();
      await typeInto(input!, "Keep this draft open");

      const backdrop = avoiding?.querySelector('[data-testid="fire-recorder-backdrop"]');
      expect(backdrop).not.toBeNull();
      await click(backdrop!);
      await flush();

      expect(dismissSpy).toHaveBeenCalledTimes(1);
      expect(dom.textContent).toContain("Fire and forget");
      expect(
        (
          dom.querySelector(
            'input[placeholder="Type a note to send now or when back online…"]',
          ) as HTMLInputElement | null
        )?.value,
      ).toBe("Keep this draft open");

      await click(dom.querySelector('[aria-label="Cancel"]'));
      await flush();
      expect(dom.textContent).not.toContain("Fire and forget");
    } finally {
      dismissSpy.mockRestore();
      closeFireVoiceRecorder();
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
    }
  });

  it("finalizes a system-paused fire recorder via stop() and refuses to queue an empty recording", async () => {
    const audioModule = AudioModule as unknown as {
      AudioRecorder: unknown;
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRecorder = audioModule.AudioRecorder;
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    const stopSpy = vi.fn(async () => {});
    const { File } = await import("expo-file-system");
    const sizeSpy = vi.spyOn(File.prototype, "size", "get").mockReturnValue(0);

    class SystemPausedEmptyRecorder {
      uri = "file:///fire-paused-empty.m4a";
      async prepareToRecordAsync() {}
      record() {}
      getStatus() {
        return { isRecording: false, durationMillis: 0, metering: undefined, url: this.uri };
      }
      stop = stopSpy;
      release() {}
    }

    audioModule.AudioRecorder = SystemPausedEmptyRecorder;
    audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

    try {
      const dom = await renderNode(<FireAndForgetHost onOpen={vi.fn()} />);
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      await click(
        dom.querySelector('[aria-label="Save"], [aria-label="Save offline"], [aria-label="Fire"]'),
      );
      await flush();

      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(dom.textContent).toContain("This recording couldn’t be read. Try recording again.");
    } finally {
      sizeSpy.mockRestore();
      closeFireVoiceRecorder();
      audioModule.AudioRecorder = originalRecorder;
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
    }
  });

  it("keeps the screen awake while recording a fire voice note and releases on cancel or typing", async () => {
    const keepAwake = await import("expo-keep-awake");
    const activateSpy = vi.spyOn(keepAwake, "activateKeepAwakeAsync");
    const deactivateSpy = vi.spyOn(keepAwake, "deactivateKeepAwake");
    const audioModule = AudioModule as unknown as {
      requestRecordingPermissionsAsync?: () => Promise<{ granted: boolean }>;
    };
    const originalRequestPerm = audioModule.requestRecordingPermissionsAsync;
    audioModule.requestRecordingPermissionsAsync = async () => ({ granted: true });

    try {
      const dom = await renderNode(<FireAndForgetHost onOpen={vi.fn()} />);
      await act(async () => {
        openFireVoiceRecorder();
      });
      await flush();

      expect(activateSpy).toHaveBeenCalledTimes(1);
      const tag = activateSpy.mock.calls[0]?.[0];
      expect(tag).toMatch(/^fire-voice-note:/);
      expect(deactivateSpy).not.toHaveBeenCalled();

      await click(dom.querySelector('[aria-label="Discard and type"], [aria-label="Type"]'));
      await flush();

      expect(deactivateSpy).toHaveBeenCalledWith(tag);
    } finally {
      activateSpy.mockRestore();
      deactivateSpy.mockRestore();
      closeFireVoiceRecorder();
      audioModule.requestRecordingPermissionsAsync = originalRequestPerm;
    }
  });

  it("announces double tap to cancel on Preparing only, and ignores ordinary taps while transcribing or post-processing", async () => {
    const onStart = vi.fn();
    const onStop = vi.fn();
    const onCancel = vi.fn();

    const prepDom = await renderNode(
      <ComposerDictationButton
        state={{ phase: "preparing", error: null, errorAction: null }}
        statusLabel="Preparing"
        isAvailable
        onStart={onStart}
        onStop={onStop}
        onCancel={onCancel}
      />,
    );

    const prepButton = prepDom.querySelector<HTMLElement>('[aria-label="Preparing"]');
    expect(prepButton).not.toBeNull();
    expect(prepButton?.getAttribute("aria-description")).toBe("Double tap to cancel");
    expect(prepButton?.getAttribute("aria-disabled")).toBeNull();

    await click(prepButton);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onStart).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();

    for (const [phase, statusLabel] of [
      ["transcribing", "Transcribing"],
      ["post-processing", "Cleaning up"],
    ] as const) {
      onCancel.mockClear();
      const finishDom = await renderNode(
        <ComposerDictationButton
          state={{ phase, error: null, errorAction: null }}
          statusLabel={statusLabel}
          isAvailable
          onStart={onStart}
          onStop={onStop}
          onCancel={onCancel}
        />,
      );
      const finishButton = finishDom.querySelector<HTMLElement>(`[aria-label="${statusLabel}"]`);
      expect(finishButton).not.toBeNull();
      expect(finishButton?.getAttribute("aria-description")).toBeNull();

      await click(finishButton);
      expect(onCancel).not.toHaveBeenCalled();
      expect(onStart).not.toHaveBeenCalled();
      expect(onStop).not.toHaveBeenCalled();

      await act(async () => {
        finishButton?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
        );
      });
      expect(onCancel).toHaveBeenCalledTimes(1);
    }
  });

  it("shows at most one spinner while transcribing a pending Send and swaps once actual sending starts", async () => {
    const harness = createHarness();
    const m1 = harness.add(
      makeMail({
        title: "Single spinner reply",
        agent: "Release Bot",
        body: "Confirm release.",
        questions: [yesNoQuestion("q1", "Deploy API?")],
      }),
    );
    const bundle: MailBundle = { id: "bundle-single-spinner", title: "Release" };
    const b1 = harness.add(
      makeMail({
        title: "API row",
        agent: "API Bot",
        body: "API body.",
        bundle,
        questions: [yesNoQuestion("bq1", "Deploy API?")],
      }),
    );
    harness.add(
      makeMail({
        title: "Web row",
        agent: "Web Bot",
        body: "Web body.",
        bundle,
      }),
    );
    installRpc(harness);
    const voice = await armTranscriber();

    const dom = await renderNode(mailScreen(m1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(1);
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(1);
    expect(
      dom.querySelector('[aria-label="Transcribing: Deploy API?"] [data-activity-indicator]'),
    ).not.toBeNull();
    const questionPendingSend = dom.querySelector('[aria-label="Sending"]');
    expect(questionPendingSend?.getAttribute("role")).toBe("button");
    expect(questionPendingSend?.getAttribute("aria-disabled")).toBe("true");
    expect(questionPendingSend?.querySelector("[data-activity-indicator]")).toBeNull();
    expect(questionPendingSend?.querySelector('[data-symbol="arrow.up"]')).not.toBeNull();

    await act(async () => {
      dom
        .querySelector('[aria-label="Transcribing: Deploy API?"]')!
        .dispatchEvent(
          new CustomEvent("t3-accessibility-action", { detail: { actionName: "cancel" } }),
        );
    });
    await flush();
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(0);
    expect(dom.querySelector('[aria-label="Send"]')).not.toBeNull();

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(2);
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(1);
    expect(
      dom.querySelector('[aria-label="Transcribing"] [data-activity-indicator]'),
    ).not.toBeNull();
    const replyPendingSend = dom.querySelector('[aria-label="Sending"]');
    expect(replyPendingSend?.getAttribute("role")).toBe("button");
    expect(replyPendingSend?.getAttribute("aria-disabled")).toBe("true");
    expect(replyPendingSend?.querySelector("[data-activity-indicator]")).toBeNull();

    const releaseSingleReply = harness.holdNextReply();
    await act(async () => {
      voice.pending[1]!.resolve("Ship single");
    });
    await flush();

    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(1);
    expect(
      dom.querySelector('[role="progressbar"][aria-label="Sending"] [data-activity-indicator]'),
    ).not.toBeNull();
    expect(dom.querySelector('[aria-label="Transcribing"]')).toBeNull();

    await act(async () => {
      releaseSingleReply();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(1);
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(0);

    await renderNode(mailScreen(b1.detail.id));
    await flush();

    await click(dom.querySelector('[aria-label="Start dictation: Deploy API?"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(3);
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(1);
    expect(
      dom.querySelector('[aria-label="Transcribing: Deploy API?"] [data-activity-indicator]'),
    ).not.toBeNull();
    const bundleQuestionSend = dom.querySelector('[aria-label="Sending"]');
    expect(bundleQuestionSend?.getAttribute("role")).toBe("button");
    expect(bundleQuestionSend?.getAttribute("aria-disabled")).toBe("true");
    expect(bundleQuestionSend?.querySelector("[data-activity-indicator]")).toBeNull();

    await act(async () => {
      dom
        .querySelector('[aria-label="Transcribing: Deploy API?"]')!
        .dispatchEvent(
          new CustomEvent("t3-accessibility-action", { detail: { actionName: "cancel" } }),
        );
    });
    await flush();
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(0);

    await click(dom.querySelector('[aria-label="Start dictation"]'));
    await click(dom.querySelector('[aria-label="Send"]'));
    expect(voice.pending).toHaveLength(4);
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(1);
    expect(
      dom.querySelector('[aria-label="Transcribing"] [data-activity-indicator]'),
    ).not.toBeNull();
    const bundleReplySend = dom.querySelector('[aria-label="Sending"]');
    expect(bundleReplySend?.getAttribute("role")).toBe("button");
    expect(bundleReplySend?.getAttribute("aria-disabled")).toBe("true");
    expect(bundleReplySend?.querySelector("[data-activity-indicator]")).toBeNull();

    const releaseBundleReply = harness.holdNextReply();
    await act(async () => {
      voice.pending[3]!.resolve("Ship bundle");
    });
    await flush();

    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(1);
    expect(
      dom.querySelector('[role="progressbar"][aria-label="Sending"] [data-activity-indicator]'),
    ).not.toBeNull();
    expect(dom.querySelector('[aria-label="Transcribing"]')).toBeNull();

    await act(async () => {
      releaseBundleReply();
    });
    await flush();
    expect(harness.replyCalls).toHaveLength(2);
    expect(dom.querySelectorAll("[data-activity-indicator]")).toHaveLength(0);
  });
});
