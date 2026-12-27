import { RegistryContext } from "@effect/atom-react";
import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { MAILBOX_AWAY_GRACE_MS } from "@t3tools/client-runtime/state/mailbox";
import { EMPTY_MAIL_REPLY } from "@t3tools/client-runtime/state/mailReply";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  type MailDetail,
  MailId,
  MailMessageId,
  type MailSummary,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BackHandler } from "react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { mobilePreferencesAtom } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { MailboxScreen } from "./MailboxScreen";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";
import { BringBackMail, MailDelayedNotice, useMailDelayMenu } from "./MailDelay";
import type { MailReplyControl } from "./useMailReply";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type MailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

const ENV = EnvironmentId.make("env-delay");
const MAIL_OPEN = MailId.make("00000000-0000-4000-8000-000000000011");
const MAIL_DELAYED_FIRST = MailId.make("00000000-0000-4000-8000-000000000012");
const MAIL_DELAYED_SECOND = MailId.make("00000000-0000-4000-8000-000000000013");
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

const makeSummary = (id: MailId, title: string, status: MailSummary["status"]): MailSummary => ({
  id,
  revision: 1,
  kind: "decision",
  title,
  origin,
  sentAt: AT,
  queuedAt: AT,
  status,
  opened: false,
  questionCount: 0,
  fileCount: 0,
});

const openSummary = makeSummary(MAIL_OPEN, "Open ask", { state: "open" });
const delayedFirst = makeSummary(MAIL_DELAYED_FIRST, "Soonest delayed", {
  state: "delayed",
  until: IsoDateTime.make("2030-01-01T15:00:00.000Z"),
});
const delayedSecond = makeSummary(MAIL_DELAYED_SECOND, "Later delayed", {
  state: "delayed",
  until: IsoDateTime.make("2030-01-02T17:00:00.000Z"),
});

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
        id: MailMessageId.make("00000000-0000-4000-8000-000000000020"),
        seq: 1,
        at: AT,
        by: "agent",
        body: "Decide later?",
        files: [],
      },
    ],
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
  }) as unknown as MailDetail;

function makeRegistry(options: {
  readonly supportsDelay: boolean;
  readonly mails?: ReadonlyArray<MailSummary>;
  readonly away?: "reconnecting" | "offline" | null;
  readonly canOperate?: boolean;
}) {
  const registry = AtomRegistry.make();
  const hold = <Value,>(atom: Atom.Atom<Value>, value: Value) => {
    registry.ensureNode(atom).setInitialValue(value);
    registry.mount(atom);
  };
  const mails = options.mails ?? [delayedSecond, openSummary, delayedFirst];
  hold(connectionAtomRuntime.layer, Layer.effectDiscard(Effect.never) as never);
  hold(mobilePreferencesAtom, AsyncResult.success({}));
  hold(environmentCatalog.catalogValueAtom, { isReady: true, entries: new Map() });
  hold(environmentCatalog.stateAtom(ENV), AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  hold(serverEnvironment.configValueAtom(ENV), {
    environment: {
      environmentId: ENV,
      label: "desk",
      capabilities: options.supportsDelay
        ? { mailbox: true, mailboxDelay: true }
        : { mailbox: true },
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      snoozePresets: [{ kind: "after", minutes: 30 }],
    },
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
      scopes: options.canOperate === false ? [] : [AuthOrchestrationOperateScope],
    }),
  );
  hold(mailboxStateAtom, {
    state: "ready",
    environmentId: ENV,
    name: "desk",
    away: options.away ?? null,
    view: {
      mails,
      counts: { open: mails.filter(({ status }) => status.state === "open").length, incoming: 0 },
      icons: {},
      closedRevision: 1,
      stuck: [],
    } as unknown as MailboxView,
  });
  return registry;
}

function makeControl(awayReason: string | null = null): MailReplyControl {
  const mail = makeDetail(MAIL_OPEN, "Open ask");
  return {
    mailRef: { environmentId: ENV, mailId: MAIL_OPEN },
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
    reply: EMPTY_MAIL_REPLY,
    isEmpty: true,
    uploads: [],
    notice: null,
    dismissNotice: vi.fn(),
    setNoticeError: vi.fn(),
    chips: [],
    takesDone: true,
    setText: vi.fn(),
    setAnswer: vi.fn(),
    removeFile: vi.fn(),
    addFiles: vi.fn(),
    stopUpload: vi.fn(),
    send: vi.fn(async () => undefined),
    finish: vi.fn(async () => undefined),
  } as unknown as MailReplyControl;
}

function DelayMenuProbe(props: { readonly awayReason?: string | null }) {
  const delay = useMailDelayMenu(makeControl(props.awayReason ?? null), () => undefined);
  return (
    <div>
      {delay.menus.map((menu) => (
        <div key={menu.title} data-menu={menu.title}>
          {menu.items.map((item) => (
            <button key={item.id} disabled={"disabled" in item ? item.disabled === true : false}>
              {item.title}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

let container: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;

async function renderNode(node: ReactNode, registry: AtomRegistry.AtomRegistry) {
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
  if (root !== null) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe("mailboxDelay capability gating", () => {
  it("hides Put off, Bring back now, and Delayed when the server lacks mailboxDelay", async () => {
    const registry = makeRegistry({ supportsDelay: false });
    const dom = await renderNode(
      <>
        <DelayMenuProbe />
        <MailDelayedNotice
          mailRef={{ environmentId: ENV, mailId: MAIL_DELAYED_FIRST }}
          title="Soonest delayed"
          until="2030-01-01T15:00:00.000Z"
        />
        <MailboxScreen />
      </>,
      registry,
    );

    expect(dom.querySelector('[data-menu="Put off"]')).toBeNull();
    expect(dom.querySelector('[aria-label="Bring back now"]')).toBeNull();
    expect(dom.textContent).toContain("Put off until");
    expect(dom.textContent).not.toContain("Delayed");
    expect(dom.textContent).toContain("Answered");
  });

  it("shows Put off without Indefinitely, Bring back now, and Delayed soonest-first when mailboxDelay is advertised", async () => {
    const registry = makeRegistry({ supportsDelay: true });
    const dom = await renderNode(
      <>
        <DelayMenuProbe />
        <MailDelayedNotice
          mailRef={{ environmentId: ENV, mailId: MAIL_DELAYED_FIRST }}
          title="Soonest delayed"
          until="2030-01-01T15:00:00.000Z"
        />
        <MailboxScreen />
      </>,
      registry,
    );

    const menu = dom.querySelector('[data-menu="Put off"]');
    expect(menu).not.toBeNull();
    const itemLabels = Array.from(menu!.querySelectorAll("button")).map((b) => b.textContent);
    expect(itemLabels).toHaveLength(2);
    expect(itemLabels.at(-1)).toBe("Custom…");
    expect(itemLabels.join(" ")).not.toContain("Indefinitely");
    expect(dom.querySelector('[aria-label="Bring back now"]')).not.toBeNull();

    const delayedLink = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((b) =>
      b.textContent?.includes("Delayed"),
    );
    expect(delayedLink?.textContent).toContain("2");

    await act(async () => {
      delayedLink!.click();
    });
    const rows = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]'))
      .map((b) => b.getAttribute("aria-label") ?? "")
      .filter((label) => label.includes("Underwriting"));
    expect(rows.map((label) => label.split(",")[0])).toEqual(["Soonest delayed", "Later delayed"]);
  });

  it("disables Put off menu items and Bring back now while the mailbox is offline", async () => {
    vi.useFakeTimers();
    const registry = makeRegistry({ supportsDelay: true, away: "offline" });
    const dom = await renderNode(
      <>
        <DelayMenuProbe awayReason="The mailbox is offline" />
        <BringBackMail
          mailRef={{ environmentId: ENV, mailId: MAIL_DELAYED_FIRST }}
          title="Soonest delayed"
        />
      </>,
      registry,
    );

    const menuButtons = Array.from(
      dom.querySelectorAll<HTMLButtonElement>('[data-menu="Put off"] button'),
    );
    expect(menuButtons.length).toBeGreaterThan(0);
    expect(menuButtons.every((button) => button.disabled)).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(MAILBOX_AWAY_GRACE_MS + 50);
    });
    const bringBack = dom.querySelector('[aria-label="Bring back now"]');
    expect(bringBack?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("MailboxScreen tablet Back and two-segment Delayed selection", () => {
  it("registers hardware Back only on phone, never when rendered as a tablet sidebar", async () => {
    const handlers: Array<() => boolean> = [];
    vi.spyOn(BackHandler, "addEventListener").mockImplementation((_event, listener) => {
      handlers.push(listener as () => boolean);
      return {
        remove: () => {
          const index = handlers.indexOf(listener as () => boolean);
          if (index >= 0) handlers.splice(index, 1);
        },
      };
    });

    const sidebarRegistry = makeRegistry({ supportsDelay: true });
    const sidebarDom = await renderNode(<MailboxScreen sidebar />, sidebarRegistry);
    const sidebarDelayed = Array.from(
      sidebarDom.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((b) => b.textContent?.includes("Delayed"));
    await act(async () => {
      sidebarDelayed!.click();
    });
    expect(handlers).toHaveLength(0);

    await act(async () => {
      root!.unmount();
    });
    root = null;
    container?.remove();
    container = null;

    const phoneRegistry = makeRegistry({ supportsDelay: true });
    const phoneDom = await renderNode(<MailboxScreen />, phoneRegistry);
    const phoneDelayed = Array.from(phoneDom.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (b) => b.textContent?.includes("Delayed"),
    );
    await act(async () => {
      phoneDelayed!.click();
    });
    expect(handlers).toHaveLength(1);
    expect(phoneDom.textContent).toContain("Soonest delayed");

    await act(async () => {
      expect(handlers[0]!()).toBe(true);
    });
    expect(phoneDom.textContent).toContain("Open ask");
    expect(handlers).toHaveLength(0);
  });

  it("highlights the open delayed row when selectedKey uses the two-segment mail route form", async () => {
    const registry = makeRegistry({ supportsDelay: true });
    const dom = await renderNode(
      <MailboxScreen sidebar selectedMailKey={`:${MAIL_DELAYED_FIRST}`} />,
      registry,
    );
    const delayedLink = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((b) =>
      b.textContent?.includes("Delayed"),
    );
    await act(async () => {
      delayedLink!.click();
    });
    const firstRow = dom.querySelector('[aria-label^="Soonest delayed,"]');
    const secondRow = dom.querySelector('[aria-label^="Later delayed,"]');
    expect(firstRow?.getAttribute("aria-selected")).toBe("true");
    expect(secondRow?.getAttribute("aria-selected")).toBe("false");
  });

  it("mounts a fresh scroll view when switching between Mail and Delayed so iOS starts below the top bar", async () => {
    const registry = makeRegistry({ supportsDelay: true });
    const dom = await renderNode(<MailboxScreen />, registry);
    const waitingScroll = dom.querySelector("[data-scroll-view]");
    expect(waitingScroll).not.toBeNull();

    const delayedLink = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find((b) =>
      b.textContent?.includes("Delayed"),
    );
    await act(async () => {
      delayedLink!.click();
    });
    const delayedScroll = dom.querySelector("[data-scroll-view]");
    expect(delayedScroll).not.toBeNull();
    expect(delayedScroll).not.toBe(waitingScroll);

    const backButton = Array.from(dom.querySelectorAll<HTMLElement>('[role="button"]')).find(
      (b) => b.textContent?.trim() === "Mail",
    );
    await act(async () => {
      backButton!.click();
    });
    const returnedScroll = dom.querySelector("[data-scroll-view]");
    expect(returnedScroll).not.toBeNull();
    expect(returnedScroll).not.toBe(delayedScroll);
  });
});
