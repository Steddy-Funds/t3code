import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { MAILBOX_AWAY_GRACE_MS } from "@t3tools/client-runtime/state/mailbox";
import {
  EnvironmentId,
  IsoDateTime,
  type MailComment,
  type MailDetail,
  type MailFileView,
  MailId,
  MailMessageId,
  type MailSummary,
  ThreadId,
} from "@t3tools/contracts";
import {
  NavigationContext,
  NavigationRouteContext,
  type NavigationProp,
  type NavigationState,
  type ParamListBase,
} from "@react-navigation/native";
import * as Notifications from "expo-notifications";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import * as imperativePersistence from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import {
  isBudgetAlertRingingByMail,
  isForegroundBudgetAlertPushHandledByMailbox,
} from "../agent-awareness/budgetAlertMailbox";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { InspectorCloseContext } from "../layout/inspector-bar-store";
import { MailBundleDetailsPane } from "./bundle/MailBundleDetailsPane";
import { MailBundleRow } from "./bundle/MailBundleRow";
import { MailboxAwayNotice } from "./MailboxAwayNotice";
import { MailboxScreen } from "./MailboxScreen";
import { resetMailboxDeviceIdForTest } from "./mailDeviceRegistration";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";
import { MailCommentStrip } from "./MailCommentStrip";
import { MailComposer } from "./MailComposer";
import { MailDetailsPane } from "./MailDetailsPane";
import {
  installMailNotifications,
  rememberPresentedRemoteMail,
  suppressesRemoteMailPush,
} from "./mailNotifications";
import { createMailArrivalTracker, deliverMailArrival } from "./mailNotificationsCore";
import { MailIcon } from "./MailIcon";
import { MailFiles, MailViewportProvider, planPictureGroups } from "./MailPictures";
import { useMailPins, type MailPins } from "./MailPins";
import { MailPinsProvider } from "./MailPinsProvider";
import { isSelectedMailKey, isShowingMail } from "./mailRouteParams";
import type { MailReplyControl } from "./useMailReply";

type MailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-1");
const MAIL_A = MailId.make("00000000-0000-4000-8000-000000000001");
const MAIL_C = MailId.make("00000000-0000-4000-8000-000000000003");
const AT = IsoDateTime.make("2026-12-25T20:00:00.000Z");

const origin = {
  arrivedOver: { via: "this_machine", machine: "desk" },
  claimed: {
    environmentId: ENV,
    machine: "desk",
    origin: "internal",
    client: "Underwriting",
  },
} as const;

const makeDetail = (id: MailId, title: string): MailDetail =>
  ({
    id,
    revision: 1,
    kind: "question",
    status: { state: "open" },
    title,
    originalTitle: title,
    sentAt: AT,
    opened: true,
    origin,
    messages: [
      {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000010"),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Approve?",
        files: [],
        actions: [{ id: "approve", label: "Approve" }],
      },
    ],
    questionCount: 0,
    fileCount: 0,
    questions: [],
    actions: [{ id: "approve", label: "Approve" }],
    combined: [],
    predictions: {},
    about: [],
    panel: null,
    written: null,
    closing: null,
    draft: null,
  }) as unknown as MailDetail;

function makeRegistry(mailbox?: MailboxState) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  hold(mobilePreferencesAtom, AsyncResult.success({}));
  hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
  hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  hold(serverEnvironment.configValueAtom(ENV), null);
  hold(serverEnvironment.connectedProvidersAtom(ENV), []);
  if (mailbox !== undefined) hold(mailboxStateAtom, mailbox);
  return registry;
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReactNode, registry = makeRegistry()) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(
      <RegistryContext value={registry}>
        <AppearancePreferencesProvider>{node}</AppearancePreferencesProvider>
      </RegistryContext>,
    );
  });
  return container;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetMailboxDeviceIdForTest();
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("mailRouteParams", () => {
  it("matches full and two-segment mail routes and rejects navigated-away states", () => {
    const fullState = {
      index: 1,
      routes: [{ name: "Home" }, { name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } }],
    } as unknown as NavigationState;
    const bareState = {
      index: 0,
      routes: [{ name: "Mail", params: { mailId: MAIL_A } }],
    } as unknown as NavigationState;
    const otherMailState = {
      index: 1,
      routes: [
        { name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } },
        { name: "Mail", params: { environmentId: ENV, mailId: MAIL_C } },
      ],
    } as unknown as NavigationState;
    const settingsState = {
      index: 1,
      routes: [
        { name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } },
        { name: "Settings" },
      ],
    } as unknown as NavigationState;

    expect(isShowingMail(fullState, { environmentId: ENV, mailId: MAIL_A })).toBe(true);
    expect(isShowingMail(bareState, { environmentId: ENV, mailId: MAIL_A })).toBe(true);
    expect(isShowingMail(otherMailState, { environmentId: ENV, mailId: MAIL_A })).toBe(false);
    expect(isShowingMail(settingsState, { environmentId: ENV, mailId: MAIL_A })).toBe(false);
    expect(isShowingMail(undefined, { environmentId: ENV, mailId: MAIL_A })).toBe(false);
    expect(isSelectedMailKey(`${ENV}:${MAIL_A}`, ENV, MAIL_A)).toBe(true);
    expect(isSelectedMailKey(`:${MAIL_A}`, ENV, MAIL_A)).toBe(true);
    expect(isSelectedMailKey(`other:${MAIL_A}`, ENV, MAIL_A)).toBe(false);
  });
});

describe("MailboxAwayNotice and MailComposer offline guards", () => {
  it("shows the offline notice after the grace window", async () => {
    vi.useFakeTimers();
    const registry = makeRegistry({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: "offline",
      view: { mails: [] } as unknown as MailboxView,
    });
    const dom = await renderNode(<MailboxAwayNotice />, registry);
    expect(dom.textContent).toBe("");

    await act(async () => {
      vi.advanceTimersByTime(MAILBOX_AWAY_GRACE_MS + 50);
    });
    expect(dom.textContent).toContain("The mailbox is offline");
    expect(dom.querySelector('[aria-label="Retry now"]')).not.toBeNull();
  });

  it("reads the route environment connection when opened from another machine", async () => {
    vi.useFakeTimers();
    const otherEnv = EnvironmentId.make("env-other");
    const otherTarget = new PrimaryConnectionTarget({
      environmentId: otherEnv,
      label: "office",
      httpBaseUrl: "https://office.local",
      wsBaseUrl: "wss://office.local",
    });

    const registry = makeRegistry({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: { mails: [] } as unknown as MailboxView,
    });
    registry.ensureNode(environmentCatalog.catalogValueAtom).setInitialValue({
      isReady: true,
      entries: new Map([
        [otherEnv, { target: otherTarget, profile: Option.none(), enabled: true }],
      ]),
    });
    registry.ensureNode(environmentCatalog.stateAtom(otherEnv)).setInitialValue(
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "offline",
        network: "offline",
      }),
    );
    registry.mount(environmentCatalog.stateAtom(otherEnv));

    const dom = await renderNode(<MailboxAwayNotice environmentId={otherEnv} />, registry);
    expect(dom.textContent).toBe("");
    await act(async () => {
      vi.advanceTimersByTime(MAILBOX_AWAY_GRACE_MS + 50);
    });
    expect(dom.textContent).toContain("The mailbox is offline");
    expect(dom.querySelector('[aria-label="Retry now"]')).not.toBeNull();

    const connectedRegistry = makeRegistry({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: "offline",
      view: { mails: [] } as unknown as MailboxView,
    });
    connectedRegistry.ensureNode(environmentCatalog.catalogValueAtom).setInitialValue({
      isReady: true,
      entries: new Map([
        [otherEnv, { target: otherTarget, profile: Option.none(), enabled: true }],
      ]),
    });
    connectedRegistry.ensureNode(environmentCatalog.stateAtom(otherEnv)).setInitialValue(
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
        network: "online",
      }),
    );
    connectedRegistry.mount(environmentCatalog.stateAtom(otherEnv));

    await renderNode(<MailboxAwayNotice environmentId={otherEnv} />, connectedRegistry);
    await act(async () => {
      vi.advanceTimersByTime(MAILBOX_AWAY_GRACE_MS + 50);
    });
    expect(dom.textContent).toBe("");
  });

  it("locks action chips and Send when the mailbox is offline while matching Done by object identity", async () => {
    const mail = makeDetail(MAIL_A, "Spend request");
    const send = vi.fn(async () => undefined);
    const finish = vi.fn(async () => undefined);
    const agentDoneChip = {
      action: { id: "t3-done", label: "Agent Done" },
      picked: { id: "t3-done", label: "Agent Done" },
    };

    const makeControl = (awayReason: string | null): MailReplyControl =>
      ({
        mailRef: { environmentId: ENV, mailId: MAIL_A },
        mail,
        agent: "Underwriting",
        messages: mail.messages,
        seen: 1,
        waiting: [],
        showWaiting: vi.fn(),
        questions: [],
        usersTurn: true,
        canReply: true,
        awayReason,
        sending: false,
        reply: { ...EMPTY_MAIL_REPLY, text: "Looks good" },
        isEmpty: false,
        uploads: [],
        notice: null,
        dismissNotice: vi.fn(),
        setNoticeError: vi.fn(),
        chips: [agentDoneChip],
        takesDone: true,
        setText: vi.fn(),
        setAnswer: vi.fn(),
        removeFile: vi.fn(),
        addFiles: vi.fn(),
        stopUpload: vi.fn(),
        send,
        finish,
      }) as unknown as MailReplyControl;

    const wrap = (awayReason: string | null) => (
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_A }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment
        onChange={() => true}
      >
        <MailComposer control={makeControl(awayReason)} bottomInset={0} />
      </MailPinsProvider>
    );

    const dom = await renderNode(wrap("The mailbox is offline"));
    const agentButton = dom.querySelector('[aria-label="Agent Done"]') as HTMLElement | null;
    const doneButton = dom.querySelector('[aria-label="Done"]') as HTMLElement | null;
    const sendButton = dom.querySelector('[aria-label="Send"]') as HTMLElement | null;
    expect(agentButton?.getAttribute("aria-disabled")).toBe("true");
    expect(doneButton?.getAttribute("aria-disabled")).toBe("true");
    expect(sendButton?.getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      agentButton!.click();
      doneButton!.click();
      sendButton!.click();
    });
    expect(send).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();

    await renderNode(wrap(null));
    await act(async () => {
      (dom.querySelector('[aria-label="Agent Done"]') as HTMLElement).click();
      (dom.querySelector('[aria-label="Done"]') as HTMLElement).click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(1);
  });
});

describe("MailPinsProvider and MailCommentStrip guards", () => {
  const comment: MailComment = {
    id: "c1",
    seq: 1,
    on: { what: "picture", file: "shot.png", pin: 1, x: 0.5, y: 0.5 },
    text: "Fix header",
  };
  const agentMessages = makeDetail(MAIL_A, "Pins").messages;

  it("hides Clear and remove when canComment is false and blocks pin draft writes only while sending", async () => {
    const onChange = vi.fn(() => true);
    let capturedPins: MailPins | null = null;
    function Probe() {
      capturedPins = useMailPins();
      return <MailCommentStrip />;
    }

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_A }}
        machine="desk"
        messages={agentMessages}
        comments={[comment]}
        canComment={false}
        onChange={onChange}
      >
        <Probe />
      </MailPinsProvider>,
    );

    expect(dom.querySelector('[aria-label="Clear"]')).toBeNull();
    expect(dom.querySelector('[aria-label^="Remove comment"]')).toBeNull();
    expect(capturedPins!.putBack([comment])).toBe(false);
    expect(
      capturedPins!.save({ id: "c2", seq: 1, file: "shot.png", x: 0.2, y: 0.3, text: "Offline" }),
    ).toBe(true);
    expect(capturedPins!.remove(["c1"])).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);

    onChange.mockClear();
    await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_A }}
        machine="desk"
        messages={agentMessages}
        comments={[comment]}
        canComment={false}
        sending
        onChange={onChange}
      >
        <Probe />
      </MailPinsProvider>,
    );
    expect(capturedPins!.remove(["c1"])).toBe(false);
    expect(capturedPins!.putBack([comment])).toBe(false);
    expect(
      capturedPins!.save({ id: "c2", seq: 1, file: "shot.png", x: 0.2, y: 0.3, text: "Blocked" }),
    ).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("hides Undo on a cleared-comments banner once commenting locks during a send", async () => {
    let comments: ReadonlyArray<MailComment> = [comment];
    const renderStrip = (canComment: boolean) =>
      renderNode(
        <MailPinsProvider
          mailRef={{ environmentId: ENV, mailId: MAIL_A }}
          machine="desk"
          messages={agentMessages}
          comments={comments}
          canComment={canComment}
          onChange={() => {
            comments = [];
            return true;
          }}
        >
          <MailCommentStrip />
        </MailPinsProvider>,
      );

    let dom = await renderStrip(true);
    const clearButton = dom.querySelector('[aria-label="Clear"]') as HTMLElement | null;
    expect(clearButton).not.toBeNull();
    await act(async () => {
      clearButton!.click();
    });
    dom = await renderStrip(true);
    expect(dom.querySelector('[aria-label="Undo"]')).not.toBeNull();

    dom = await renderStrip(false);
    expect(dom.querySelector('[aria-label="Undo"]')).toBeNull();
  });
});

describe("MailFiles viewport culling", () => {
  it("loads only picture tiles near the viewport out of 80 pictures and shifts as the viewport moves", async () => {
    const files: ReadonlyArray<MailFileView> = Array.from({ length: 80 }, (_, index) => ({
      sha256: `sha-${index + 1}`,
      name: `pic-${String(index + 1).padStart(2, "0")}.png`,
      mimeType: "image/png",
      bytes: 1024,
      state: "here",
    })) as unknown as ReadonlyArray<MailFileView>;

    const planned = planPictureGroups(
      [{ title: null, files: files.map((file, index) => ({ file, place: index + 1 })) }],
      3,
      100,
      {},
    );
    expect(planned[0]?.rows).toHaveLength(27);

    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000020"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Eighty screenshots",
      files,
    } as unknown as AgentMailMessage;

    const registry = makeRegistry();
    const renderAt = (top: number, bottom: number) =>
      renderNode(
        <MailViewportProvider viewport={{ top, bottom }}>
          <MailPinsProvider
            mailRef={{ environmentId: ENV, mailId: MAIL_A }}
            machine="desk"
            messages={[message]}
            comments={[]}
            canComment={false}
            onChange={() => false}
          >
            <MailFiles message={message} named={new Set()} />
          </MailPinsProvider>
        </MailViewportProvider>,
        registry,
      );

    const domTop = await renderAt(0, 400);
    const topButtons = Array.from(domTop.querySelectorAll('[role="imagebutton"]'));
    expect(topButtons).toHaveLength(80);
    const activeAtTop = topButtons.filter((button) => button.children.length > 0);
    expect(activeAtTop.length).toBeGreaterThan(0);
    expect(activeAtTop.length).toBeLessThan(24);
    expect(domTop.querySelector('[aria-label="Open pic-01.png"]')?.children.length).toBe(1);
    expect(domTop.querySelector('[aria-label="Open pic-80.png"]')?.children.length).toBe(0);

    const domLower = await renderAt(2400, 2800);
    const lowerButtons = Array.from(domLower.querySelectorAll('[role="imagebutton"]'));
    const activeAtLower = lowerButtons.filter((button) => button.children.length > 0);
    expect(activeAtLower.length).toBeGreaterThan(0);
    expect(activeAtLower.length).toBeLessThan(24);
    expect(domLower.querySelector('[aria-label="Open pic-01.png"]')?.children.length).toBe(0);
    expect(
      (domLower.querySelector('[aria-label="Open pic-75.png"]')?.children.length ?? 0) +
        (domLower.querySelector('[aria-label="Open pic-80.png"]')?.children.length ?? 0),
    ).toBeGreaterThan(0);
  });
});

describe("MailDetailsPane and MailBundleDetailsPane", () => {
  it("renders only the inspector close button without adding a second close button", async () => {
    const closeInspector = vi.fn();
    let captured: Record<string, unknown> = {};
    const navigation = {
      addListener: () => () => {},
      canGoBack: () => false,
      getState: () => ({ routes: [{ key: "details", name: "Mail" }], index: 0 }),
      setOptions: (options: Record<string, unknown>) => {
        captured = { ...captured, ...options };
      },
    } as unknown as NavigationProp<ParamListBase>;
    const detail = makeDetail(MAIL_A, "Approve spend");

    const wrap = (node: ReactNode) => (
      <NavigationContext value={navigation}>
        <NavigationRouteContext value={{ key: "details", name: "Mail" }}>
          <InspectorCloseContext value={closeInspector}>{node}</InspectorCloseContext>
        </NavigationRouteContext>
      </NavigationContext>
    );

    const headerButtons = () => {
      const left =
        typeof captured.unstable_headerLeftItems === "function"
          ? (captured.unstable_headerLeftItems as () => ReadonlyArray<{ label?: string }>)()
          : [];
      const right =
        typeof captured.unstable_headerRightItems === "function"
          ? (captured.unstable_headerRightItems as () => ReadonlyArray<{ label?: string }>)()
          : [];
      return { left, right };
    };

    await renderNode(
      wrap(
        <MailDetailsPane
          environmentId={ENV}
          mail={detail}
          showOriginal={false}
          onToggleOriginal={vi.fn()}
        />,
      ),
    );
    expect(headerButtons().left).toEqual([]);
    expect(headerButtons().right.map((item) => item.label)).toEqual(["Close inspector"]);

    captured = {};
    await renderNode(
      wrap(
        <MailBundleDetailsPane
          environmentId={ENV}
          rows={[
            {
              index: 0,
              summary: {
                id: MAIL_A,
                revision: 1,
                kind: "question",
                status: { state: "open" },
                title: "Approve spend",
                sentAt: AT,
                queuedAt: AT,
                opened: true,
                questionCount: 0,
                fileCount: 0,
                origin,
              } as never,
              agent: "Desk",
              detail,
              isLoading: false,
              hasError: false,
              shownMessages: detail.messages,
              waitingCount: 0,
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
        />,
      ),
    );
    expect(headerButtons().left).toEqual([]);
    expect(headerButtons().right.map((item) => item.label)).toEqual(["Close inspector"]);
  });
});

describe("mailbox VoiceOver labels and hidden decorative views", () => {
  it("reads bundle title and count without listing 100 senders, hides avatar letters, and omits Error from the waiting banner", async () => {
    const senders = Array.from({ length: 100 }, (_, i) => `Agent ${i + 1}`);
    const mails = senders.map((client, i) => ({
      id: MailId.make(`00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`),
      revision: 1,
      kind: "question" as const,
      status: { state: "open" as const },
      title: `Ask ${i + 1}`,
      sentAt: AT,
      queuedAt: AT,
      opened: false,
      questionCount: 1,
      fileCount: 0,
      origin: {
        arrivedOver: { via: "this_machine" as const, machine: "desk" },
        claimed: {
          environmentId: ENV,
          machine: "desk",
          origin: "internal" as const,
          client,
        },
      },
    }));

    const bundleDom = await renderNode(
      <MailBundleRow
        bundle={{
          id: "bundle-100",
          title: "Quarterly review",
          leadMailId: mails[0]!.id,
          mails: mails as never,
          senders,
          queuedAt: AT,
          opened: false,
          isExternal: false,
        }}
        isOpen={false}
        sidebar={false}
        onPress={vi.fn()}
      />,
    );
    const bundleRow = bundleDom.querySelector<HTMLElement>('[role="button"]');
    expect(bundleRow?.getAttribute("aria-label")).toContain("Quarterly review");
    expect(bundleRow?.getAttribute("aria-label")).toContain("100 asks");
    expect(bundleRow?.getAttribute("aria-label")).not.toContain("Agent 1");
    expect(bundleRow?.getAttribute("aria-label")).not.toContain("Agent 100");
    expect(bundleDom.querySelector('[aria-hidden="true"]')).not.toBeNull();

    const iconDom = await renderNode(<MailIcon icon={null} origin={origin} size={24} />);
    const hiddenAvatar = iconDom.querySelector('[aria-hidden="true"]');
    expect(hiddenAvatar).not.toBeNull();
    expect(hiddenAvatar?.textContent).toBeTruthy();

    const crowdMails = Array.from({ length: 21 }, (_, i) => ({
      id: MailId.make(`00000000-0000-4000-9000-${String(i + 1).padStart(12, "0")}`),
      revision: 1,
      kind: "question" as const,
      status: { state: "open" as const },
      title: `Waiting ${i + 1}`,
      sentAt: AT,
      queuedAt: AT,
      opened: false,
      questionCount: 0,
      fileCount: 0,
      origin,
    }));
    const mailboxRegistry = makeRegistry({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails: crowdMails as never,
        counts: { open: 21, delayed: 0, closed: 0 },
        hasMoreClosed: false,
        icons: {},
      } as unknown as MailboxView,
    });
    const listDom = await renderNode(<MailboxScreen />, mailboxRegistry);
    const banner = listDom.querySelector<HTMLElement>('[role="text"][aria-label*="21 waiting"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("aria-label")).toContain("21 waiting");
    expect(banner?.getAttribute("aria-label")).not.toContain("Error");
    expect(banner?.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });
});

describe("isBudgetAlertRingingByMail", () => {
  it("stays quiet only when the connected mailbox received the alert's open mail and rang audibly", async () => {
    const threadEnv = EnvironmentId.make("env-thread");
    const threadId = ThreadId.make("budget-thread-1");
    const alertAt = "2026-12-27T10:00:00.000Z";
    const newerAlertAt = "2026-12-27T10:05:00.000Z";
    const mailId = MailId.make("00000000-0000-4000-8000-000000000777");
    const budgetMail = (overrides?: Partial<MailSummary>): MailSummary =>
      ({
        id: mailId,
        revision: 1,
        kind: "money",
        status: { state: "open" },
        title: "“Budget task” is over budget",
        sentAt: IsoDateTime.make("2026-12-27T10:00:01.000Z"),
        queuedAt: IsoDateTime.make("2026-12-27T10:00:01.000Z"),
        opened: false,
        questionCount: 0,
        fileCount: 0,
        origin: {
          arrivedOver: { via: "this_machine", machine: "desk" },
          claimed: {
            environmentId: threadEnv,
            machine: "desk",
            origin: "t3",
            thread: { threadId, title: "Budget task" },
          },
        },
        ...overrides,
      }) as unknown as MailSummary;

    const makeMailboxRegistry = (
      mails: ReadonlyArray<MailSummary>,
      away: Extract<MailboxState, { readonly state: "ready" }>["away"] = null,
    ) =>
      makeRegistry({
        state: "ready",
        environmentId: ENV,
        name: "desk",
        away,
        view: {
          mails,
          counts: { open: mails.length, delayed: 0, closed: 0 },
          hasMoreClosed: false,
          icons: {},
        } as unknown as MailboxView,
      });

    const pushAlert = {
      environmentId: String(threadEnv),
      threadId: String(threadId),
      kind: "over" as const,
      key: "over-1",
      at: alertAt,
      mailbox: String(ENV),
    };
    const mail = budgetMail();
    const emptyReady = makeMailboxRegistry([]);
    const openReady = makeMailboxRegistry([mail]);
    const screenedReady = makeMailboxRegistry([
      budgetMail({ status: { state: "incoming", waitsFor: "screener" } }),
    ]);
    const openAway = makeMailboxRegistry([mail], "reconnecting");

    const grantedTracker = createMailArrivalTracker();
    const grantedDelivery = deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: true, ios: { allowsSound: true } }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    grantedTracker.record(ENV, mail, grantedDelivery);
    await grantedDelivery;

    const deniedTracker = createMailArrivalTracker();
    const deniedDelivery = deliverMailArrival(
      {
        os: "ios",
        getDeepLinkOnScreen: () => null,
        getPermissions: async () => ({ granted: false }),
        ensureAndroidChannel: async () => undefined,
        scheduleNotification: async () => undefined,
        showNotice: () => undefined,
      },
      ENV,
      mail,
    );
    deniedTracker.record(ENV, mail, deniedDelivery);
    await deniedDelivery;

    const freshTracker = createMailArrivalTracker();

    try {
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(pushAlert, emptyReady, grantedTracker),
      ).toBe(false);
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(pushAlert, openReady, deniedTracker),
      ).toBe(false);
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(pushAlert, openReady, freshTracker),
      ).toBe(false);
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(pushAlert, screenedReady, grantedTracker),
      ).toBe(false);
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(pushAlert, openAway, grantedTracker),
      ).toBe(false);
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(
          { ...pushAlert, at: newerAlertAt },
          openReady,
          grantedTracker,
        ),
      ).toBe(false);
      expect(
        await isForegroundBudgetAlertPushHandledByMailbox(pushAlert, openReady, grantedTracker),
      ).toBe(true);
      expect(
        await isBudgetAlertRingingByMail(
          {
            mailboxEnvironmentId: String(ENV),
            threadEnvironmentId: String(threadEnv),
            threadId: String(threadId),
            alertAt,
          },
          openReady,
          grantedTracker,
        ),
      ).toBe(true);
    } finally {
      emptyReady.dispose();
      openReady.dispose();
      screenedReady.dispose();
      openAway.dispose();
    }
  });

  it("only suppresses remote mail pushes that were locally delivered and announces a second reply within two minutes", async () => {
    let markScheduled!: () => void;
    const scheduled = new Promise<void>((resolve) => {
      markScheduled = resolve;
    });
    vi.spyOn(Notifications, "getPermissionsAsync").mockResolvedValue({
      granted: true,
      ios: { allowsSound: true },
    } as never);
    const scheduleNotification = vi
      .spyOn(Notifications, "scheduleNotificationAsync")
      .mockImplementation(async () => {
        markScheduled();
        return "local-1";
      });
    const firstAt = IsoDateTime.make("2026-12-25T20:00:00.000Z");
    const secondAt = IsoDateTime.make("2026-12-25T20:00:30.000Z");
    const makeReady = (queuedAt: IsoDateTime): MailboxState => ({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails: [
          {
            id: MAIL_A,
            revision: 1,
            kind: "question",
            status: { state: "open" },
            title: "Approve spend",
            sentAt: firstAt,
            queuedAt,
            opened: false,
            questionCount: 1,
            fileCount: 0,
            origin,
          } as unknown as MailSummary,
        ],
        icons: {},
        now: firstAt,
        counts: { open: 1, incoming: 0 },
        stuck: [],
        closedRevision: 0,
      },
    });
    const mailNode = appAtomRegistry.ensureNode(mailboxStateAtom);
    mailNode.setInitialValue(makeReady(firstAt));
    const unmountMail = appAtomRegistry.mount(mailboxStateAtom);
    const dispose = installMailNotifications();

    try {
      expect(scheduleNotification).not.toHaveBeenCalled();
      expect(
        await suppressesRemoteMailPush({ environmentId: String(ENV), mailId: String(MAIL_A) }),
      ).toBe(false);

      rememberPresentedRemoteMail({
        environmentId: String(ENV),
        mailId: String(MAIL_A),
        queuedAt: firstAt,
      });
      mailNode.setInitialValue(makeReady(secondAt));
      await scheduled;
      await Promise.resolve();
      expect(scheduleNotification).toHaveBeenCalledTimes(1);
      expect(
        await suppressesRemoteMailPush({
          environmentId: String(ENV),
          mailId: String(MAIL_A),
          queuedAt: secondAt,
        }),
      ).toBe(true);
      expect(
        await suppressesRemoteMailPush({
          environmentId: String(ENV),
          mailId: String(MAIL_A),
          queuedAt: "2026-12-25T20:01:00.000Z",
        }),
      ).toBe(false);
      expect(
        await suppressesRemoteMailPush({
          environmentId: String(ENV),
          mailId: String(MAIL_A),
        }),
      ).toBe(false);
    } finally {
      dispose();
      unmountMail();
    }
  });

  it("stays quiet in the foreground when this phone is switched off on the mailbox", async () => {
    const deviceId = "00000000-0000-4000-8000-000000000777";
    vi.spyOn(imperativePersistence, "loadOrCreateMailboxDeviceId").mockResolvedValue(deviceId);
    vi.spyOn(Notifications, "getPermissionsAsync").mockResolvedValue({
      granted: true,
      ios: { allowsSound: true },
    } as never);
    const scheduleNotification = vi
      .spyOn(Notifications, "scheduleNotificationAsync")
      .mockResolvedValue("local-1");
    const firstAt = IsoDateTime.make("2026-12-25T20:00:00.000Z");
    const makeReady = (mails: ReadonlyArray<MailSummary>, enabled: boolean): MailboxState => ({
      state: "ready",
      environmentId: ENV,
      name: "desk",
      away: null,
      view: {
        mails,
        icons: {},
        now: firstAt,
        counts: { open: mails.length, incoming: 0 },
        stuck: [],
        closedRevision: 0,
        notifications: {
          hasApnsKey: true,
          devices: [
            {
              id: deviceId,
              name: "iPhone",
              kind: "iphone",
              enabled,
              hasToken: true,
            },
          ],
        },
      },
    });
    const newMail = {
      id: MAIL_A,
      revision: 1,
      kind: "question",
      status: { state: "open" },
      title: "Quiet when off",
      sentAt: firstAt,
      queuedAt: firstAt,
      opened: false,
      questionCount: 1,
      fileCount: 0,
      origin,
    } as unknown as MailSummary;
    const mailNode = appAtomRegistry.ensureNode(mailboxStateAtom);
    mailNode.setInitialValue(makeReady([], false));
    const unmountMail = appAtomRegistry.mount(mailboxStateAtom);
    const dispose = installMailNotifications();

    try {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      mailNode.setInitialValue(makeReady([newMail], false));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(scheduleNotification).not.toHaveBeenCalled();

      const secondMail = {
        ...newMail,
        id: MAIL_C,
        title: "Rings when on",
      } as unknown as MailSummary;
      let markScheduled!: () => void;
      const scheduled = new Promise<void>((resolve) => {
        markScheduled = resolve;
      });
      scheduleNotification.mockImplementationOnce(async () => {
        markScheduled();
        return "local-2";
      });
      mailNode.setInitialValue(makeReady([newMail, secondMail], true));
      await scheduled;
      expect(scheduleNotification).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      unmountMail();
      resetMailboxDeviceIdForTest();
    }
  });
});
