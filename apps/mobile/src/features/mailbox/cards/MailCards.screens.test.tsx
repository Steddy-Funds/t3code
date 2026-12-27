import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  MAIL_REPLY_MAX_COMMENTS,
  type MailCards,
  type MailComment,
  type MailDetail,
  type MailFileHash,
  type MailFileView,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  type MailResultRow,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AppState } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { assetImageCacheKey } from "../../../lib/assetImageSource";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { assetEnvironment } from "../../../state/assets";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { serverEnvironment } from "../../../state/server";
import { environmentSession } from "../../../state/session";
import { AppearancePreferencesProvider } from "../../settings/appearance/AppearancePreferencesProvider";
import { mailboxEnvironment } from "../mailboxState";
import { MailCommentEditorsProvider } from "../mailCommentEditor";
import { MailCommentStrip } from "../MailCommentStrip";
import { useMailDelayMenu } from "../MailDelay";
import {
  changeMailDraft,
  clearSentMailDraft,
  registerMailDraftEditor,
  saveMailDraft,
  useMailDraft,
} from "../mailDraft";
import { createMailDraftStore, StoredMailDraftSchema } from "../mailDraftCore";
import { MailFiles } from "../MailPictures";
import { useMailPins } from "../MailPins";
import { MailPinsProvider } from "../MailPinsProvider";
import { MailQuestions } from "../MailQuestions";
import { createKeptPerMail, type MailStorageBacking } from "../mailStorage";
import { MailText } from "../MailText";
import { MailTextCommentsProvider } from "../MailTextComments";
import { SentMailComments } from "../SentMailComments";
import type { MailReplyControl } from "../useMailReply";
import { clearMailDocumentTextCache, MailDocumentBody } from "../documents/MailDocumentBody";
import { useMailCards, type MailCardsContextValue } from "./MailCardsContext";
import { MailCardsProvider } from "./MailCardsProvider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-cards");
const MAIL_ID = MailId.make("00000000-0000-4000-8000-000000000041");
const MAIL_DELAY_ID = MailId.make("00000000-0000-4000-8000-000000000042");
const AT = IsoDateTime.make("2026-12-26T00:00:00.000Z");

const origin = {
  arrivedOver: { via: "this_machine", machine: "desk" },
  claimed: {
    environmentId: ENV,
    machine: "desk",
    origin: "internal",
    client: "Release",
  },
} as const;

const makeFile = (name: string, overrides: Partial<MailFileView> = {}): MailFileView =>
  ({
    sha256: `sha-${name}`,
    name,
    mimeType: name.endsWith(".png")
      ? "image/png"
      : name.endsWith(".md")
        ? "text/markdown"
        : name.endsWith(".txt")
          ? "text/plain"
          : "application/pdf",
    bytes: 512,
    state: "here",
    ...overrides,
  }) as MailFileView;

const resultRows: [MailResultRow, ...MailResultRow[]] = [
  {
    id: "r1",
    title: "Migration dry-run",
    state: "failed",
    group: "DB",
    detail: "Timeout on step 2",
  },
  { id: "r2", title: "Lint check", state: "passed", group: "Web" },
];

const cardsMsg1: MailCards = {
  checks: {
    title: "Release checks",
    preview: { show: "bullets", bullets: ["1 failed", "1 passed"], badge: "1 failed" },
    full: { preset: "results", rows: resultRows },
  },
  diff: {
    title: "Layout compare",
    preview: { show: "pictures", pictures: ["before.png", "after.png"] },
    full: {
      preset: "before_after",
      pairs: [
        { title: "Header", before: "before.png", after: "after.png" },
        { title: "Config", before: "old.pdf", after: "new.pdf" },
      ],
    },
  },
  chart: {
    title: "Latency chart",
    preview: { show: "drawing", html: "chart.html" },
    full: { preset: "html", file: "chart.html" },
  },
  doc: {
    title: "Release notes",
    preview: { show: "bullets", bullets: ["Summary bullet"] },
    full: { preset: "document", file: "notes.md" },
  },
};

const cardsMsg3: MailCards = {
  checks: {
    title: "Retried checks",
    preview: { show: "bullets", bullets: ["Second run"] },
    full: {
      preset: "results",
      rows: [{ id: "r1", title: "Retry migration", state: "failed", detail: "Still timing out" }],
    },
  },
};

const msg1: AgentMailMessage = {
  id: MailMessageId.make("00000000-0000-4000-8000-000000000101"),
  seq: 1,
  at: AT,
  by: "agent",
  body: "Inspect [Release checks](card:checks), [Latency chart](card:chart), [Layout compare](card:diff), and [Broken link](card:missing).",
  files: [
    makeFile("before.png"),
    makeFile("after.png"),
    makeFile("old.pdf"),
    makeFile("new.pdf"),
    makeFile("chart.html"),
    makeFile("notes.md"),
    makeFile("extra.png", { group: "Walkthrough" }),
    makeFile("q-icon.png"),
  ],
  cards: cardsMsg1,
  questions: [
    {
      id: "q-ship",
      header: "Release",
      question: "Ship with retry fix?",
      card: "checks",
      icon: { logo: "stripe.com" },
      options: [
        { label: "Ship", value: "ship" },
        { label: "Hold", value: "hold" },
      ],
    },
  ],
} as unknown as AgentMailMessage;

const msg2: MailMessageView = {
  id: MailMessageId.make("00000000-0000-4000-8000-000000000102"),
  seq: 2,
  at: AT,
  by: "user",
  lastSeen: 1,
  surface: "mobile",
  reply: {
    ...EMPTY_MAIL_REPLY,
    comments: [
      {
        id: "sent-ok",
        seq: 1,
        text: "Sent note",
        on: { what: "result", card: "checks", row: "r2" },
      },
      {
        id: "sent-bad",
        seq: 1,
        text: "Stale row",
        on: { what: "result", card: "checks", row: "gone" },
      },
    ],
  },
} as unknown as MailMessageView;

const msg3: AgentMailMessage = {
  id: MailMessageId.make("00000000-0000-4000-8000-000000000103"),
  seq: 3,
  at: AT,
  by: "agent",
  body: "Second pass [Retried checks](card:checks).",
  files: [],
  cards: cardsMsg3,
} as unknown as AgentMailMessage;

const makeMail = (messages: ReadonlyArray<MailMessageView> = [msg1, msg2, msg3]): MailDetail =>
  ({
    id: MAIL_ID,
    revision: 1,
    kind: "decision",
    status: { state: "open" },
    title: "Release sign-off",
    originalTitle: "Release sign-off",
    sentAt: AT,
    opened: true,
    origin,
    messages,
    questionCount: 1,
    fileCount: msg1.files.length,
    questions: msg1.questions,
    actions: [],
    combined: [],
    predictions: {},
    about: [],
    panel: null,
    written: {
      title: "Release sign-off",
      message: msg1.body,
      previews: { checks: ["Rewritten preview bullet"] },
    },
    closing: null,
    draft: null,
  }) as unknown as MailDetail;

function makeRegistry(options?: { readonly supportsDelay?: boolean }) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  hold(mobilePreferencesAtom, AsyncResult.success({}));
  hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
  hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  hold(
    serverEnvironment.configValueAtom(ENV),
    options?.supportsDelay
      ? ({
          environment: {
            environmentId: ENV,
            label: "desk",
            capabilities: { mailbox: true, mailboxDelay: true },
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
          },
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            snoozePresets: [{ kind: "after", minutes: 30 }],
          },
          providers: [],
        } as unknown as ServerConfig)
      : null,
  );
  if (options?.supportsDelay) {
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
  }
  hold(serverEnvironment.connectedProvidersAtom(ENV), []);
  return registry;
}

function memoryBacking(): MailStorageBacking & { raw: string | null } {
  const state = { raw: null as string | null };
  return {
    get raw() {
      return state.raw;
    },
    set raw(value: string | null) {
      state.raw = value;
    },
    read: async () => state.raw,
    write: async (text) => {
      state.raw = text;
    },
  };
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

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonByText(dom: HTMLElement, text: string): HTMLElement | undefined {
  return Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
    el.textContent?.includes(text),
  );
}

function linkByText(dom: HTMLElement, text: string): HTMLAnchorElement | undefined {
  return Array.from(dom.querySelectorAll<HTMLAnchorElement>("a")).find(
    (el) => el.textContent === text,
  );
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearMailDocumentTextCache();
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("High: wrong card, row, or message targeting", () => {
  it("refuses invalid card/row/seq saves and renders malformed comments as non-clickable text", async () => {
    const mail = makeMail();
    const onChange = vi.fn(() => true);
    let captured: MailCardsContextValue | null = null;

    const badWaiting: ReadonlyArray<MailComment> = [
      {
        id: "bad-seq",
        seq: 99,
        text: "Wrong message",
        on: { what: "result", card: "checks", row: "r1" },
      },
      {
        id: "bad-card",
        seq: 1,
        text: "Wrong card",
        on: { what: "result", card: "ghost", row: "r1" },
      },
      {
        id: "bad-row",
        seq: 1,
        text: "Wrong row",
        on: { what: "result", card: "checks", row: "nope" },
      },
      { id: "bad-html", seq: 1, text: "Wrong html", on: { what: "html", card: "checks" } },
      { id: "good-html", seq: 1, text: "Real html", on: { what: "html", card: "chart" } },
    ];

    function Probe() {
      captured = useMailCards();
      return (
        <>
          <MailCommentStrip />
          <SentMailComments comments={msg2.by === "user" ? msg2.reply.comments : []} />
        </>
      );
    }

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={badWaiting}
        canComment
        onChange={onChange}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={badWaiting}
          canComment
          onChange={onChange}
        >
          <Probe />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    expect(
      captured!.saveResultComment({
        id: "x1",
        seq: 99,
        card: "checks",
        row: "r1",
        text: "Bad seq",
      }),
    ).toBe(false);
    expect(
      captured!.saveResultComment({ id: "x2", seq: 1, card: "ghost", row: "r1", text: "Bad card" }),
    ).toBe(false);
    expect(
      captured!.saveResultComment({
        id: "x3",
        seq: 1,
        card: "checks",
        row: "nope",
        text: "Bad row",
      }),
    ).toBe(false);
    expect(captured!.saveHtmlComment({ id: "x4", seq: 1, card: "checks", text: "Not html" })).toBe(
      false,
    );
    expect(onChange).not.toHaveBeenCalled();

    expect(dom.querySelector('[role="button"][aria-label*="Wrong message"]')).toBeNull();
    expect(dom.querySelector('[role="button"][aria-label*="Wrong card"]')).toBeNull();
    expect(dom.querySelector('[role="button"][aria-label*="Wrong row"]')).toBeNull();
    expect(dom.querySelector('[role="button"][aria-label*="Wrong html"]')).toBeNull();
    expect(dom.querySelector('[role="button"][aria-label="Lint check"]')).not.toBeNull();
    expect(dom.querySelector('[role="button"][aria-label="Release checks"]')).toBeNull();

    const showMore = buttonByText(dom, "more");
    expect(showMore).not.toBeUndefined();
    await act(async () => {
      showMore!.click();
    });
    const goodHtmlButton = dom.querySelector<HTMLElement>(
      '[role="button"][aria-label*="Real html"]',
    );
    expect(goodHtmlButton).not.toBeNull();
    await act(async () => {
      goodHtmlButton!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain(
      "Interactive views open on web or desktop.",
    );
  });

  it("keeps comments on same-named cards and rows bound to their own message seq", async () => {
    const mail = makeMail();
    function Harness() {
      const [reply, setReply] = useState<MailReply>(EMPTY_MAIL_REPLY);
      const onChange = (update: (current: MailReply) => MailReply) => {
        setReply((current) => update(current));
        return true;
      };
      return (
        <MailPinsProvider
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={reply.comments}
          canComment
          onChange={onChange}
        >
          <MailCardsProvider
            mail={mail}
            mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
            machine="desk"
            messages={mail.messages}
            comments={reply.comments}
            canComment
            onChange={onChange}
          >
            <MailText message={msg1} />
            <MailText message={msg3} />
            <MailCommentStrip />
          </MailCardsProvider>
        </MailPinsProvider>
      );
    }

    const dom = await renderNode(<Harness />);
    await act(async () => {
      linkByText(dom, "Retried checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Retried checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Retry migration")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    const input = dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!;
    await act(async () => {
      setInputValue(input, "Seq 3 only note");
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).not.toContain("Seq 3 only note");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });

    const jumpButton = dom.querySelector<HTMLElement>(
      '[role="button"][aria-label*="Seq 3 only note"]',
    )!;
    await act(async () => {
      jumpButton.click();
    });
    const modal = dom.querySelector("[data-modal]")!;
    expect(modal.textContent).toContain("Retried checks");
    expect(modal.textContent).toContain("Seq 3 only note");
  });
});

describe("High: card comments survive overlay close, app background, and mail delay", () => {
  it("flushes an unsaved row comment on Close, Android Back (Escape), AppState background, and Put off (delay)", async () => {
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const idx = appStateListeners.indexOf(listener as (state: string) => void);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    });

    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, StoredMailDraftSchema);
    const savedDrafts: Array<MailReply> = [];
    const mailRef = { environmentId: ENV, mailId: MAIL_ID };
    let serverMail = makeMail([msg1]);

    const store = createMailDraftStore({
      kept,
      readMail: () => serverMail,
      saveDraft: async (_ref, input) => {
        savedDrafts.push(input.reply);
        return {
          _tag: "Success",
          value: { outcome: "saved", draft: { reply: input.reply, savedAt: AT } },
        };
      },
      saveAfterMs: 60_000,
    });
    await store.hydrate();

    function DraftHarness(props: { readonly mail: MailDetail }) {
      const reply = useSyncExternalStore(
        store.subscribe,
        () => store.readMailDraft(mailRef),
        () => store.readMailDraft(mailRef),
      );
      const onChange = (update: (current: MailReply) => MailReply) =>
        store.changeMailDraft(mailRef, update);
      return (
        <MailPinsProvider
          mailRef={mailRef}
          machine="desk"
          messages={props.mail.messages}
          comments={reply.comments}
          canComment
          onChange={onChange}
          onFlushDraft={() => void store.saveMailDraft(mailRef)}
          onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
        >
          <MailCardsProvider
            mail={props.mail}
            mailRef={mailRef}
            machine="desk"
            messages={props.mail.messages}
            comments={reply.comments}
            canComment
            onChange={onChange}
            onFlushDraft={() => void store.saveMailDraft(mailRef)}
            onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
          >
            <MailText message={msg1} />
            <MailCommentStrip />
          </MailCardsProvider>
        </MailPinsProvider>
      );
    }

    const dom = await renderNode(<DraftHarness mail={serverMail} />);

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Saved on close",
      );
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual(["Saved on close"]);

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Lint check")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Discarded via cancel",
      );
    });
    await act(async () => {
      for (const listener of Array.from(appStateListeners)) listener("background");
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Saved on close",
      "Discarded via cancel",
    ]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual(["Saved on close"]);
    await act(async () => {
      await store.saveMailDraft(mailRef);
    });
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toEqual(["Saved on close"]);

    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[role="button"][aria-label="Saved on close"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Edited then canceled",
      );
    });
    await act(async () => {
      await store.saveMailDraft(mailRef);
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Edited then canceled",
    ]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual(["Saved on close"]);
    await act(async () => {
      buttonByText(dom, "Lint check")!.click();
    });

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Saved on back",
      );
    });
    await act(async () => {
      dom
        .querySelector<HTMLElement>("[data-modal]")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Saved on close",
      "Saved on back",
    ]);

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Draft before background",
      );
    });
    await act(async () => {
      for (const listener of Array.from(appStateListeners)) listener("background");
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Saved on close",
      "Saved on back",
      "Draft before background",
    ]);
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toEqual([
      "Saved on close",
      "Saved on back",
      "Draft before background",
    ]);

    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Draft after resume",
      );
    });

    await act(async () => {
      await store.saveMailDraft(mailRef);
    });
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toEqual([
      "Saved on close",
      "Saved on back",
      "Draft after resume",
    ]);

    serverMail = {
      ...serverMail,
      status: { state: "delayed", until: IsoDateTime.make("2026-12-27T10:00:00.000Z") },
    };
    await renderNode(<DraftHarness mail={serverMail} />);
    expect(dom.textContent).toContain("3 comments ready");
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Saved on close",
      "Saved on back",
      "Draft after resume",
    ]);

    store.dispose();
  });

  it("pressing Put off in useMailDelayMenu flushes an open row comment to saveDraft before delayMail and keeps it on the delayed mail", async () => {
    const mailRef = { environmentId: ENV, mailId: MAIL_DELAY_ID };
    const mail: MailDetail = { ...makeMail([msg1]), id: MAIL_DELAY_ID };
    const order: Array<string> = [];
    const savedReplies: Array<MailReply> = [];
    const onDelayed = vi.fn();

    vi.spyOn(mailboxEnvironment.saveDraft, "run").mockImplementation((_registry, target) => {
      order.push("saveDraft");
      savedReplies.push(target.input.reply);
      return Effect.succeed({
        outcome: "saved",
        draft: { reply: target.input.reply, savedAt: AT },
      });
    });
    vi.spyOn(mailboxEnvironment.delay, "run").mockImplementation(() => {
      order.push("delay");
      return Effect.undefined;
    });

    function PutOffHarness(props: { readonly mail: MailDetail }) {
      const reply = useMailDraft(mailRef, props.mail);
      const control = {
        mailRef,
        mail: props.mail,
        agent: "Release",
        messages: props.mail.messages,
        seen: 1,
        waiting: [],
        showWaiting: vi.fn(),
        questions: [],
        usersTurn: true,
        canReply: true,
        awayReason: null,
        sending: false,
        reply,
        isEmpty: reply.text.trim() === "" && reply.comments.length === 0,
        uploads: [],
        notice: null,
        dismissNotice: vi.fn(),
        setNoticeError: vi.fn(),
        chips: [],
        takesDone: false,
        setText: vi.fn(),
        setAnswer: vi.fn(),
        removeFile: vi.fn(),
        addFiles: vi.fn(),
        stopUpload: vi.fn(),
        send: vi.fn(async () => undefined),
        finish: vi.fn(async () => undefined),
      } as unknown as MailReplyControl;
      const delay = useMailDelayMenu(control, onDelayed);
      const onChange = (update: (current: MailReply) => MailReply) => {
        changeMailDraft(mailRef, update);
        return true;
      };
      return (
        <MailPinsProvider
          mailRef={mailRef}
          machine="desk"
          messages={props.mail.messages}
          comments={reply.comments}
          canComment
          onChange={onChange}
          onFlushDraft={() => void saveMailDraft(mailRef)}
          onRegisterEditor={(flush) => registerMailDraftEditor(mailRef, flush)}
        >
          <MailCardsProvider
            mail={props.mail}
            mailRef={mailRef}
            machine="desk"
            messages={props.mail.messages}
            comments={reply.comments}
            canComment
            onChange={onChange}
            onFlushDraft={() => void saveMailDraft(mailRef)}
            onRegisterEditor={(flush) => registerMailDraftEditor(mailRef, flush)}
          >
            <div data-delay-menu="">
              {delay.menus.flatMap((menu) =>
                menu.items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => ("onPress" in item ? item.onPress() : undefined)}
                  >
                    {item.title}
                  </button>
                )),
              )}
            </div>
            <MailText message={msg1} />
            <MailCommentStrip />
          </MailCardsProvider>
        </MailPinsProvider>
      );
    }

    const registry = makeRegistry({ supportsDelay: true });
    try {
      const dom = await renderNode(<PutOffHarness mail={mail} />, registry);
      await act(async () => {
        linkByText(dom, "Release checks")!.click();
      });
      await act(async () => {
        dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
      });
      await act(async () => {
        buttonByText(dom, "Migration dry-run")!.click();
      });
      await act(async () => {
        dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
      });
      await act(async () => {
        setInputValue(
          dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
          "Flushed by Put off",
        );
      });

      const presetButton = dom.querySelector<HTMLButtonElement>("[data-delay-menu] button")!;
      await act(async () => {
        presetButton.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(order).toEqual(["saveDraft", "delay"]);
      expect(savedReplies).toHaveLength(1);
      expect(savedReplies[0]?.comments.map((comment) => comment.text)).toEqual([
        "Flushed by Put off",
      ]);
      expect(onDelayed).toHaveBeenCalledTimes(1);

      const delayedMail: MailDetail = {
        ...mail,
        status: { state: "delayed", until: IsoDateTime.make("2026-12-27T10:00:00.000Z") },
      };
      await renderNode(<PutOffHarness mail={delayedMail} />, registry);
      expect(dom.textContent).toContain("1 comment ready");
      expect(dom.textContent).toContain("Flushed by Put off");
    } finally {
      await act(async () => {
        clearSentMailDraft(mailRef, mail);
      });
    }
  });

  it("flushes an unsaved pin comment in MailPictureViewer on Close, Back, AppState background, and editor flush", async () => {
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const idx = appStateListeners.indexOf(listener as (state: string) => void);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    });

    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, StoredMailDraftSchema);
    const savedDrafts: Array<MailReply> = [];
    const mailRef = { environmentId: ENV, mailId: MAIL_ID };
    const mail = makeMail([msg1]);

    const store = createMailDraftStore({
      kept,
      readMail: () => mail,
      saveDraft: async (_ref, input) => {
        savedDrafts.push(input.reply);
        return {
          _tag: "Success",
          value: { outcome: "saved", draft: { reply: input.reply, savedAt: AT } },
        };
      },
      saveAfterMs: 60_000,
    });
    await store.hydrate();
    store.changeMailDraft(mailRef, (reply) => ({
      ...reply,
      comments: [
        {
          id: "pin-1",
          seq: 1,
          text: "Initial pin",
          on: { what: "picture", file: "before.png", x: 0.4, y: 0.5, pin: 1 },
        },
      ],
    }));

    function PinOpener() {
      const pins = useMailPins();
      return (
        <button type="button" onClick={() => pins.open(1, "before.png", "pin-1")}>
          Open pin
        </button>
      );
    }

    function PinHarness() {
      const reply = useSyncExternalStore(
        store.subscribe,
        () => store.readMailDraft(mailRef),
        () => store.readMailDraft(mailRef),
      );
      const onChange = (update: (current: MailReply) => MailReply) =>
        store.changeMailDraft(mailRef, update);
      return (
        <MailPinsProvider
          mailRef={mailRef}
          machine="desk"
          messages={mail.messages}
          comments={reply.comments}
          canComment
          onChange={onChange}
          onFlushDraft={() => void store.saveMailDraft(mailRef)}
          onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
        >
          <PinOpener />
        </MailPinsProvider>
      );
    }

    const dom = await renderNode(<PinHarness />);

    await act(async () => {
      dom.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin flushed on close",
      );
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close picture"]')!.click();
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Pin flushed on close",
    ]);

    await act(async () => {
      dom.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin canceled",
      );
    });
    await act(async () => {
      for (const listener of Array.from(appStateListeners)) listener("background");
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual(["Pin canceled"]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Pin flushed on close",
    ]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close picture"]')!.click();
    });

    await act(async () => {
      dom.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin saved via X",
      );
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual(["Pin saved via X"]);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close picture"]')!.click();
    });

    await act(async () => {
      dom.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin flushed on background",
      );
    });
    await act(async () => {
      for (const listener of Array.from(appStateListeners)) listener("background");
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Pin flushed on background",
    ]);
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toEqual(["Pin flushed on background"]);

    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin flushed on editor save",
      );
    });
    await act(async () => {
      await store.saveMailDraft(mailRef);
    });
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toEqual(["Pin flushed on editor save"]);

    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin flushed on back",
      );
    });
    await act(async () => {
      dom
        .querySelector<HTMLElement>("[data-modal]")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Pin flushed on back",
    ]);

    store.dispose();
  });
});

describe("Two-tap phone cards, presets, questions, files, and documents", () => {
  it("runs two-tap preview -> full inside one Modal for bullets, drawing placeholder, before/after, and html", async () => {
    const mail = makeMail([msg1]);
    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment={false}
        onChange={() => false}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={[]}
          canComment={false}
          onChange={() => false}
        >
          <MailText message={msg1} />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    expect(linkByText(dom, "Broken link")).toBeUndefined();
    expect(dom.textContent).toContain("Broken link");

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    expect(dom.querySelectorAll("[data-modal]")).toHaveLength(1);
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Rewritten preview bullet");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    expect(dom.querySelectorAll("[data-modal]")).toHaveLength(1);
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("1 failed · 1 passed");
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    expect(dom.querySelector('[aria-label="Comment"]')).toBeNull();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });

    await act(async () => {
      linkByText(dom, "Latency chart")!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain(
      "Drawing previews open on web or desktop.",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Latency chart"]')!.click();
    });
    const htmlModalText = dom.querySelector("[data-modal]")!.textContent ?? "";
    expect(htmlModalText).toContain("Interactive views open on web or desktop.");
    expect(htmlModalText.split("Latency chart").length - 1).toBe(1);
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });

    await act(async () => {
      linkByText(dom, "Layout compare")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Layout compare"]')!.click();
    });
    const baModal = dom.querySelector("[data-modal]")!;
    expect(baModal.textContent).toContain("1 / 2");
    expect(baModal.querySelector('[role="tab"][aria-label="Before"]')).not.toBeNull();
    expect(baModal.querySelector('[role="tab"][aria-label="After"]')).not.toBeNull();
    await act(async () => {
      baModal.querySelector<HTMLElement>('[aria-label="Next pair"]')!.click();
    });
    expect(baModal.textContent).toContain("2 / 2");
    expect(baModal.textContent).toContain("old.pdf");
  });

  it("opens a question card preview without toggling answers and hides card-named files from MailFiles", async () => {
    const mail = makeMail([msg1]);
    const setAnswer = vi.fn();
    const control = {
      mailRef: { environmentId: ENV, mailId: MAIL_ID },
      mail,
      agent: "Release",
      messages: mail.messages,
      seen: 1,
      waiting: [],
      showWaiting: vi.fn(),
      questions: msg1.questions ?? [],
      usersTurn: true,
      canReply: true,
      awayReason: null,
      sending: false,
      reply: EMPTY_MAIL_REPLY,
      isEmpty: true,
      uploads: [],
      notice: null,
      dismissNotice: vi.fn(),
      setNoticeError: vi.fn(),
      chips: [],
      takesDone: false,
      setText: vi.fn(),
      setAnswer,
      removeFile: vi.fn(),
      addFiles: vi.fn(),
      stopUpload: vi.fn(),
      send: vi.fn(async () => undefined),
      finish: vi.fn(async () => undefined),
    } as unknown as MailReplyControl;

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment
        onChange={() => true}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={[]}
          canComment
          onChange={() => true}
        >
          <MailQuestions control={control} message={msg1} />
          <MailFiles
            message={msg1}
            named={new Set()}
            inCards={
              new Set(["before.png", "after.png", "old.pdf", "new.pdf", "chart.html", "notes.md"])
            }
          />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    expect(dom.textContent).toContain("S");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Preview Release checks"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Rewritten preview bullet");
    expect(setAnswer).not.toHaveBeenCalled();

    expect(dom.textContent).not.toContain("old.pdf");
    expect(dom.textContent).toContain("Walkthrough");
  });

  it("shows the comment limit notice when MAIL_REPLY_MAX_COMMENTS comments are already queued", async () => {
    const mail = makeMail([msg1]);
    const fullComments: ReadonlyArray<MailComment> = Array.from(
      { length: MAIL_REPLY_MAX_COMMENTS },
      (_, index) => ({
        id: `c-${index}`,
        seq: 1,
        text: `Comment ${index}`,
        on: { what: "result", card: "checks", row: "r1" },
      }),
    );

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={fullComments}
        canComment
        onChange={() => true}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={fullComments}
          canComment
          onChange={() => true}
        >
          <MailText message={msg1} />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Lint check")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain(
      `One reply takes ${MAIL_REPLY_MAX_COMMENTS} comments.`,
    );
  });

  it("renders MailDocumentBody states for arriving, failed, and left_with_sender", async () => {
    const docMessage = {
      ...msg1,
      files: [
        makeFile("arriving.md", { state: "arriving" }),
        makeFile("failed.md", { state: "failed" }),
        makeFile("left.md", { state: "left_with_sender" }),
      ],
    } as AgentMailMessage;

    const wrap = (fileName: string) => (
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={[docMessage]}
        comments={[]}
        canComment={false}
        onChange={() => false}
      >
        <MailDocumentBody
          environmentId={ENV}
          mailId={MAIL_ID}
          machine="desk"
          message={docMessage}
          fileName={fileName}
          allowPlainText
        />
      </MailPinsProvider>
    );

    expect((await renderNode(wrap("arriving.md"))).textContent).toContain(
      "This document is still arriving.",
    );
    expect((await renderNode(wrap("failed.md"))).textContent).toContain(
      "This document didn't arrive.",
    );
    expect((await renderNode(wrap("left.md"))).textContent).toContain(
      "Still on desk: no room here",
    );
  });
});

describe("Review findings: overlays, blur, refusal, scroll, remount, thumbnails, and card stack", () => {
  it("keeps pair index and After side after opening and closing a picture from before_after", async () => {
    const pairMessage: AgentMailMessage = {
      ...msg1,
      cards: {
        diff: {
          title: "Visual diff",
          preview: { show: "pictures", pictures: ["before.png", "after.png"] },
          full: {
            preset: "before_after",
            pairs: [
              { title: "Header", before: "before.png", after: "after.png" },
              { title: "Footer", before: "extra.png", after: "q-icon.png" },
            ],
          },
        },
      },
    } as AgentMailMessage;
    const mail = makeMail([pairMessage]);

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment
        onChange={() => true}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={[]}
          canComment
          onChange={() => true}
        >
          <MailText message={pairMessage} />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    await act(async () => {
      linkByText(dom, "Layout compare")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Visual diff"]')!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Next pair"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("2 / 2");
    await act(async () => {
      dom.querySelector<HTMLElement>('[role="tab"][aria-label="After"]')!.click();
    });
    expect(
      dom
        .querySelector<HTMLElement>('[role="tab"][aria-label="After"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");

    await act(async () => {
      dom
        .querySelector("[data-modal]")!
        .querySelector<HTMLElement>('[role="imagebutton"]')!
        .click();
    });
    expect(dom.querySelectorAll("[data-modal]")).toHaveLength(1);
    expect(dom.querySelector('[aria-label="Close picture"]')).not.toBeNull();
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close picture"]')!.click();
    });

    expect(dom.querySelector("[data-modal]")?.textContent).toContain("2 / 2");
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Footer");
    expect(
      dom
        .querySelector<HTMLElement>('[role="tab"][aria-label="After"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("closes card and pin overlays and flushes unsaved text when the iPad workspace tab blurs", async () => {
    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, StoredMailDraftSchema);
    const savedDrafts: Array<MailReply> = [];
    const mailRef = { environmentId: ENV, mailId: MAIL_ID };
    const mail = makeMail([msg1]);

    const store = createMailDraftStore({
      kept,
      readMail: () => mail,
      saveDraft: async (_ref, input) => {
        savedDrafts.push(input.reply);
        return {
          _tag: "Success",
          value: { outcome: "saved", draft: { reply: input.reply, savedAt: AT } },
        };
      },
      saveAfterMs: 60_000,
    });
    await store.hydrate();
    store.changeMailDraft(mailRef, (reply) => ({
      ...reply,
      comments: [
        {
          id: "pin-ipad",
          seq: 1,
          text: "Before tab blur",
          on: { what: "picture", file: "before.png", x: 0.3, y: 0.4, pin: 1 },
        },
      ],
    }));

    function PinOpener() {
      const pins = useMailPins();
      return (
        <button type="button" onClick={() => pins.open(1, "before.png", "pin-ipad")}>
          Open pin
        </button>
      );
    }

    function TabHarness(props: { readonly active: boolean }) {
      const reply = useSyncExternalStore(
        store.subscribe,
        () => store.readMailDraft(mailRef),
        () => store.readMailDraft(mailRef),
      );
      const onChange = (update: (current: MailReply) => MailReply) =>
        store.changeMailDraft(mailRef, update);
      return (
        <NativeWorkspaceTabActivityContext
          value={{ active: props.active, isActive: () => props.active }}
        >
          <MailPinsProvider
            mailRef={mailRef}
            machine="desk"
            messages={mail.messages}
            comments={reply.comments}
            canComment
            onChange={onChange}
            onFlushDraft={() => void store.saveMailDraft(mailRef)}
            onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
          >
            <MailCardsProvider
              mail={mail}
              mailRef={mailRef}
              machine="desk"
              messages={mail.messages}
              comments={reply.comments}
              canComment
              onChange={onChange}
              onFlushDraft={() => void store.saveMailDraft(mailRef)}
              onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
            >
              <MailText message={msg1} />
              <PinOpener />
            </MailCardsProvider>
          </MailPinsProvider>
        </NativeWorkspaceTabActivityContext>
      );
    }

    const dom = await renderNode(<TabHarness active />);
    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Row flushed on tab blur",
      );
    });
    await renderNode(<TabHarness active={false} />);
    expect(dom.querySelector("[data-modal]")).toBeNull();
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toContain(
      "Row flushed on tab blur",
    );
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toContain("Row flushed on tab blur");

    await renderNode(<TabHarness active />);
    await act(async () => {
      dom.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Pin flushed on tab blur",
      );
    });
    await renderNode(<TabHarness active={false} />);
    expect(dom.querySelector("[data-modal]")).toBeNull();
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toContain(
      "Pin flushed on tab blur",
    );
    expect(savedDrafts.at(-1)?.comments.map((c) => c.text)).toContain("Pin flushed on tab blur");

    store.dispose();
  });

  it("keeps row and pin editors open with typed text when saving is refused at 100 comments or when commenting turns off", async () => {
    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, StoredMailDraftSchema);
    const mailRef = { environmentId: ENV, mailId: MAIL_ID };
    const mail = makeMail([msg1]);

    const store = createMailDraftStore({
      kept,
      readMail: () => mail,
      saveDraft: async (_ref, input) => ({
        _tag: "Success",
        value: { outcome: "saved", draft: { reply: input.reply, savedAt: AT } },
      }),
      saveAfterMs: 60_000,
    });
    await store.hydrate();
    store.changeMailDraft(mailRef, (reply) => ({
      ...reply,
      comments: [
        {
          id: "pin-refuse",
          seq: 1,
          text: "Existing pin",
          on: { what: "picture", file: "before.png", x: 0.2, y: 0.2, pin: 1 },
        },
      ],
    }));

    function PinOpener() {
      const pins = useMailPins();
      return (
        <button type="button" onClick={() => pins.open(1, "before.png", "pin-refuse")}>
          Open pin
        </button>
      );
    }

    function RefusalHarness(props: { readonly canComment: boolean; readonly sending?: boolean }) {
      const sending = props.sending ?? false;
      const reply = useSyncExternalStore(
        store.subscribe,
        () => store.readMailDraft(mailRef),
        () => store.readMailDraft(mailRef),
      );
      const onChange = (update: (current: MailReply) => MailReply) =>
        !sending && store.changeMailDraft(mailRef, update);
      return (
        <MailPinsProvider
          mailRef={mailRef}
          machine="desk"
          messages={mail.messages}
          comments={reply.comments}
          canComment={props.canComment}
          sending={sending}
          onChange={onChange}
        >
          <MailCardsProvider
            mail={mail}
            mailRef={mailRef}
            machine="desk"
            messages={mail.messages}
            comments={reply.comments}
            canComment={props.canComment}
            sending={sending}
            onChange={onChange}
          >
            <MailText message={msg1} />
            <PinOpener />
          </MailCardsProvider>
        </MailPinsProvider>
      );
    }

    const dom = await renderNode(<RefusalHarness canComment />);
    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!,
        "Keep text when full",
      );
    });

    await act(async () => {
      store.changeMailDraft(mailRef, (reply) => ({
        ...reply,
        comments: Array.from({ length: MAIL_REPLY_MAX_COMMENTS }, (_, index) => ({
          id: `merged-${index}`,
          seq: 1,
          text: `Merged ${index}`,
          on: { what: "result" as const, card: "checks", row: "r2" },
        })),
      }));
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
    });
    const rowInputAfterFull = dom.querySelector<HTMLInputElement>(
      '[aria-label="Comment on this row…"]',
    );
    expect(rowInputAfterFull).not.toBeNull();
    expect(rowInputAfterFull?.value).toBe("Keep text when full");
    expect(dom.querySelector("[data-modal]")?.textContent).toContain(
      `One reply takes ${MAIL_REPLY_MAX_COMMENTS} comments.`,
    );

    await renderNode(<RefusalHarness canComment={false} sending />);
    const rowInputWhenLocked = dom.querySelector<HTMLInputElement>(
      '[aria-label="Comment on this row…"]',
    );
    expect(rowInputWhenLocked).not.toBeNull();
    expect(rowInputWhenLocked?.value).toBe("Keep text when full");
    expect(dom.querySelector("[data-modal]")?.textContent).toContain(
      "Wait for the reply to finish sending.",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
    });
    expect(dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')?.value).toBe(
      "Keep text when full",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Cancel"]')!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });

    await act(async () => {
      store.changeMailDraft(mailRef, (reply) => ({
        ...reply,
        comments: [
          {
            id: "pin-refuse",
            seq: 1,
            text: "Existing pin",
            on: { what: "picture", file: "before.png", x: 0.2, y: 0.2, pin: 1 },
          },
        ],
      }));
    });
    await renderNode(<RefusalHarness canComment />);
    await act(async () => {
      dom.querySelector<HTMLButtonElement>("button")!.click();
    });
    await act(async () => {
      setInputValue(
        dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')!,
        "Keep pin text when locked",
      );
    });
    await renderNode(<RefusalHarness canComment={false} sending />);
    const pinInputWhenLocked = dom.querySelector<HTMLInputElement>(
      '[aria-label="Comment on this spot…"]',
    );
    expect(pinInputWhenLocked).not.toBeNull();
    expect(pinInputWhenLocked?.value).toBe("Keep pin text when locked");
    expect(dom.querySelector("[data-modal]")?.textContent).toContain(
      "Wait for the reply to finish sending.",
    );
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Save comment"]')!.click();
    });
    expect(dom.querySelector<HTMLInputElement>('[aria-label="Comment on this spot…"]')?.value).toBe(
      "Keep pin text when locked",
    );

    store.dispose();
  });

  it("scrolls the full results view to the row when opened from a strip comment", async () => {
    const mail = makeMail([msg1]);
    const comments: ReadonlyArray<MailComment> = [
      {
        id: "jump-r2",
        seq: 1,
        text: "Check lint warning",
        on: { what: "result", card: "checks", row: "r2" },
      },
    ];

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={comments}
        canComment
        onChange={() => true}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={comments}
          canComment
          onChange={() => true}
        >
          <MailCommentStrip />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    await act(async () => {
      dom.querySelector<HTMLElement>('[role="button"][aria-label*="Check lint warning"]')!.click();
    });

    const modal = dom.querySelector<HTMLElement>("[data-modal]")!;
    const scrollView = modal.querySelector<HTMLElement>("[data-scroll-view]")!;
    const layoutNodes = Array.from(scrollView.querySelectorAll<HTMLElement>("[data-has-layout]"));
    expect(layoutNodes.length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      layoutNodes[0]!.dispatchEvent(
        new CustomEvent("t3-layout", { detail: { x: 0, y: 56, width: 360, height: 300 } }),
      );
      layoutNodes[1]!.dispatchEvent(
        new CustomEvent("t3-layout", { detail: { x: 0, y: 180, width: 360, height: 64 } }),
      );
    });

    expect(Number(scrollView.dataset.scrollY)).toBe(236);
  });

  it("keeps the same TextInput mounted on the first autosave of a new row comment", async () => {
    const appStateListeners: Array<(state: string) => void> = [];
    vi.spyOn(AppState, "addEventListener").mockImplementation((_event, listener) => {
      appStateListeners.push(listener as (state: string) => void);
      return {
        remove: () => {
          const idx = appStateListeners.indexOf(listener as (state: string) => void);
          if (idx >= 0) appStateListeners.splice(idx, 1);
        },
      };
    });

    const backing = memoryBacking();
    const kept = createKeptPerMail(backing, StoredMailDraftSchema);
    const mailRef = { environmentId: ENV, mailId: MAIL_ID };
    const mail = makeMail([msg1]);

    const store = createMailDraftStore({
      kept,
      readMail: () => mail,
      saveDraft: async (_ref, input) => ({
        _tag: "Success",
        value: { outcome: "saved", draft: { reply: input.reply, savedAt: AT } },
      }),
      saveAfterMs: 60_000,
    });
    await store.hydrate();

    function RemountHarness() {
      const reply = useSyncExternalStore(
        store.subscribe,
        () => store.readMailDraft(mailRef),
        () => store.readMailDraft(mailRef),
      );
      const onChange = (update: (current: MailReply) => MailReply) =>
        store.changeMailDraft(mailRef, update);
      return (
        <MailPinsProvider
          mailRef={mailRef}
          machine="desk"
          messages={mail.messages}
          comments={reply.comments}
          canComment
          onChange={onChange}
          onFlushDraft={() => void store.saveMailDraft(mailRef)}
          onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
        >
          <MailCardsProvider
            mail={mail}
            mailRef={mailRef}
            machine="desk"
            messages={mail.messages}
            comments={reply.comments}
            canComment
            onChange={onChange}
            onFlushDraft={() => void store.saveMailDraft(mailRef)}
            onRegisterEditor={(flush) => store.registerMailDraftEditor(mailRef, flush)}
          >
            <MailText message={msg1} />
          </MailCardsProvider>
        </MailPinsProvider>
      );
    }

    const dom = await renderNode(<RemountHarness />);
    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    await act(async () => {
      buttonByText(dom, "Migration dry-run")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Comment"]')!.click();
    });
    const beforeInput = dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!;
    await act(async () => {
      setInputValue(beforeInput, "Typing before first autosave");
    });
    await act(async () => {
      for (const listener of Array.from(appStateListeners)) listener("background");
    });
    expect(store.readMailDraft(mailRef).comments.map((c) => c.text)).toEqual([
      "Typing before first autosave",
    ]);

    const afterInput = dom.querySelector<HTMLInputElement>('[aria-label="Comment on this row…"]')!;
    expect(afterInput).toBe(beforeInput);
    expect(afterInput.value).toBe("Typing before first autosave");

    store.dispose();
  });

  it("requests thumbnail assets for card picture previews and keeps thumbnail cache keys distinct from originals", async () => {
    const mail = makeMail([msg1]);
    const requestedResources: Array<unknown> = [];
    const originalCreateUrl = assetEnvironment.createUrl;
    vi.spyOn(assetEnvironment, "createUrl").mockImplementation((params) => {
      requestedResources.push(params.input.resource);
      return originalCreateUrl(params);
    });

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment={false}
        onChange={() => false}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={[]}
          canComment={false}
          onChange={() => false}
        >
          <MailText message={msg1} />
        </MailCardsProvider>
      </MailPinsProvider>,
    );

    await act(async () => {
      linkByText(dom, "Layout compare")!.click();
    });

    expect(requestedResources).toContainEqual({
      _tag: "mail-file",
      mailId: MAIL_ID,
      sha256: "sha-before.png",
      variant: "thumbnail",
    });
    expect(requestedResources).toContainEqual({
      _tag: "mail-file",
      mailId: MAIL_ID,
      sha256: "sha-after.png",
      variant: "thumbnail",
    });

    const fullKey = assetImageCacheKey(ENV, {
      _tag: "mail-file",
      mailId: MAIL_ID,
      sha256: "sha-before.png" as MailFileHash,
    });
    const thumbKey = assetImageCacheKey(ENV, {
      _tag: "mail-file",
      mailId: MAIL_ID,
      sha256: "sha-before.png" as MailFileHash,
      variant: "thumbnail",
    });
    expect(thumbKey).toBeDefined();
    expect(thumbKey).not.toBe(fullKey);
  });

  it("returns to a full-view document card when closing a card: link opened from inside it", async () => {
    const docMessage: AgentMailMessage = {
      ...msg1,
      body: "Read [Release notes](card:doc) first.",
    } as AgentMailMessage;
    const mail = makeMail([docMessage]);
    const registry = makeRegistry();
    const docAtom = assetEnvironment.createUrl({
      environmentId: ENV,
      input: {
        resource: {
          _tag: "mail-file",
          mailId: MAIL_ID,
          sha256: "sha-notes.md" as MailFileHash,
        },
      },
    });
    registry
      .ensureNode(environmentSession.preparedConnectionValueAtom(ENV))
      .setInitialValue(Option.some({ httpBaseUrl: "https://desk.test" } as never));
    registry.mount(environmentSession.preparedConnectionValueAtom(ENV));
    registry
      .ensureNode(docAtom)
      .setInitialValue(
        AsyncResult.success({ relativeUrl: "/assets/notes.md", expiresAt: AT } as never),
      );
    registry.mount(docAtom);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("See [Release checks](card:checks) for details.", { status: 200 }),
    );

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment={false}
        onChange={() => false}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={[]}
          canComment={false}
          onChange={() => false}
        >
          <MailText message={docMessage} />
        </MailCardsProvider>
      </MailPinsProvider>,
      registry,
    );

    await act(async () => {
      linkByText(dom, "Release notes")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release notes"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Release notes");
    expect(linkByText(dom, "Release checks")).not.toBeUndefined();

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Rewritten preview bullet");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Release notes");

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Release checks"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("1 failed · 1 passed");
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Release notes");

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")).toBeNull();
  });

  it("keeps before/after pair and document scroll mounted when returning from a linked card", async () => {
    const compareCards: MailCards = {
      ...cardsMsg1,
      diff: {
        title: "Layout compare",
        preview: { show: "bullets", bullets: ["Two pairs"] },
        full: {
          preset: "before_after",
          pairs: [
            { title: "First pair", before: "before.png", after: "after.png" },
            { title: "Second pair", before: "notes.md", after: "after-notes.md" },
          ],
        },
      },
    };
    const compareMessage: AgentMailMessage = {
      ...msg1,
      body: "Open [Layout compare](card:diff) or [Release notes](card:doc).",
      files: [...msg1.files, makeFile("after-notes.md")],
      cards: compareCards,
    } as AgentMailMessage;
    const mail = makeMail([compareMessage]);
    const registry = makeRegistry();
    registry
      .ensureNode(environmentSession.preparedConnectionValueAtom(ENV))
      .setInitialValue(Option.some({ httpBaseUrl: "https://desk.test" } as never));
    registry.mount(environmentSession.preparedConnectionValueAtom(ENV));
    for (const fileName of ["notes.md", "after-notes.md"]) {
      const atom = assetEnvironment.createUrl({
        environmentId: ENV,
        input: {
          resource: {
            _tag: "mail-file",
            mailId: MAIL_ID,
            sha256: `sha-${fileName}` as MailFileHash,
          },
        },
      });
      registry
        .ensureNode(atom)
        .setInitialValue(
          AsyncResult.success({ relativeUrl: `/assets/${fileName}`, expiresAt: AT } as never),
        );
      registry.mount(atom);
    }
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Jump to [Release checks](card:checks) from here.", { status: 200 }),
    );

    const dom = await renderNode(
      <MailPinsProvider
        mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
        machine="desk"
        messages={mail.messages}
        comments={[]}
        canComment={false}
        onChange={() => false}
      >
        <MailCardsProvider
          mail={mail}
          mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
          machine="desk"
          messages={mail.messages}
          comments={[]}
          canComment={false}
          onChange={() => false}
        >
          <MailText message={compareMessage} />
        </MailCardsProvider>
      </MailPinsProvider>,
      registry,
    );

    await act(async () => {
      linkByText(dom, "Layout compare")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Layout compare"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("1 / 2");

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Next pair"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("2 / 2");
    const firstScrollView = dom.querySelector<HTMLElement>("[data-modal] [data-scroll-view]")!;

    await act(async () => {
      linkByText(dom, "Release checks")!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("Rewritten preview bullet");

    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Close"]')!.click();
    });
    expect(dom.querySelector("[data-modal]")?.textContent).toContain("2 / 2");
    expect(dom.querySelector<HTMLElement>("[data-modal] [data-scroll-view]")).toBe(firstScrollView);
  });

  it("opens the comment sheet inside MailCardStackModal when long-pressing a heading in a document card full view", async () => {
    clearMailDocumentTextCache();
    const docMessage: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000621"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "See [Plan doc](card:plan-doc).",
      files: [makeFile("plan.md", { mimeType: "text/markdown" })],
      cards: {
        "plan-doc": {
          title: "Rollout Plan",
          preview: { preset: "document", headline: "Rollout Plan", excerpt: "Canary first" },
          full: { preset: "document", file: "plan.md" },
        },
      },
    };
    const mail = makeMail([docMessage]);
    const registry = makeRegistry();
    registry
      .ensureNode(environmentSession.preparedConnectionValueAtom(ENV))
      .setInitialValue(Option.some({ httpBaseUrl: "https://desk.test" } as never));
    registry.mount(environmentSession.preparedConnectionValueAtom(ENV));
    const assetAtom = assetEnvironment.createUrl({
      environmentId: ENV,
      input: {
        resource: {
          _tag: "mail-file",
          mailId: MAIL_ID,
          sha256: "sha-plan.md" as MailFileHash,
        },
      },
    });
    registry
      .ensureNode(assetAtom)
      .setInitialValue(
        AsyncResult.success({ relativeUrl: "/assets/plan.md", expiresAt: AT } as never),
      );
    registry.mount(assetAtom);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("## Canary phase\n\nShip to 10% first.\n", { status: 200 }),
    );

    const savedReplies: MailReply[] = [];
    function Harness() {
      const [reply, setReply] = useState<MailReply>(EMPTY_MAIL_REPLY);
      const onChange = (update: (current: MailReply) => MailReply) => {
        setReply((current) => {
          const next = update(current);
          savedReplies.push(next);
          return next;
        });
        return true;
      };
      return (
        <MailCommentEditorsProvider mailId={MAIL_ID} sending={false}>
          <MailPinsProvider
            mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
            machine="desk"
            messages={mail.messages}
            comments={reply.comments}
            canComment
            onChange={onChange}
          >
            <MailTextCommentsProvider
              mailId={MAIL_ID}
              messages={mail.messages}
              comments={reply.comments}
              canComment
              onChange={onChange}
            >
              <MailCardsProvider
                mail={mail}
                mailRef={{ environmentId: ENV, mailId: MAIL_ID }}
                machine="desk"
                messages={mail.messages}
                comments={reply.comments}
                canComment
                onChange={onChange}
              >
                <MailText message={docMessage} />
              </MailCardsProvider>
            </MailTextCommentsProvider>
          </MailPinsProvider>
        </MailCommentEditorsProvider>
      );
    }

    const dom = await renderNode(<Harness />, registry);
    await act(async () => {
      linkByText(dom, "Plan doc")!.click();
    });
    await act(async () => {
      dom.querySelector<HTMLElement>('[aria-label="Open Rollout Plan"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const modal = dom.querySelector<HTMLElement>("[data-modal]")!;
    const heading = [...modal.querySelectorAll<HTMLElement>('[role="header"]')].find((el) =>
      el.textContent?.includes("Canary phase"),
    );
    expect(heading).toBeDefined();

    await act(async () => {
      heading!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    expect(dom.querySelector("[data-form-sheet]")).toBeNull();
    expect(modal.querySelector('[data-testid="mail-text-comment-modal-sheet"]')).not.toBeNull();

    const input = modal.querySelector<HTMLInputElement>('input[aria-label^="Comment on"]')!;
    await act(async () => {
      setInputValue(input, "Check metrics after 15m");
    });
    await act(async () => {
      modal.querySelector<HTMLElement>('[aria-label="Save"]')!.click();
    });
    expect(modal.querySelector('[data-testid="mail-text-comment-modal-sheet"]')).toBeNull();
    expect(savedReplies.at(-1)?.comments.map((comment) => comment.text)).toEqual([
      "Check metrics after 15m",
    ]);
  });
});
