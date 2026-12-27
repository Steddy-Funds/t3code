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
import { clearComposerPanelFillsEnvironment } from "@t3tools/client-runtime/state/composer-panel";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { EnvironmentSessions } from "@t3tools/client-runtime/state/session";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MAIL_REPLY_MAX_CHARS,
  type MailDetail,
  MailFileHash,
  type MailFileView,
  type MailHeldResult,
  MailId,
  MailMessageId,
  type MailPanel,
  type MailReply,
  type MailSaveDraftResult,
  MailboxUnreachableError,
  type OpenMailQuestion,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { COMPOSER_FILL_METHOD } from "@t3tools/shared/htmlRender";
import {
  NavigationContext,
  type NavigationProp,
  type ParamListBase,
} from "@react-navigation/native";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, type Atom } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { mailboxEnvironment, mailboxStateAtom, type MailboxState } from "./mailboxState";
import { readMailDraft, saveMailDraft } from "./mailDraft";
import { MailRouteScreen } from "./MailRouteScreen";
import { MailUndoNotice } from "./MailUndoNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type MailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

type TextInputElement = HTMLInputElement & {
  readonly t3ChangeText?: (text: string) => void;
};

type WebViewElement = HTMLDivElement & {
  readonly t3InjectedScripts?: ReadonlyArray<string>;
  readonly t3ShouldStartLoad?: (url: string) => boolean;
};

const ENV = EnvironmentId.make("env-mail-panel");
const BASE_URL = "https://environment.test";
const AT = IsoDateTime.make("2026-12-26T12:00:00.000Z");
const UNDO_UNTIL = IsoDateTime.make("2026-12-26T12:00:10.000Z");
const HELD_RESULT: MailHeldResult = { now: AT, undoUntil: UNDO_UNTIL };

const origin = {
  arrivedOver: { via: "this_machine", machine: "desk" },
  claimed: {
    environmentId: ENV,
    machine: "desk",
    origin: "internal",
    client: "Underwriting",
  },
} as const;

const msgId = (n: number) =>
  MailMessageId.make(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);

const panelDef = (overrides: Partial<MailPanel> = {}): MailPanel => ({
  title: "Pick slot",
  height: 140,
  page: { file: "panel.html" },
  ...overrides,
});

const panelFileView = (
  panel: MailPanel,
  sha256: MailFileHash,
  state: MailFileView["state"] = "here",
): MailFileView => ({
  name: panel.page.file,
  sha256,
  bytes: 320,
  mimeType: "text/html",
  state,
  page: { title: panel.title, height: panel.height },
});

const pdfFileView = (name: string, sha256: MailFileHash): MailFileView => ({
  name,
  sha256,
  bytes: 4096,
  mimeType: "application/pdf",
  state: "here",
});

const policyQuestion = (overrides: Partial<OpenMailQuestion> = {}): OpenMailQuestion => ({
  id: "policy-agent:panel-rule",
  header: "Standing rule",
  question: "Allow off-peak slot picks without asking next time?",
  options: [{ label: "Always allow" }, { label: "Ask me" }],
  askedBy: "policy_agent",
  ...overrides,
});

function makeMailDetail(overrides: Partial<MailDetail> & { readonly id: MailId }): MailDetail {
  const messages: MailDetail["messages"] = overrides.messages ?? [
    {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Pick a deployment slot.",
      files: [],
      questions: [],
    },
  ];
  return {
    revision: 1,
    kind: "decision",
    status: { state: "open" },
    title: "Deployment slot",
    originalTitle: "Deployment slot",
    sentAt: AT,
    opened: true,
    origin,
    messages,
    questionCount: 0,
    fileCount: 0,
    questions: [],
    actions: [],
    combined: [],
    predictions: {},
    about: [],
    panel: null,
    written: null,
    closing: null,
    draft: null,
    ...overrides,
  } as unknown as MailDetail;
}

interface RpcHandlers {
  readonly getMail: (input: { readonly mailId: MailId }) => MailDetail;
  readonly reply?: (input: {
    readonly mails: ReadonlyArray<{
      readonly mailId: MailId;
      readonly messageId: MailMessageId;
      readonly lastSeen: number;
      readonly reply: MailReply;
    }>;
  }) => MailHeldResult | Promise<MailHeldResult>;
  readonly saveDraft?: (input: {
    readonly mailId: MailId;
    readonly newest: number;
    readonly reply: MailReply;
    readonly basedOn: string | null;
  }) => MailSaveDraftResult;
  readonly undo?: (input: {
    readonly mails: ReadonlyArray<{
      readonly mailId: MailId;
      readonly messageId: MailMessageId | null;
    }>;
  }) => unknown;
}

const activeAppRpc: { current: RpcHandlers | null } = { current: null };
let appRpcInstalled = false;

async function installAppRpc(options: {
  readonly mail: MailDetail;
  readonly handlers: RpcHandlers;
  readonly panelAssets?: ReadonlyArray<{
    readonly sha256: MailFileHash;
    readonly relativeUrl: string;
  }>;
  readonly canReply?: boolean;
}) {
  const canReply = options.canReply ?? true;
  activeAppRpc.current = options.handlers;

  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    appAtomRegistry.ensureNode(atom).setInitialValue(value);
    appAtomRegistry.mount(atom);
  };

  if (!appRpcInstalled) {
    appRpcInstalled = true;
    const envRegistryLayer = Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const target = new PrimaryConnectionTarget({
          environmentId: ENV,
          label: "desk",
          httpBaseUrl: BASE_URL,
          wsBaseUrl: "wss://environment.test",
        });
        const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
          desired: true,
          network: "online" as const,
          attempt: 1,
          generation: 1,
        });
        const session = yield* SubscriptionRef.make(
          Option.some({
            client: {
              [WS_METHODS.mailboxSubscribe]: () => Stream.never,
              [WS_METHODS.mailboxGet]: (input: { readonly mailId: MailId }) =>
                Effect.sync(() => activeAppRpc.current!.getMail(input)),
              [WS_METHODS.mailboxReply]: (
                input: Parameters<NonNullable<RpcHandlers["reply"]>>[0],
              ) =>
                Effect.tryPromise({
                  try: () => Promise.resolve(activeAppRpc.current!.reply?.(input) ?? HELD_RESULT),
                  catch: () => new MailboxUnreachableError({ environmentId: ENV }),
                }),
              [WS_METHODS.mailboxSaveDraft]: (
                input: Parameters<NonNullable<RpcHandlers["saveDraft"]>>[0],
              ) =>
                Effect.sync(
                  () =>
                    activeAppRpc.current!.saveDraft?.(input) ?? {
                      outcome: "saved" as const,
                      draft: { reply: input.reply, savedAt: AT },
                    },
                ),
              [WS_METHODS.mailboxUndo]: (input: Parameters<NonNullable<RpcHandlers["undo"]>>[0]) =>
                Effect.sync(() => {
                  activeAppRpc.current!.undo?.(input);
                  return { undone: true };
                }),
              [WS_METHODS.mailboxOpened]: () => Effect.void,
              [WS_METHODS.mailboxLeft]: () => Effect.void,
            },
            ready: Effect.void,
          } as unknown as RpcSession),
        );
        const prepared = yield* SubscriptionRef.make(
          Option.some({ httpBaseUrl: BASE_URL } as unknown as PreparedConnection),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state,
          session,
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
          stateChanges: () => SubscriptionRef.changes(supervisor.state),
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "entries" | "run" | "followStream" | "stateChanges"
        >;
        return envRegistry as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"];
      }),
    );

    hold(
      connectionAtomRuntime.layer,
      Layer.mergeAll(
        envRegistryLayer,
        Layer.succeed(
          EnvironmentSessions.EnvironmentSessions,
          EnvironmentSessions.EnvironmentSessions.of({
            initialConfig: () => Stream.make(Option.none()),
            preparedConnection: () =>
              Stream.make(Option.some({ httpBaseUrl: BASE_URL } as unknown as PreparedConnection)),
            transportSession: () => Stream.make(Option.none()),
            sessionGeneration: () => Stream.make(1),
            authorize: () => Effect.void,
          }),
        ),
      ) as never,
    );
    hold(mobilePreferencesAtom, AsyncResult.success({}));
    hold(environmentCatalog.catalogValueAtom, {
      isReady: true,
      entries: new Map<EnvironmentId, ConnectionCatalogEntry>([
        [
          ENV,
          {
            target: { environmentId: ENV, label: "desk" },
          } as unknown as ConnectionCatalogEntry,
        ],
      ]),
    });
    hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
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
      environmentSession.preparedConnectionValueAtom(ENV),
      Option.some({ httpBaseUrl: BASE_URL } as unknown as PreparedConnection),
    );
    hold(
      environmentSession.transportSessionAtom(ENV),
      AsyncResult.success(Option.none<RpcSession>()),
    );
    hold(mailboxStateAtom, {
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails: [],
        counts: { open: 1, incoming: 0 },
        icons: {},
        closedRevision: 1,
        stuck: [],
      } as unknown as MailboxView,
    });
  }

  const setAtom = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    appAtomRegistry.ensureNode(atom).setInitialValue(value);
    appAtomRegistry.mount(atom);
  };

  const sessionValue = AsyncResult.success({
    authenticated: true,
    auth: {
      policy: "remote-reachable" as const,
      bootstrapMethods: ["one-time-token" as const],
      sessionMethods: ["bearer-access-token" as const],
      sessionCookieName: "session",
    },
    scopes: canReply ? [AuthOrchestrationOperateScope] : [],
  });
  await act(async () => {
    setAtom(environmentSession.sessionStateAtom(ENV), sessionValue);
  });

  const mailAtom = mailboxEnvironment.mail({
    environmentId: ENV,
    input: { mailId: options.mail.id },
  });
  await act(async () => {
    setAtom(mailAtom, AsyncResult.success(options.mail));
  });

  for (const { sha256, relativeUrl } of options.panelAssets ?? []) {
    const atom = assetEnvironment.createUrl({
      environmentId: ENV,
      input: {
        resource: {
          _tag: "mail-file",
          mailId: options.mail.id,
          sha256,
          renderIntent: "composer-panel",
        },
      },
    });
    const assetValue = AsyncResult.success({
      relativeUrl,
      expiresAt: Date.UTC(2030, 0, 1),
    }) as never;
    await act(async () => {
      setAtom(atom, assetValue);
    });
  }

  return {
    updateMail: async (next: MailDetail) => {
      await act(async () => {
        setAtom(mailAtom, AsyncResult.success(next));
      });
    },
  };
}

function makeTestNavigation(options?: {
  readonly goBack?: () => void;
  readonly state?: {
    readonly index: number;
    readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: unknown }>;
  };
}) {
  return {
    addListener: () => () => undefined,
    canGoBack: () => true,
    isFocused: () => true,
    getParent: () => undefined,
    getState: () => options?.state ?? { index: 0, routes: [] },
    dispatch: () => undefined,
    goBack: options?.goBack ?? (() => undefined),
    navigate: () => undefined,
    setOptions: () => undefined,
  } as unknown as NavigationProp<ParamListBase>;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderMailScreen(mailId: MailId, nav?: NavigationProp<ParamListBase>) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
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
  const node: ReactNode = (
    <RegistryContext value={appAtomRegistry}>
      <AppearancePreferencesProvider>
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
      </AppearancePreferencesProvider>
    </RegistryContext>
  );
  await act(async () => {
    root!.render(node);
  });
  return container;
}

async function flushMicrotasks(turns = 6) {
  for (let index = 0; index < turns; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function flushAnimationFrame() {
  await act(async () => {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  });
}

async function setInputValue(input: TextInputElement, value: string) {
  if (input.t3ChangeText !== undefined) {
    await act(async () => {
      input.t3ChangeText!(value);
    });
    return;
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const inputText = (input: HTMLInputElement) => input.dataset.value ?? input.value;

function mountPanelRelay(webView: WebViewElement) {
  const html = webView.dataset.html;
  if (!html) throw new Error("Expected WebView to carry relay HTML");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error("Expected relay script inside WebView HTML");

  const postedToFrame: Array<unknown> = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const frame = {
    src: "",
    contentWindow: { postMessage: (data: unknown) => postedToFrame.push(data) },
    setAttribute: () => undefined,
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(`frame:${key}`, listener),
    remove: () => undefined,
  };
  const host = {
    documentElement: { style: { colorScheme: "light" } },
    createElement: () => frame,
    activeElement: null as typeof frame | null,
    body: { append: () => undefined },
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(`doc:${key}`, listener),
  };
  const userActivation = { isActive: false };
  const view: {
    ReactNativeWebView: { postMessage: (data: string) => void };
    addEventListener: (key: string, listener: (event: unknown) => void) => void;
    t3PostTheme?: (message: unknown) => void;
    t3PostFillLimit?: (message: unknown) => void;
  } = {
    ReactNativeWebView: {
      postMessage: (data: string) => {
        webView.dispatchEvent(new CustomEvent("t3-webview-message", { detail: { data } }));
      },
    },
    addEventListener: (key: string, listener: (event: unknown) => void) =>
      listeners.set(key, listener),
  };

  new Function("window", "document", "navigator", script)(view, host, { userActivation });
  listeners.get("frame:load")?.({});
  listeners.get("message")?.({
    source: frame.contentWindow,
    data: { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 140 } },
  });

  const post = async (
    text: string,
    options?: { readonly active?: boolean; readonly focused?: boolean },
  ) => {
    host.activeElement = options?.focused === false ? null : frame;
    userActivation.isActive = options?.active !== false;
    await act(async () => {
      listeners.get("message")?.({
        source: frame.contentWindow,
        data: { jsonrpc: "2.0", method: COMPOSER_FILL_METHOD, params: { text } },
      });
    });
  };

  return {
    frameSrc: frame.src,
    postedToFrame,
    pick: (text: string) => post(text),
    unfocusedPick: (text: string) => post(text, { focused: false, active: false }),
    shouldStartLoad: (url: string) => webView.t3ShouldStartLoad?.(url) ?? false,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearComposerPanelFillsEnvironment(appAtomRegistry, ENV);
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("MailRouteScreen agent panel", () => {
  it("shows the panel above the reply composer, hides its page from the mail file list, and restricts navigation to its own URL", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000501");
    const panel = panelDef();
    const panelSha = MailFileHash.make("1".repeat(64));
    const reportSha = MailFileHash.make("2".repeat(64));
    const assetPath = "/api/assets/signed/panel-1.html";
    const mail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Choose a deployment slot.",
          panel,
          files: [panelFileView(panel, panelSha, "here"), pdfFileView("report.pdf", reportSha)],
          questions: [],
        },
      ],
    });

    await installAppRpc({
      mail,
      handlers: { getMail: () => mail },
      panelAssets: [{ sha256: panelSha, relativeUrl: assetPath }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    expect(dom.textContent).toContain("Pick slot · agent panel");
    expect(dom.textContent).toContain("fills reply");
    const webView = dom.querySelector<WebViewElement>('[data-webview][aria-label="Pick slot"]');
    expect(webView).not.toBeNull();
    expect(webView!.dataset.allowFileAccess).toBe("false");
    expect(webView!.dataset.allowsLinkPreview).toBe("false");
    expect(webView!.dataset.supportMultipleWindows).toBe("false");
    expect(webView!.dataset.nestedScrollEnabled).toBe("true");

    const input = dom.querySelector<HTMLInputElement>('[aria-label="Reply to Underwriting"]');
    expect(input).not.toBeNull();
    expect(
      webView!.compareDocumentPosition(input!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);

    expect(dom.querySelector('[aria-label="Download report.pdf"]')).not.toBeNull();
    expect(dom.querySelector('[aria-label="Download panel.html"]')).toBeNull();
    expect(dom.textContent).not.toContain("panel.html");

    const relay = mountPanelRelay(webView!);
    const panelUrl = `${BASE_URL}${assetPath}`;
    expect(relay.shouldStartLoad("about:blank")).toBe(true);
    expect(relay.shouldStartLoad(`${panelUrl}#t3-theme=1`)).toBe(true);
    expect(relay.shouldStartLoad(`${panelUrl}?download=1`)).toBe(false);
    expect(relay.shouldStartLoad("https://evil.example/phish")).toBe(false);
    expect(relay.shouldStartLoad("mailto:user@example.com")).toBe(false);
  });

  it("waits quietly while the panel page arrives, appears once here, and shows one quiet line when missing", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000502");
    const panel = panelDef({ title: "Schedule window" });
    const panelSha = MailFileHash.make("3".repeat(64));
    const assetPath = "/api/assets/signed/panel-2.html";
    const arrivingMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Pick a window.",
          panel,
          files: [panelFileView(panel, panelSha, "arriving")],
          questions: [],
        },
      ],
    });
    const readyMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Pick a window.",
          panel,
          files: [panelFileView(panel, panelSha, "here")],
          questions: [],
        },
      ],
    });
    let currentMail = arrivingMail;

    const { updateMail } = await installAppRpc({
      mail: arrivingMail,
      handlers: { getMail: () => currentMail },
      panelAssets: [{ sha256: panelSha, relativeUrl: assetPath }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    expect(dom.querySelector("[data-webview]")).toBeNull();
    expect(dom.textContent).not.toContain("Schedule window");
    expect(dom.textContent).not.toContain("Unable to load");
    expect(dom.textContent).not.toContain("panel.html");

    currentMail = readyMail;
    await updateMail(readyMail);
    await flushMicrotasks();

    expect(dom.textContent).toContain("Schedule window · agent panel");
    expect(dom.querySelector('[data-webview][aria-label="Schedule window"]')).not.toBeNull();

    const failedMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Pick a window.",
          panel,
          files: [panelFileView(panel, panelSha, "failed")],
          questions: [],
        },
      ],
    });
    currentMail = failedMail;
    await updateMail(failedMail);
    await flushMicrotasks();

    expect(dom.querySelector("[data-webview]")).toBeNull();
    expect(dom.textContent).toContain("Unable to load Schedule window");
  });

  it("freezes the panel to shown messages while a newer message waits, then switches or clears when shown", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000503");
    const firstPanel = panelDef({ title: "First picker", page: { file: "first.html" } });
    const secondPanel = panelDef({ title: "Second picker", page: { file: "second.html" } });
    const sha1 = MailFileHash.make("4".repeat(64));
    const sha2 = MailFileHash.make("5".repeat(64));
    const msg1: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Initial options.",
      panel: firstPanel,
      files: [panelFileView(firstPanel, sha1, "here")],
      questions: [],
    };
    const msg2: AgentMailMessage = {
      id: msgId(2),
      seq: 2,
      at: AT,
      by: "agent",
      body: "Updated options.",
      panel: secondPanel,
      files: [panelFileView(secondPanel, sha2, "here")],
      questions: [],
    };
    const msg3: AgentMailMessage = {
      id: msgId(3),
      seq: 3,
      at: AT,
      by: "agent",
      body: "No picker needed anymore.",
      panel: null,
      files: [],
      questions: [],
    };
    let currentMail = makeMailDetail({
      id: mailId,
      panel: { ...firstPanel, seq: 1 },
      messages: [msg1],
    });

    const { updateMail } = await installAppRpc({
      mail: currentMail,
      handlers: { getMail: () => currentMail },
      panelAssets: [
        { sha256: sha1, relativeUrl: "/api/assets/signed/first.html" },
        { sha256: sha2, relativeUrl: "/api/assets/signed/second.html" },
      ],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const firstWebView = dom.querySelector<WebViewElement>(
      '[data-webview][aria-label="First picker"]',
    )!;
    expect(firstWebView).not.toBeNull();
    const firstRelay = mountPanelRelay(firstWebView);
    await firstRelay.pick("Option A");

    // A second agent message arrives with a new panel while the draft is non-empty.
    currentMail = makeMailDetail({
      id: mailId,
      panel: { ...secondPanel, seq: 2 },
      messages: [msg1, msg2],
    });
    await updateMail(currentMail);
    await flushMicrotasks();

    const wroteButton = dom.querySelector<HTMLElement>('[aria-label="Underwriting wrote"]');
    expect(wroteButton).not.toBeNull();
    expect(dom.textContent).toContain("First picker · agent panel");
    expect(dom.textContent).not.toContain("Second picker");

    // Showing the waiting message switches the panel to msg 2's panel.
    await act(async () => {
      wroteButton!.click();
    });
    await flushMicrotasks();

    expect(dom.textContent).toContain("Second picker · agent panel");
    expect(dom.querySelector('[data-webview][aria-label="Second picker"]')).not.toBeNull();

    // A third agent message clears the panel while the draft is still non-empty.
    currentMail = makeMailDetail({
      id: mailId,
      panel: null,
      messages: [msg1, msg2, msg3],
    });
    await updateMail(currentMail);
    await flushMicrotasks();

    expect(dom.textContent).toContain("Second picker · agent panel");
    const secondWroteButton = dom.querySelector<HTMLElement>('[aria-label="Underwriting wrote"]')!;
    expect(secondWroteButton).not.toBeNull();

    await act(async () => {
      secondWroteButton.click();
    });
    await flushMicrotasks();

    expect(dom.querySelector("[data-webview]")).toBeNull();
    expect(dom.textContent).not.toContain("Second picker");
  });

  it("stays beside the policy agent question on the user's turn, and hides off-turn, in closed mails, and on read-only connections", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000504");
    const panel = panelDef({ title: "Slot picker" });
    const panelSha = MailFileHash.make("6".repeat(64));
    const policyQ = policyQuestion();
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Choose a deployment slot.",
      panel,
      files: [panelFileView(panel, panelSha, "here")],
      questions: [policyQ],
    };
    let currentMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      questionCount: 1,
      questions: [policyQ],
      messages: [agentMsg],
    });
    const postedReplies: Array<MailReply> = [];

    const { updateMail } = await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => currentMail,
        reply: (input) => {
          const sent = input.mails[0]!;
          postedReplies.push(sent.reply);
          currentMail = {
            ...currentMail,
            messages: [
              ...currentMail.messages,
              {
                id: sent.messageId,
                seq: currentMail.messages.length + 1,
                at: AT,
                by: "user",
                lastSeen: sent.lastSeen,
                surface: "mobile",
                reply: sent.reply,
                delivery: { reached: "not_yet" },
                undoUntil: UNDO_UNTIL,
              },
            ],
          };
          return HELD_RESULT;
        },
      },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/slot-picker.html" }],
    });

    const goBack = vi.fn();
    const nav = makeTestNavigation({
      goBack,
      state: {
        index: 1,
        routes: [
          { name: "Home" },
          { name: "Mail", params: { environmentId: String(ENV), mailId: String(mailId) } },
        ],
      },
    });
    const dom = await renderMailScreen(mailId, nav);
    await flushMicrotasks();

    // Both the policy agent question and the panel appear together.
    const policyRegion = dom.querySelector('[aria-label="Policy agent"]');
    expect(policyRegion).not.toBeNull();
    expect(dom.querySelector('[data-webview][aria-label="Slot picker"]')).not.toBeNull();

    // Answering only the policy question leaves the mail open and keeps the panel active.
    await act(async () => {
      policyRegion!
        .querySelector<HTMLElement>('[role="radio"][aria-label="Always allow"]')!
        .click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();

    expect(postedReplies).toHaveLength(1);
    expect(postedReplies[0]!.answers).toEqual({ [policyQ.id]: { picked: ["Always allow"] } });
    expect(goBack).not.toHaveBeenCalled();

    const webViewAfterPolicy = dom.querySelector<WebViewElement>(
      '[data-webview][aria-label="Slot picker"]',
    );
    expect(webViewAfterPolicy).not.toBeNull();
    const relay = mountPanelRelay(webViewAfterPolicy!);
    await relay.pick("Slot B");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();
    expect(postedReplies).toHaveLength(2);
    expect(postedReplies[1]!.text).toBe("Slot B");

    // Off the user's turn (held: answered) hides the panel even when a policy question remains answerable.
    const heldMail = makeMailDetail({
      id: mailId,
      status: { state: "held", outcome: "answered", undoUntil: UNDO_UNTIL },
      panel: { ...panel, seq: 1 },
      questionCount: 1,
      questions: [policyQ],
      messages: [agentMsg],
    });
    currentMail = heldMail;
    await updateMail(heldMail);
    await flushMicrotasks();
    expect(dom.querySelector('[aria-label="Policy agent"]')).not.toBeNull();
    expect(dom.querySelector("[data-webview]")).toBeNull();

    // Closed mails (answered, done, withdrawn, returned) never show the panel or leak panel.html into files.
    const closedStatuses: ReadonlyArray<MailDetail["status"]> = [
      { state: "closed", outcome: "answered", closedAt: AT },
      { state: "closed", outcome: "done", closedAt: AT },
      { state: "closed", outcome: "withdrawn", closedAt: AT },
      { state: "closed", outcome: "returned", closedAt: AT },
    ];
    for (const status of closedStatuses) {
      const closedMail = makeMailDetail({
        id: mailId,
        status,
        panel: { ...panel, seq: 1 },
        messages: [agentMsg],
      });
      currentMail = closedMail;
      await updateMail(closedMail);
      await flushMicrotasks();
      expect(dom.querySelector("[data-webview]")).toBeNull();
      expect(dom.textContent).not.toContain("panel.html");
    }

    // Read-only connections hide the panel even on an open mail.
    const openMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [agentMsg],
    });
    currentMail = openMail;
    await installAppRpc({
      mail: openMail,
      handlers: { getMail: () => openMail },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/slot-picker.html" }],
      canReply: false,
    });
    await flushMicrotasks();
    expect(dom.querySelector("[data-webview]")).toBeNull();
  });

  it("applies picks through the relay with normalization, replaces prior picks, handles refusals and the 50,000 limit, scrolls to end, and never focuses or sends", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000505");
    const panel = panelDef({ title: "Approve plan" });
    const panelSha = MailFileHash.make("7".repeat(64));
    const replySpy = vi.fn(() => HELD_RESULT);
    const mail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Pick an option.",
          panel,
          files: [panelFileView(panel, panelSha, "here")],
          questions: [],
        },
      ],
    });

    await installAppRpc({
      mail,
      handlers: { getMail: () => mail, reply: replySpy },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/plan.html" }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const input = dom.querySelector<TextInputElement>('[aria-label="Reply to Underwriting"]')!;
    const webView = dom.querySelector<WebViewElement>('[data-webview][aria-label="Approve plan"]')!;
    const relay = mountPanelRelay(webView);

    // Existing user text stays untouched, and the composer stays unfocused.
    await setInputValue(input, "Keep spend under $100.");
    input.blur();

    // Unfocused/unactivated post from the panel frame is dropped by the relay.
    await relay.unfocusedPick("Sneaky fill");
    expect(inputText(input)).toBe("Keep spend under $100.");

    // First pick normalizes mentions, never sends, scrolls to end, and does not raise the keyboard.
    await relay.pick("Assign to @sam");
    await flushAnimationFrame();
    const expectedFirst = "Keep spend under $100.\n\nAssign to @\u2060sam";
    expect(inputText(input)).toBe(expectedFirst);
    expect(replySpy).not.toHaveBeenCalled();
    expect(input.dataset.selectionStart).toBe(String(expectedFirst.length));
    expect(input.dataset.selectionEnd).toBe(String(expectedFirst.length));
    expect(document.activeElement).not.toBe(input);

    // Second pick replaces only the previous pick and keeps the user's words.
    await relay.pick("Run tonight");
    await flushAnimationFrame();
    const expectedSecond = "Keep spend under $100.\n\nRun tonight";
    expect(inputText(input)).toBe(expectedSecond);
    expect(input.dataset.selectionStart).toBe(String(expectedSecond.length));
    expect(input.dataset.selectionEnd).toBe(String(expectedSecond.length));

    // Refused pick strips the untouched prior pick and shows the short refusal line.
    await relay.pick("[notes.md](dir/notes.md)");
    await flushAnimationFrame();
    expect(inputText(input)).toBe("Keep spend under $100.");
    expect(dom.textContent).toContain("That pick couldn't be added to the reply.");
    expect(input.dataset.selectionStart).toBe(String("Keep spend under $100.".length));

    // A later valid pick clears the refusal line.
    await relay.pick("Ship Friday");
    await flushAnimationFrame();
    expect(inputText(input)).toBe("Keep spend under $100.\n\nShip Friday");
    expect(dom.textContent).not.toContain("That pick couldn't be added to the reply.");

    // If the user edited the pick, a refused >50,000-char pick keeps the user's edited text.
    await setInputValue(input, "Keep spend under $100.\n\nShip Friday morning");
    await relay.pick("x".repeat(MAIL_REPLY_MAX_CHARS + 1));
    expect(inputText(input)).toBe("Keep spend under $100.\n\nShip Friday morning");
    expect(dom.textContent).toContain("That pick couldn't be added to the reply.");

    // Combined 50,000-char limit declines an oversized pick, keeps tracking prior pick, and posts live fill limits.
    const nearLimitPrefix = "a".repeat(MAIL_REPLY_MAX_CHARS - 10);
    await setInputValue(input, nearLimitPrefix);
    expect(webView.t3InjectedScripts?.some((s) => s.includes("t3PostFillLimit"))).toBe(true);
    await relay.pick("OK");
    expect(inputText(input)).toBe(`${nearLimitPrefix}\n\nOK`);
    expect(dom.textContent).not.toContain("That pick couldn't be added to the reply.");

    await relay.pick("123456789012");
    expect(inputText(input)).toBe(`${nearLimitPrefix}\n\nOK`);
    expect(dom.textContent).toContain("That pick couldn't be added to the reply.");

    await relay.pick("Go");
    expect(inputText(input)).toBe(`${nearLimitPrefix}\n\nGo`);
    expect(dom.textContent).not.toContain("That pick couldn't be added to the reply.");
    expect(replySpy).not.toHaveBeenCalled();
  });

  it("saves, flushes, sends, and restores a panel pick on Undo", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000506");
    const panel = panelDef({ title: "Approval picker" });
    const panelSha = MailFileHash.make("8".repeat(64));
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Pick an approval option.",
      panel,
      files: [panelFileView(panel, panelSha, "here")],
      questions: [],
    };
    let currentMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [agentMsg],
    });
    const savedDrafts: Array<MailReply> = [];
    const sentReplies: Array<MailReply> = [];
    const undoCalls: Array<MailId> = [];

    const { updateMail } = await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => currentMail,
        saveDraft: (input) => {
          savedDrafts.push(input.reply);
          return {
            outcome: "saved",
            draft: { reply: input.reply, savedAt: AT },
          };
        },
        reply: (input) => {
          const sent = input.mails[0]!;
          sentReplies.push(sent.reply);
          currentMail = {
            ...currentMail,
            status: { state: "held", outcome: "answered", undoUntil: UNDO_UNTIL },
            messages: [
              ...currentMail.messages,
              {
                id: sent.messageId,
                seq: 2,
                at: AT,
                by: "user",
                lastSeen: sent.lastSeen,
                surface: "mobile",
                reply: sent.reply,
                delivery: { reached: "not_yet" },
                undoUntil: UNDO_UNTIL,
              },
            ],
          };
          return HELD_RESULT;
        },
        undo: (input) => {
          undoCalls.push(...input.mails.map((each) => each.mailId));
          currentMail = makeMailDetail({
            id: mailId,
            panel: { ...panel, seq: 1 },
            messages: [agentMsg],
          });
          return undefined;
        },
      },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/approval.html" }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const webView = dom.querySelector<WebViewElement>(
      '[data-webview][aria-label="Approval picker"]',
    )!;
    const relay = mountPanelRelay(webView);
    await relay.pick("Approve Option B");

    const ref = { environmentId: ENV, mailId };
    expect(readMailDraft(ref, currentMail).text).toBe("Approve Option B");

    // Flushing the draft sends the panel pick through mailbox.saveDraft.
    await act(async () => {
      await saveMailDraft(ref);
    });
    expect(savedDrafts).toHaveLength(1);
    expect(savedDrafts[0]!.text).toBe("Approve Option B");

    // Sending dispatches the reply with the picked text and exposes Undo.
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();
    await updateMail(currentMail);
    await flushMicrotasks();

    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0]!.text).toBe("Approve Option B");
    expect(dom.querySelector("[data-webview]")).toBeNull();

    const undoButton = dom.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]');
    expect(undoButton).not.toBeNull();
    await act(async () => {
      undoButton!.click();
    });
    await flushMicrotasks();
    await updateMail(currentMail);
    await flushMicrotasks();

    expect(undoCalls).toEqual([mailId]);
    const restoredInput = dom.querySelector<HTMLInputElement>(
      '[aria-label="Reply to Underwriting"]',
    )!;
    expect(restoredInput.value).toBe("Approve Option B");
    expect(readMailDraft(ref, currentMail).text).toBe("Approve Option B");

    // A new pick on the restored panel replaces the restored pick cleanly.
    const restoredWebView = dom.querySelector<WebViewElement>(
      '[data-webview][aria-label="Approval picker"]',
    );
    expect(restoredWebView).not.toBeNull();
    const restoredRelay = mountPanelRelay(restoredWebView!);
    await restoredRelay.pick("Approve Option C");
    expect(restoredInput.value).toBe("Approve Option C");
    expect(readMailDraft(ref, currentMail).text).toBe("Approve Option C");
  });

  it("remembers the last pick across Send, screen unmount, Undo from the list, and remount", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000507");
    const panel = panelDef({ title: "Approval picker" });
    const panelSha = MailFileHash.make("9".repeat(64));
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Pick an approval option.",
      panel,
      files: [panelFileView(panel, panelSha, "here")],
      questions: [],
    };
    let currentMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [agentMsg],
    });
    const undoCalls: Array<MailId> = [];

    const { updateMail } = await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => currentMail,
        reply: (input) => {
          const sent = input.mails[0]!;
          currentMail = {
            ...currentMail,
            status: { state: "held", outcome: "answered", undoUntil: UNDO_UNTIL },
            messages: [
              ...currentMail.messages,
              {
                id: sent.messageId,
                seq: 2,
                at: AT,
                by: "user",
                lastSeen: sent.lastSeen,
                surface: "mobile",
                reply: sent.reply,
                delivery: { reached: "not_yet" },
                undoUntil: UNDO_UNTIL,
              },
            ],
          };
          return HELD_RESULT;
        },
        undo: (input) => {
          undoCalls.push(...input.mails.map((each) => each.mailId));
          currentMail = makeMailDetail({
            id: mailId,
            panel: { ...panel, seq: 1 },
            messages: [agentMsg],
          });
          return undefined;
        },
      },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/approval-2.html" }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const webView = dom.querySelector<WebViewElement>(
      '[data-webview][aria-label="Approval picker"]',
    )!;
    const relay = mountPanelRelay(webView);
    await relay.pick("Approve Option B");

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();
    await updateMail(currentMail);
    await flushMicrotasks();

    await act(async () => {
      root!.unmount();
    });
    root = null;
    container?.remove();
    container = null;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <RegistryContext value={appAtomRegistry}>
          <AppearancePreferencesProvider>
            <NavigationContext value={makeTestNavigation()}>
              <MailUndoNotice openMailKey={null} />
            </NavigationContext>
          </AppearancePreferencesProvider>
        </RegistryContext>,
      );
    });
    await flushMicrotasks();

    const listUndo = container.querySelector<HTMLElement>('[role="button"][aria-label="Undo"]');
    expect(listUndo).not.toBeNull();
    await act(async () => {
      listUndo!.click();
    });
    await flushMicrotasks();
    await updateMail(currentMail);
    await flushMicrotasks();
    expect(undoCalls).toEqual([mailId]);

    await act(async () => {
      root!.unmount();
    });
    root = null;
    container?.remove();
    container = null;

    const reopenedDom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const reopenedInput = reopenedDom.querySelector<HTMLInputElement>(
      '[aria-label="Reply to Underwriting"]',
    )!;
    expect(reopenedInput.value).toBe("Approve Option B");

    const reopenedWebView = reopenedDom.querySelector<WebViewElement>(
      '[data-webview][aria-label="Approval picker"]',
    )!;
    const reopenedRelay = mountPanelRelay(reopenedWebView);
    await reopenedRelay.pick("Approve Option C");
    expect(reopenedInput.value).toBe("Approve Option C");
    expect(readMailDraft({ environmentId: ENV, mailId }, currentMail).text).toBe(
      "Approve Option C",
    );
  });

  it("re-posts theme and remaining fill limit when the WebView finishes loading", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000508");
    const panel = panelDef({ title: "Slot picker" });
    const panelSha = MailFileHash.make("a".repeat(64));
    const mail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      messages: [
        {
          id: msgId(1),
          seq: 1,
          at: AT,
          by: "agent",
          body: "Pick a slot.",
          panel,
          files: [panelFileView(panel, panelSha, "here")],
          questions: [],
        },
      ],
    });

    await installAppRpc({
      mail,
      handlers: { getMail: () => mail },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/load-end.html" }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const input = dom.querySelector<TextInputElement>('[aria-label="Reply to Underwriting"]')!;
    const webView = dom.querySelector<WebViewElement>('[data-webview][aria-label="Slot picker"]')!;
    await setInputValue(input, "1234567890");
    await flushMicrotasks();

    const beforeCount = webView.t3InjectedScripts?.length ?? 0;
    await act(async () => {
      webView.dispatchEvent(new CustomEvent("t3-webview-load-end"));
    });

    const afterLoad = (webView.t3InjectedScripts ?? []).slice(beforeCount);
    expect(afterLoad.some((script) => script.includes("t3PostTheme"))).toBe(true);
    expect(
      afterLoad.some(
        (script) =>
          script.includes("t3PostFillLimit") &&
          script.includes(`"maxChars":${MAIL_REPLY_MAX_CHARS - 12}`),
      ),
    ).toBe(true);
  });

  it("keeps the panel mounted without applying fills while sending across a policy-only reply and a failed send", async () => {
    const mailId = MailId.make("00000000-0000-4000-8000-000000000509");
    const panel = panelDef({ title: "Slot picker" });
    const panelSha = MailFileHash.make("b".repeat(64));
    const policyQ = policyQuestion();
    const agentMsg: AgentMailMessage = {
      id: msgId(1),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Pick a slot.",
      panel,
      files: [panelFileView(panel, panelSha, "here")],
      questions: [policyQ],
    };
    let currentMail = makeMailDetail({
      id: mailId,
      panel: { ...panel, seq: 1 },
      questionCount: 1,
      questions: [policyQ],
      messages: [agentMsg],
    });
    let pendingReply: {
      readonly resolve: (value: MailHeldResult) => void;
      readonly reject: (reason: unknown) => void;
    } | null = null;
    const replyPromise = () =>
      new Promise<MailHeldResult>((resolve, reject) => {
        pendingReply = { resolve, reject };
      });

    const { updateMail } = await installAppRpc({
      mail: currentMail,
      handlers: {
        getMail: () => currentMail,
        reply: () => replyPromise(),
      },
      panelAssets: [{ sha256: panelSha, relativeUrl: "/api/assets/signed/keep-mounted.html" }],
    });

    const dom = await renderMailScreen(mailId);
    await flushMicrotasks();

    const input = dom.querySelector<TextInputElement>('[aria-label="Reply to Underwriting"]')!;
    const webViewBefore = dom.querySelector<WebViewElement>(
      '[data-webview][aria-label="Slot picker"]',
    )!;
    const relay = mountPanelRelay(webViewBefore);

    const policyRegion = dom.querySelector('[aria-label="Policy agent"]')!;
    await act(async () => {
      policyRegion.querySelector<HTMLElement>('[role="radio"][aria-label="Always allow"]')!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();

    expect(dom.querySelector('[aria-label="Sending"]')).not.toBeNull();
    expect(dom.querySelector('[data-webview][aria-label="Slot picker"]')).toBe(webViewBefore);

    await relay.pick("Ignored during policy send");
    await relay.pick("[notes.md](dir/notes.md)");
    expect(inputText(input)).toBe("");
    expect(dom.textContent).not.toContain("That pick couldn't be added to the reply.");

    currentMail = {
      ...currentMail,
      messages: [
        ...currentMail.messages,
        {
          id: msgId(2),
          seq: 2,
          at: AT,
          by: "user",
          lastSeen: 1,
          surface: "mobile",
          reply: {
            text: "",
            answers: { [policyQ.id]: { picked: ["Always allow"] } },
            files: [],
            comments: [],
          },
          delivery: { reached: "not_yet" },
        },
      ],
    };
    await act(async () => {
      pendingReply!.resolve(HELD_RESULT);
    });
    await flushMicrotasks();
    await updateMail(currentMail);
    await flushMicrotasks();

    expect(dom.querySelector('[data-webview][aria-label="Slot picker"]')).toBe(webViewBefore);

    await relay.pick("Slot A");
    expect(inputText(input)).toBe("Slot A");

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Send"]')!.click();
    });
    await flushMicrotasks();

    expect(dom.querySelector('[aria-label="Sending"]')).not.toBeNull();
    expect(dom.querySelector('[data-webview][aria-label="Slot picker"]')).toBe(webViewBefore);

    await relay.pick("Ignored during failed send");
    await relay.pick("[notes.md](dir/notes.md)");
    expect(inputText(input)).toBe("Slot A");
    expect(dom.textContent).not.toContain("That pick couldn't be added to the reply.");

    await act(async () => {
      pendingReply!.reject(new Error("Mailbox rejected send"));
    });
    await flushMicrotasks();

    expect(dom.querySelector('[data-webview][aria-label="Slot picker"]')).toBe(webViewBefore);
    expect(inputText(input)).toBe("Slot A");

    await relay.pick("Slot C");
    expect(inputText(input)).toBe("Slot C");
  });
});
