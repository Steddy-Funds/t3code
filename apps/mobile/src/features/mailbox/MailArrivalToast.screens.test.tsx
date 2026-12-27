import { EnvironmentId, IsoDateTime, MailId, type MailSummary } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { AppearancePreferencesProvider } from "../settings/appearance/AppearancePreferencesProvider";
import { MailArrivalToast } from "./MailArrivalToast";
import { mailboxStateAtom, type MailboxState } from "./mailboxState";
import { dismissMailArrivalNotice, installMailNotifications } from "./mailNotifications";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENV = EnvironmentId.make("env-mail-toast");
const MAIL_1 = MailId.make("00000000-0000-4000-8000-000000000701");
const MAIL_2 = MailId.make("00000000-0000-4000-8000-000000000702");
const AT = IsoDateTime.make("2026-12-27T20:00:00.000Z");

type MailboxView = Extract<MailboxState, { readonly state: "ready" }>["view"];

const makeMail = (id: MailId, title: string, agent: string): MailSummary =>
  ({
    id,
    revision: 1,
    kind: "question",
    status: { state: "open" },
    title,
    sentAt: AT,
    queuedAt: AT,
    opened: false,
    questionCount: 0,
    fileCount: 0,
    origin: {
      arrivedOver: { via: "this_machine", machine: "build-box" },
      claimed: {
        environmentId: ENV,
        machine: "build-box",
        origin: "internal",
        client: agent,
      },
    },
  }) as unknown as MailSummary;

const makeReady = (mails: ReadonlyArray<MailSummary>): MailboxState => ({
  state: "ready",
  environmentId: ENV,
  name: "Build box",
  away: null,
  view: {
    revision: mails.length,
    mails,
    counts: { open: mails.length, incoming: 0 },
    stuck: [],
    closedRevision: 0,
  } as unknown as MailboxView,
});

const roots: Array<{ unmount: () => void; container: HTMLDivElement }> = [];
let uninstallNotifications: (() => void) | null = null;
let unmountMailbox: (() => void) | null = null;

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

afterEach(async () => {
  uninstallNotifications?.();
  uninstallNotifications = null;
  unmountMailbox?.();
  unmountMailbox = null;
  dismissMailArrivalNotice();
  appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({ state: "loading" });
  while (roots.length > 0) {
    const entry = roots.pop()!;
    await act(async () => entry.unmount());
    entry.container.remove();
  }
  vi.useRealTimers();
});

describe("MailArrivalToast", () => {
  it("renders compact inline Open beside agent subtitle, opens the mail, and auto-dismisses at 4.5s", async () => {
    vi.useFakeTimers();
    const mailNode = appAtomRegistry.ensureNode(mailboxStateAtom);
    mailNode.setInitialValue(makeReady([]));
    unmountMailbox = appAtomRegistry.mount(mailboxStateAtom);
    uninstallNotifications = installMailNotifications();

    const onOpen = vi.fn();
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push({ unmount: () => root.unmount(), container });
    await act(async () => {
      root.render(
        <AppearancePreferencesProvider>
          <MailArrivalToast onOpen={onOpen} />
        </AppearancePreferencesProvider>,
      );
    });

    await act(async () => {
      mailNode.setInitialValue(
        makeReady([makeMail(MAIL_1, "Approve release notes", "Release bot")]),
      );
      await flushMicrotasks();
    });

    const headerRow = container.querySelector<HTMLElement>('[data-testid="toast-header-row"]');
    const openButton = container.querySelector<HTMLElement>('[role="button"][aria-label="Open"]');
    expect(headerRow).not.toBeNull();
    expect(openButton).not.toBeNull();
    expect(headerRow!.contains(openButton!)).toBe(true);
    expect(headerRow!.textContent).toContain("Approve release notes");
    expect(headerRow!.textContent).toContain("Release bot");
    expect(container.querySelector('[data-testid="toast-stacked-actions"]')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(4_499);
    });
    expect(container.querySelector('[role="button"][aria-label="Open"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelector('[role="button"][aria-label="Open"]')).toBeNull();

    await act(async () => {
      mailNode.setInitialValue(
        makeReady([
          makeMail(MAIL_1, "Approve release notes", "Release bot"),
          makeMail(MAIL_2, "Check mobile diff", "Review bot"),
        ]),
      );
      await flushMicrotasks();
    });
    const openSecond = container.querySelector<HTMLElement>('[role="button"][aria-label="Open"]');
    expect(openSecond).not.toBeNull();

    await act(async () => {
      openSecond!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpen).toHaveBeenCalledWith(`/mailbox/${ENV}/${MAIL_2}`);
    expect(container.querySelector('[role="button"][aria-label="Open"]')).toBeNull();
  });

  it("ignores stale notice dismissal when a newer arrival notice has replaced it", async () => {
    vi.useFakeTimers();
    const mailNode = appAtomRegistry.ensureNode(mailboxStateAtom);
    mailNode.setInitialValue(makeReady([]));
    unmountMailbox = appAtomRegistry.mount(mailboxStateAtom);
    uninstallNotifications = installMailNotifications();

    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push({ unmount: () => root.unmount(), container });
    await act(async () => {
      root.render(
        <AppearancePreferencesProvider>
          <MailArrivalToast onOpen={vi.fn()} />
        </AppearancePreferencesProvider>,
      );
    });

    await act(async () => {
      mailNode.setInitialValue(makeReady([makeMail(MAIL_1, "First mail", "Bot A")]));
      await flushMicrotasks();
    });
    await act(async () => {
      mailNode.setInitialValue(
        makeReady([
          makeMail(MAIL_1, "First mail", "Bot A"),
          makeMail(MAIL_2, "Second mail", "Bot B"),
        ]),
      );
      await flushMicrotasks();
    });
    expect(container.textContent).toContain("Second mail");

    await act(async () => {
      dismissMailArrivalNotice(`${ENV}:${MAIL_1}`);
    });
    expect(container.textContent).toContain("Second mail");

    await act(async () => {
      vi.advanceTimersByTime(4_499);
    });
    expect(container.textContent).toContain("Second mail");

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelector('[role="button"][aria-label="Open"]')).toBeNull();
  });
});
