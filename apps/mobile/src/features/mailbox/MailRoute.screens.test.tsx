import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  EnvironmentId,
  IsoDateTime,
  type MailComment,
  type MailDetail,
  type MailFileView,
  MailId,
  MailMessageId,
  type MailReply,
  type MailSummary,
  type MailboxView,
} from "@t3tools/contracts";
import type { NavigationState } from "@react-navigation/native";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import type { MailboxState } from "./mailboxState";
import type { MailSendResult } from "./mailSend";

const harness = vi.hoisted(() => ({
  rootState: {
    index: 0,
    routes: [] as Array<{ readonly name: string; readonly params?: object }>,
  },
  canReply: true,
  sending: false,
  draft: { text: "", answers: {}, comments: [], files: [] } as MailReply,
  away: null as { readonly environmentId: EnvironmentId; readonly says: string } | null,
  mail: null as MailDetail | null,
  mailbox: { state: "idle" } as MailboxState,
  usesSplitView: true,
  sendMailReply: vi.fn<() => Promise<MailSendResult>>(),
  finishMail: vi.fn<() => Promise<MailSendResult>>(),
  selectDetail: vi.fn(),
  goBack: vi.fn(),
  retryNow: vi.fn(),
  changeDraft: vi.fn(),
  imageAssetCalls: [] as Array<{ readonly environmentId: string; readonly sha256: string | null }>,
}));

vi.mock("@react-navigation/native", () => ({
  useFocusEffect: vi.fn(),
  useNavigation: () => ({
    canGoBack: () => true,
    goBack: harness.goBack,
    getState: () => harness.rootState,
    dispatch: vi.fn(),
  }),
}));

vi.mock("react-native-keyboard-controller", () => ({
  KeyboardStickyView: ({ children }: { readonly children?: ReactNode }) => children,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => harness.canReply,
}));

vi.mock("../../lib/rootNavigation", () => ({
  rootNavigationRef: {
    isReady: () => true,
    getRootState: () => harness.rootState,
  },
}));

vi.mock("../../components/ComposerSurface", () => ({
  COMPOSER_BOTTOM_GUTTER: 8,
  ComposerSurface: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  useComposerChrome: () => ({ borderRadius: 20, paddingVertical: 4, controlSize: 36 }),
  useComposerBottomInset: () => 0,
}));

vi.mock("../threads/ComposerAttachmentButton", () => ({
  ComposerAttachmentButton: () => null,
}));

vi.mock("../../components/ui/AppBar", () => ({
  AppBar: () => null,
}));

vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
}));

vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({
    scale: 1,
    controlSize: 36,
    smallIconSize: 16,
    iconSize: 18,
  }),
}));

vi.mock("../../components/ui/FilePreviewModal", () => ({
  FilePreviewModal: () => null,
}));

vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
}));

vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: () => null,
  useAdaptiveWorkspaceLayout: () => ({
    layout: { usesSplitView: harness.usesSplitView },
    showInspector: vi.fn(),
  }),
}));

vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => undefined,
}));

vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => harness.selectDetail,
}));

vi.mock("../../state/assets", () => ({
  useImageAssetUrlState: (
    environmentId: string,
    resource: { readonly _tag: string; readonly sha256?: string } | null,
  ) => {
    harness.imageAssetCalls.push({
      environmentId,
      sha256: resource?.sha256 ?? null,
    });
    return resource === null
      ? { _tag: "Initial" }
      : { _tag: "Success", url: `https://example.test/${resource.sha256}` };
  },
}));

vi.mock("../../state/presentation", () => ({
  useEnvironmentPresentation: () => ({ presentation: null }),
  useEnvironmentConnection: () => ({ connection: null }),
}));

vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: harness.mail,
    error: null,
    failure: null,
    isPending: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => harness.retryNow,
}));

vi.mock("./mailboxState", () => ({
  mailboxEnvironment: {
    mail: () => ({}),
    opened: {},
    left: {},
    reply: { permissionAtom: () => ({}) },
  },
  useMailboxEnvironmentId: () => ENV,
  useMailboxState: () => harness.mailbox,
}));

vi.mock("./useMailboxAway", () => ({
  useMailboxAway: () => harness.away,
}));

vi.mock("./mailDraft", () => ({
  changeMailDraft: (...args: ReadonlyArray<unknown>) => harness.changeDraft(...args),
  resumeMailDraft: vi.fn(),
  useIsMailDraftRestored: () => false,
  useMailDraft: () => harness.draft,
}));

vi.mock("./mailSend", () => ({
  MAIL_SURFACE: "mobile",
  finishMail: () => harness.finishMail(),
  isMailSending: () => harness.sending,
  sendMailReply: () => harness.sendMailReply(),
  useIsMailSending: () => harness.sending,
}));

vi.mock("./mailUploads", () => ({
  addMailFiles: vi.fn(),
  stopMailUpload: vi.fn(),
  useMailUploads: () => [],
}));

vi.mock("./MailDetailsPane", () => ({ MailDetailsPane: () => null }));
vi.mock("./MailGuidelines", () => ({ MailGuidelines: () => null }));
vi.mock("./MailConversation", () => ({ MailConversation: () => null }));
vi.mock("./MailQuestions", () => ({ MailQuestions: () => null }));
vi.mock("./MailText", () => ({ MailText: () => null }));
vi.mock("./MailHeading", () => ({ MailHeading: () => null }));
vi.mock("./MailIcon", () => ({ MailIcon: () => null }));
vi.mock("./MailClosedNotice", () => ({
  MailClosedNotice: () => null,
  useMailClosedMeanwhile: () => null,
}));
vi.mock("./MailUndoNotice", () => ({ MailUndoNotice: () => null }));
vi.mock("./MailPictureViewer", () => ({ MailPictureViewer: () => null }));

import { MailCommentStrip } from "./MailCommentStrip";
import { MailFiles, MailViewportProvider } from "./MailPictures";
import { MailPinsProvider, useMailPins, type MailPins } from "./MailPins";
import { isSelectedMailKey, isShowingMail } from "./mailRouteParams";
import { MailRouteScreen } from "./MailRouteScreen";

const ENV = EnvironmentId.make("env-1");
const MAIL_A = MailId.make("00000000-0000-4000-8000-000000000001");
const MAIL_B = MailId.make("00000000-0000-4000-8000-000000000002");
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

const makeSummary = (id: MailId, title: string, queuedAt: string): MailSummary =>
  ({
    id,
    revision: 1,
    kind: "question",
    status: { state: "open" },
    title,
    sentAt: AT,
    queuedAt: IsoDateTime.make(queuedAt),
    opened: false,
    questionCount: 0,
    fileCount: 0,
    origin,
  }) as unknown as MailSummary;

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

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReactNode) {
  if (container === null) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(node);
  });
  return container;
}

beforeEach(() => {
  harness.rootState = {
    index: 0,
    routes: [{ name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } }],
  };
  harness.canReply = true;
  harness.sending = false;
  harness.draft = { ...EMPTY_MAIL_REPLY, text: "Looks good" };
  harness.away = null;
  harness.mail = makeDetail(MAIL_A, "First mail");
  harness.mailbox = {
    state: "ready",
    environmentId: ENV,
    away: null,
    view: {
      mails: [
        makeSummary(MAIL_A, "First mail", "2026-12-25T20:00:00.000Z"),
        makeSummary(MAIL_B, "Second mail", "2026-12-25T20:01:00.000Z"),
      ],
    } as unknown as MailboxView,
  };
  harness.usesSplitView = true;
  harness.sendMailReply.mockReset().mockResolvedValue({ state: "sent" });
  harness.finishMail.mockReset().mockResolvedValue({ state: "sent" });
  harness.selectDetail.mockReset();
  harness.goBack.mockReset();
  harness.retryNow.mockReset();
  harness.changeDraft.mockReset();
  harness.imageAssetCalls.length = 0;
});

afterEach(async () => {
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
  it("matches full and two-segment mail routes and selected keys", () => {
    const fullState = {
      index: 1,
      routes: [
        { name: "Home" },
        { name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } },
      ],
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
    expect(isSelectedMailKey(`${ENV}:${MAIL_A}`, ENV, MAIL_A)).toBe(true);
    expect(isSelectedMailKey(`:${MAIL_A}`, ENV, MAIL_A)).toBe(true);
    expect(isSelectedMailKey(`other:${MAIL_A}`, ENV, MAIL_A)).toBe(false);
  });
});

describe("MailRouteScreen send and offline guards", () => {
  it("does not navigate when a slow send resolves after the user opened another mail", async () => {
    let finishSend!: (result: MailSendResult) => void;
    harness.sendMailReply.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSend = resolve;
        }),
    );

    const dom = await renderNode(
      <MailRouteScreen
        route={{ key: "mail-a", name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } }}
      />,
    );
    const sendButton = dom.querySelector('[aria-label="Send"]') as HTMLElement | null;
    expect(sendButton).not.toBeNull();

    await act(async () => {
      sendButton!.click();
    });
    expect(harness.sendMailReply).toHaveBeenCalledTimes(1);

    harness.rootState = {
      index: 0,
      routes: [{ name: "Mail", params: { environmentId: ENV, mailId: MAIL_C } }],
    };

    await act(async () => {
      finishSend({ state: "sent" });
      await Promise.resolve();
    });

    expect(harness.selectDetail).not.toHaveBeenCalled();
    expect(harness.goBack).not.toHaveBeenCalled();
  });

  it("advances to the next waiting mail when send finishes while still on the same mail", async () => {
    const dom = await renderNode(
      <MailRouteScreen
        route={{ key: "mail-a", name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } }}
      />,
    );
    const sendButton = dom.querySelector('[aria-label="Send"]') as HTMLElement | null;
    await act(async () => {
      sendButton!.click();
      await Promise.resolve();
    });

    expect(harness.selectDetail).toHaveBeenCalledWith({
      name: "Mail",
      params: { environmentId: ENV, mailId: MAIL_B },
    });
  });

  it("shows the offline notice with Retry now and locks action chips and Send when the mailbox is away", async () => {
    harness.away = { environmentId: ENV, says: "The mailbox is offline" };

    const dom = await renderNode(
      <MailRouteScreen
        route={{ key: "mail-a", name: "Mail", params: { environmentId: ENV, mailId: MAIL_A } }}
      />,
    );

    expect(dom.textContent).toContain("The mailbox is offline");
    const retryButton = dom.querySelector('[aria-label="Retry now"]') as HTMLElement | null;
    const approveChip = dom.querySelector('[aria-label="Approve"]') as HTMLElement | null;
    const sendButton = dom.querySelector('[aria-label="Send"]') as HTMLElement | null;

    expect(retryButton).not.toBeNull();
    expect(approveChip?.getAttribute("aria-disabled")).toBe("true");
    expect(sendButton?.getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      approveChip!.click();
      sendButton!.click();
      retryButton!.click();
    });

    expect(harness.sendMailReply).not.toHaveBeenCalled();
    expect(harness.retryNow).toHaveBeenCalledWith(ENV);
  });
});

describe("MailPinsProvider and MailCommentStrip guards", () => {
  const comment: MailComment = {
    id: "c1",
    seq: 1,
    on: { what: "picture", file: "shot.png", x: 0.5, y: 0.5 },
    text: "Fix header",
  };
  const agentMessages = makeDetail(MAIL_A, "Pins").messages;

  it("hides Clear, remove, and Undo and blocks pin writes when canComment is false", async () => {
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
    expect(capturedPins!.remove(["c1"])).toBe(false);
    expect(capturedPins!.putBack([comment])).toBe(false);
    expect(
      capturedPins!.save({ seq: 1, file: "shot.png", x: 0.2, y: 0.3, text: "Blocked" }),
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

    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000020"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "Eighty screenshots",
      files,
    } as unknown as AgentMailMessage;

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
      );

    await renderAt(0, 400);
    const loadedTop = new Set(
      harness.imageAssetCalls.flatMap(({ sha256 }) => (sha256 === null ? [] : [sha256])),
    );
    expect(loadedTop.size).toBeGreaterThan(0);
    expect(loadedTop.size).toBeLessThan(24);
    expect(loadedTop.has("sha-1")).toBe(true);
    expect(loadedTop.has("sha-80")).toBe(false);

    harness.imageAssetCalls.length = 0;
    await renderAt(2400, 2800);
    const loadedLower = new Set(
      harness.imageAssetCalls.flatMap(({ sha256 }) => (sha256 === null ? [] : [sha256])),
    );
    expect(loadedLower.size).toBeGreaterThan(0);
    expect(loadedLower.size).toBeLessThan(24);
    expect(loadedLower.has("sha-1")).toBe(false);
    expect(loadedLower.has("sha-75") || loadedLower.has("sha-80")).toBe(true);
  });
});
