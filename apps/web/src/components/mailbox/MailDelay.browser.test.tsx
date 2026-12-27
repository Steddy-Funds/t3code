import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  MailFile,
  type MailId,
  MailMessageId,
  MailNotYourTurnError,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { RpcClientError } from "effect/rpc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { startWorkspaceFocusIn } from "~/lib/workspaceFocus";
import { useWaitingMailCount } from "~/state/mailbox";

import { act, fakeTimers, render } from "../../../test/render";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { CustomSnoozeDialogHost } from "../LazyRootDialogs";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import { createMailboxHarness, mail } from "./mailbox.browser.testkit";
import { MailboxPage } from "./MailboxPage";
import { MailUndoNotice } from "./MailUndoNotice";
import { SidebarMailPane } from "./SidebarMailPane";

const first = mail("00000000-0000-4000-8000-000000000031", "Deployment", { state: "open" });
const second = mail(
  "00000000-0000-4000-8000-000000000032",
  "Review",
  { state: "open" },
  { queuedAt: "2026-12-25T10:00:00.000Z" },
);
const now = "2026-12-25T12:00:00.000Z";
const until = "2026-12-25T12:37:00.000Z";
const delayed = { ...first, revision: 2, status: { state: "delayed", until } } as const;
const both = { mails: [first, second], counts: { open: 2, incoming: 0 } };
const waiting = { mails: [delayed, second], counts: { open: 1, incoming: 0 } };

function MailScreen() {
  const count = useWaitingMailCount();
  return (
    <ToastProvider>
      <SharedTooltipProvider>
        <SidebarProvider>
          <div className="flex w-64 flex-col">
            <output>Waiting: {count}</output>
            <SidebarMailPane />
            <MailUndoNotice />
          </div>
          <Outlet />
          <CustomSnoozeDialogHost />
        </SidebarProvider>
      </SharedTooltipProvider>
    </ToastProvider>
  );
}

function createMailboxApp(
  harness: ReturnType<typeof createMailboxHarness>,
  initialEntry = `/mailbox/${first.id}`,
) {
  const root = createRootRoute();
  const chat = createRoute({ getParentRoute: () => root, id: "_chat", component: MailScreen });
  const detail = createRoute({
    getParentRoute: () => chat,
    path: "mailbox/$mailId",
    component: () => <MailboxPage mailId={detail.useParams().mailId as MailId} />,
  });
  const queue = createRoute({
    getParentRoute: () => chat,
    path: "mailbox",
    component: MailboxPage,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([detail, queue])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    disableGlobalCatchBoundary: true,
  });
  return {
    router,
    element: (
      <RegistryContext.Provider value={harness.registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>
    ),
  };
}

const mailbox = (harness: ReturnType<typeof createMailboxHarness>) =>
  createMailboxApp(harness).element;

const lostTransportError = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "socket closed",
      cause: new Error("socket closed"),
    }),
  });

async function desktopViewport() {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
}

describe("putting mail off", () => {
  it("uses the mailbox's preset by keyboard, advances, and undoes to the same mail", async () => {
    await using _desktop = await desktopViewport();
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    using _focus = { [Symbol.dispose]: startWorkspaceFocusIn(document) };
    using harness = createMailboxHarness(both);
    await using screen = await render(mailbox(harness), { router: false });
    await expect.element(screen.getByRole("button", { name: "Request details" })).toBeVisible();
    const trigger = screen.getByRole("button", { name: "Put off" });
    await expect.element(trigger).toBeEnabled();
    (trigger.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("menuitem", { name: /37 minutes/ })).toBeVisible();
    await expect.element(page.getByText("Indefinitely")).not.toBeInTheDocument();
    const answerDelay = harness.holdDelayAnswer();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    await expect.element(trigger).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    answerDelay();
    await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
    await expect.element(trigger).toHaveFocus();
    expect(harness.delays).toEqual([{ mailIds: [first.id], until }]);
    harness.pushSnapshot(waiting);
    await expect.element(screen.getByText("Waiting: 1")).toBeVisible();
    await expect.element(screen.getByRole("link", { name: /Deployment/ })).not.toBeInTheDocument();
    await expect.element(screen.getByText(/Put off until/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await expect.element(screen.getByRole("heading", { name: "Deployment" })).toBeVisible();
    expect(harness.delays[1]).toEqual({ mailIds: [first.id], until: null });
    harness.pushSnapshot(both);
    await expect.element(screen.getByText("Waiting: 2")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("accepts a custom duration and offers Undo for exactly ten seconds", async () => {
    await using _desktop = await desktopViewport();
    using harness = createMailboxHarness(both);
    await using screen = await render(mailbox(harness), { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Custom/ }));
    const dialog = page.getByRole("dialog", { name: "Put off until" });
    await userEvent.click(dialog.getByText("Duration"));
    await expect.element(dialog.getByText("Put off for")).toBeVisible();
    const submit = dialog.getByRole("button", { name: "Put off", exact: true });
    using _clock = fakeTimers({ now: Date.parse(now), shouldAdvanceTime: false });
    await act(async () => {
      (submit.element() as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
    });
    const undo = screen.getByRole("button", { name: "Undo" });
    await expect.element(undo).toBeVisible();
    expect(harness.delays).toEqual([{ mailIds: [first.id], until: "2026-12-25T14:00:00.000Z" }]);
    await act(() => {
      vi.advanceTimersByTime(9999);
    });
    expect(undo.query()).not.toBeNull();
    await act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(undo.query()).toBeNull();
  });

  it("keeps a delayed link answerable and can bring it back before its time", async () => {
    using harness = createMailboxHarness(waiting);
    await using screen = await render(mailbox(harness), { router: false });
    await expect.element(screen.getByText(/Put off until/)).toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: /Reply to/ })).toBeEnabled();
    await expect.element(screen.getByRole("button", { name: "Done", exact: true })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Bring back now" }));
    expect(harness.delays).toEqual([{ mailIds: [first.id], until: null }]);
    harness.pushSnapshot(both);
    await expect.element(screen.getByText(/Put off until/)).not.toBeInTheDocument();
    await expect.element(screen.getByText("Waiting: 2")).toBeVisible();
  });

  it("lists delayed mail soonest first and follows early returns and scheduled wakes", async () => {
    await using _desktop = await desktopViewport();
    const earlier = "2026-12-25T12:19:00.000Z";
    const scheduled = { ...second, status: { state: "delayed", until: earlier } } as const;
    using harness = createMailboxHarness({ mails: [delayed, scheduled] });
    await using screen = await render(mailbox(harness), { router: false });
    await expect.element(screen.getByText("Waiting: 0")).toBeVisible();
    const line = screen.getByRole("button", { name: /Delayed\s*2/ });
    await expect.element(line).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Answered" })).toBeVisible();
    await userEvent.click(line);
    const list = screen.getByRole("list", { name: "Delayed mail" });
    const soonest = list.getByRole("link", { name: /Review/ });
    const later = list.getByRole("link", { name: /Deployment/ });
    await expect.element(soonest).toBeVisible();
    expect([...list.element().querySelectorAll("time")].map((time) => time.dateTime)).toEqual([
      earlier,
      until,
    ]);
    (soonest.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(later).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(line).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(soonest);
    await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
    const bringBack = list.getByRole("button", { name: "Bring back now" });
    await userEvent.click(bringBack.first());
    expect(harness.delays).toEqual([{ mailIds: [second.id], until: null }]);
    harness.pushSnapshot(waiting);
    await expect.element(soonest).not.toBeInTheDocument();
    await expect.element(later).toBeVisible();
    await expect.element(screen.getByText("Waiting: 1")).toBeVisible();
    harness.pushSnapshot(both);
    await expect.element(screen.getByRole("list", { name: "Mail waiting for you" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Delayed/ })).not.toBeInTheDocument();
    await expect.element(screen.getByText("Waiting: 2")).toBeVisible();
    harness.pushSnapshot(waiting);
    await expect.element(screen.getByRole("button", { name: /Delayed\s*1/ })).toBeVisible();
    expect(harness.closedRequests).toEqual([]);
  });

  it.each(["answered", "done"] as const)(
    "shows a pending reply on an %s mail in Delayed alone and brings it back by id",
    async (outcome) => {
      await using _desktop = await desktopViewport();
      vi.setSystemTime(new Date(now));
      using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
      const waitingReply = {
        id: MailMessageId.make("00000000-0000-4000-8000-000000000092"),
        deliverAt: until,
      };
      const closed = {
        ...first,
        revision: 2,
        status: { state: "closed", outcome, closedAt: now },
        waitingReply,
      } as const;
      using harness = createMailboxHarness({ closedWithWaitingReply: [closed] }, [
        ["", { mails: [closed], icons: {}, nextCursor: null }],
      ]);
      const app = createMailboxApp(harness, "/mailbox");
      await using screen = await render(app.element, { router: false });
      await expect.element(screen.getByText("Waiting: 0")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Answered", exact: true }));
      await expect.element(screen.getByText("No answered mail yet.")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
      await userEvent.click(screen.getByRole("button", { name: /Delayed\s*1/ }));
      const list = screen.getByRole("list", { name: "Delayed mail" });
      await userEvent.click(list.getByRole("link", { name: /Deployment/ }));
      expect(list.element().querySelector("time")?.dateTime).toBe(until);
      await expect.element(screen.getByText(/Reply due/)).toBeVisible();
      const action = outcome === "answered" ? screen.getByRole("article") : list;
      await userEvent.click(action.getByRole("button", { name: "Bring back now" }));
      expect(harness.delays).toEqual([
        { mailIds: [first.id], until: null, waitingReplyId: waitingReply.id },
      ]);
      harness.pushSnapshot({
        mails: [{ ...first, revision: 3 }],
        counts: { open: 1, incoming: 0 },
      });
      await expect.element(screen.getByText("Waiting: 1")).toBeVisible();
      await expect.element(screen.getByText(/Reply due/)).not.toBeInTheDocument();
      await expect.element(screen.getByRole("button", { name: /Delayed/ })).not.toBeInTheDocument();
    },
  );

  it("opens Delayed from an empty mailbox with the sidebar closed", async () => {
    using harness = createMailboxHarness({ mails: [delayed] });
    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider defaultOpen={false}>
          <MailboxPage />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );
    await expect.element(screen.getByText("Mailbox empty")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Delayed\s*1/ }));
    await expect.element(screen.getByRole("link", { name: /Deployment/ })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
    await expect.element(screen.getByText("Mailbox empty")).toBeVisible();
  });

  it("names the mail in the custom dialog, blocks mail keys while open, and cancels on navigating to another mail", async () => {
    await using _desktop = await desktopViewport();
    using harness = createMailboxHarness(both);
    const app = createMailboxApp(harness);
    await using screen = await render(app.element, { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Custom/ }));
    const dialog = page.getByRole("dialog", { name: "Put off until" });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("Deployment")).toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Edit time options" })).toBeVisible();
    await userEvent.click(dialog.getByLabelText("Date"));
    await expect.element(page.getByLabelText("Choose return date")).toBeVisible();
    await userEvent.keyboard("{Escape}");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "]",
        shiftKey: true,
        ctrlKey: true,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(app.router.state.location.pathname).toBe(`/mailbox/${first.id}`);
    await expect.element(dialog).toBeVisible();

    await act(async () => {
      await app.router.navigate({ to: "/mailbox/$mailId", params: { mailId: second.id } });
    });
    await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
    await expect
      .element(page.getByRole("dialog", { name: "Put off until" }))
      .not.toBeInTheDocument();
    expect(harness.delays).toEqual([]);
  });

  it("keeps a re-delayed mail open and restores its previous wake time on Undo", async () => {
    await using _desktop = await desktopViewport();
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    using harness = createMailboxHarness(waiting);
    await using screen = await render(mailbox(harness), { router: false });
    await expect.element(screen.getByRole("heading", { name: "Deployment" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Custom/ }));
    const dialog = page.getByRole("dialog", { name: "Put off until" });
    await userEvent.click(dialog.getByText("Duration"));
    await userEvent.click(dialog.getByRole("button", { name: "Put off", exact: true }));

    expect(harness.delays).toEqual([{ mailIds: [first.id], until: "2026-12-25T14:00:00.000Z" }]);
    await expect.element(screen.getByRole("heading", { name: "Deployment" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Undo" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));

    await expect.element(screen.getByRole("heading", { name: "Deployment" })).toBeVisible();
    expect(harness.delays[1]).toEqual({ mailIds: [first.id], until });
  });

  it("caps Undo at a short wake time, drops it when the mail returns early, and dismisses on a terminal refusal", async () => {
    await using _desktop = await desktopViewport();
    {
      using harness = createMailboxHarness({ mails: [first], counts: { open: 1, incoming: 0 } });
      await using screen = await render(mailbox(harness), { router: false });
      await userEvent.click(screen.getByRole("button", { name: "Put off" }));
      await userEvent.click(page.getByRole("menuitem", { name: /Custom/ }));
      const dialog = page.getByRole("dialog", { name: "Put off until" });
      await userEvent.click(dialog.getByText("Duration"));
      await userEvent.click(dialog.getByRole("combobox"));
      await userEvent.click(page.getByRole("option", { name: "Minutes" }));
      const amount = dialog.getByRole("textbox");
      await userEvent.clear(amount);
      await userEvent.type(amount, "0.05");
      const submit = dialog.getByRole("button", { name: "Put off", exact: true });
      using _clock = fakeTimers({ now: Date.parse(now), shouldAdvanceTime: false });
      await act(async () => {
        (submit.element() as HTMLButtonElement).click();
        await vi.advanceTimersByTimeAsync(0);
      });
      const undo = screen.getByRole("button", { name: "Undo" });
      expect(undo.query()).not.toBeNull();
      await act(() => {
        vi.advanceTimersByTime(2999);
      });
      expect(undo.query()).not.toBeNull();
      await act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(undo.query()).toBeNull();
    }

    {
      vi.setSystemTime(new Date(now));
      using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
      using harness = createMailboxHarness({ mails: [first], counts: { open: 1, incoming: 0 } });
      await using screen = await render(mailbox(harness), { router: false });
      await userEvent.click(screen.getByRole("button", { name: "Put off" }));
      await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
      await expect.element(screen.getByText("Mailbox empty")).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Undo" })).toBeVisible();
      harness.pushSnapshot({ mails: [delayed], counts: { open: 0, incoming: 0 } });
      harness.pushSnapshot({ mails: [first], counts: { open: 1, incoming: 0 } });
      await expect.element(screen.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
      await expect.element(screen.getByRole("heading", { name: "Deployment" })).toBeVisible();
    }

    {
      vi.setSystemTime(new Date(now));
      using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
      using harness = createMailboxHarness(both);
      await using screen = await render(mailbox(harness), { router: false });
      await userEvent.click(screen.getByRole("button", { name: "Put off" }));
      await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
      await expect.element(screen.getByRole("button", { name: "Undo" })).toBeVisible();
      harness.setDelayHandler(() => Effect.fail(new MailNotYourTurnError({ mailId: first.id })));
      await userEvent.click(screen.getByRole("button", { name: "Undo" }));
      await expect.element(page.getByText("Not undone")).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    }
  });

  it("warns without claiming failure when the connection cuts during Put off or Bring back", async () => {
    await using _desktop = await desktopViewport();
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    using harness = createMailboxHarness(both, [], {
      onDelay: () => Effect.fail(lostTransportError()),
    });
    await using screen = await render(mailbox(harness), { router: false });
    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
    await expect.element(page.getByText("Lost the connection")).toBeVisible();
    await expect.element(page.getByText(/"Deployment" may already be put off/)).toBeVisible();
    await expect.element(page.getByText(/not put off/)).not.toBeInTheDocument();

    harness.pushSnapshot(waiting);
    await userEvent.click(screen.getByRole("button", { name: "Bring back now" }));
    await expect.element(page.getByText(/"Deployment" may already be back/)).toBeVisible();
    await expect.element(page.getByText(/not brought back/)).not.toBeInTheDocument();
  });

  it("reads the live queue after Custom and keeps an earlier Done Undo visible on a delayed mail", async () => {
    await using _desktop = await desktopViewport();
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    {
      using harness = createMailboxHarness(both);
      await using screen = await render(mailbox(harness), { router: false });
      await userEvent.click(screen.getByRole("button", { name: "Put off" }));
      await userEvent.click(page.getByRole("menuitem", { name: /Custom/ }));
      const dialog = page.getByRole("dialog", { name: "Put off until" });
      await userEvent.click(dialog.getByText("Duration"));
      harness.pushSnapshot({ mails: [first], counts: { open: 1, incoming: 0 } });
      await userEvent.click(dialog.getByRole("button", { name: "Put off", exact: true }));
      await expect.element(screen.getByText("Mailbox empty")).toBeVisible();
    }

    {
      using harness = createMailboxHarness(both);
      await using screen = await render(mailbox(harness), { router: false });
      await userEvent.click(screen.getByRole("button", { name: "Done", exact: true }));
      await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Put off" }));
      await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
      const delayedSecond = {
        ...second,
        revision: 2,
        status: { state: "delayed", until },
      } as const;
      harness.pushSnapshot({ mails: [delayedSecond], counts: { open: 0, incoming: 0 } });
      await userEvent.click(screen.getByRole("button", { name: /Delayed\s*1/ }));
      await userEvent.click(screen.getByRole("link", { name: /Review/ }));
      await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
      const undoButton = screen.getByRole("button", { name: "Undo" });
      await expect.element(undoButton).toBeVisible();
      expect(undoButton.element().closest('[role="status"]')?.textContent).toContain("Done");
    }
  });

  it("hides Put off and Bring back in read-only sessions and hides all delay UI without mailboxDelay", async () => {
    await using _desktop = await desktopViewport();
    {
      using harness = createMailboxHarness(waiting, [], {
        scopes: [AuthOrchestrationReadScope],
      });
      await using screen = await render(mailbox(harness), { router: false });
      await expect.element(screen.getByText(/Put off until/)).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Put off" })).not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: "Bring back now" }))
        .not.toBeInTheDocument();
      const delayedLine = screen.getByRole("button", { name: /Delayed\s*1/ });
      await expect.element(delayedLine).toBeVisible();
      await userEvent.click(delayedLine);
      await expect.element(screen.getByRole("link", { name: /Deployment/ })).toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Bring back now" }))
        .not.toBeInTheDocument();
    }

    {
      using harness = createMailboxHarness(waiting, [], { mailboxDelay: false });
      await using screen = await render(mailbox(harness), { router: false });
      await expect.element(screen.getByRole("heading", { name: "Deployment" })).toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Put off" })).not.toBeInTheDocument();
      await expect
        .element(screen.getByRole("button", { name: "Bring back now" }))
        .not.toBeInTheDocument();
      await expect.element(screen.getByRole("button", { name: /Delayed/ })).not.toBeInTheDocument();
    }
  });

  it("keeps CustomSnoozeDialog working in thread mode", async () => {
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    await using screen = await render(<CustomSnoozeDialogHost />, { router: "/mailbox" });
    const pending = requestCustomSnooze();
    const dialog = page.getByRole("dialog", { name: "Custom snooze" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(dialog.getByText("Choose when snoozed threads return to your inbox."))
      .toBeVisible();
    await expect.element(dialog.getByRole("button", { name: "Edit snooze options" })).toBeVisible();
    await userEvent.click(dialog.getByText("Duration"));
    await expect.element(dialog.getByText("Snooze for")).toBeVisible();
    await userEvent.click(dialog.getByRole("button", { name: "Snooze", exact: true }));
    await expect(pending).resolves.toEqual({ snoozedUntil: "2026-12-25T14:00:00.000Z" });
    await expect.element(screen.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps text and document comments across a delay and its Undo", async () => {
    await using _desktop = await desktopViewport();
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const commented = mail("00000000-0000-4000-8000-000000000033", "Cutover plan", {
      state: "open",
    });
    const commentedDelayed = {
      ...commented,
      revision: 2,
      status: { state: "delayed", until },
    } as const;
    const docHash = MailFile.fields.sha256.make("a".repeat(64));
    const docUrl = "/api/assets/test-docs/rollout.md";
    const realFetch = globalThis.fetch;
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(docUrl)) {
        return Promise.resolve(
          new Response("## Cutover Steps\n\nRun a shadow consumer before cutover.", {
            status: 200,
          }),
        );
      }
      return realFetch(input, init);
    });

    using harness = createMailboxHarness(
      { mails: [commented, second], counts: { open: 2, incoming: 0 } },
      [],
      {
        assetUrls: { [docHash]: docUrl },
        messages: {
          [commented.id]: [
            {
              by: "agent",
              id: MailMessageId.make("00000000-0000-4000-8000-000000000093"),
              seq: 1,
              at: commented.sentAt,
              body: "## Summary\n\nCheck the release notes before cutover.",
              documents: [{ title: "Rollout plan", file: "rollout.md" }],
              files: [
                {
                  sha256: docHash,
                  name: "rollout.md",
                  mimeType: "text/markdown",
                  bytes: 128,
                  state: "here",
                },
              ],
            },
          ],
        },
      },
    );
    await using screen = await render(
      createMailboxApp(harness, `/mailbox/${commented.id}`).element,
      { router: false },
    );

    await expect.element(screen.getByText("Check the release notes before cutover.")).toBeVisible();
    await expect.element(screen.getByText("Run a shadow consumer before cutover.")).toBeVisible();

    const addSectionComment = async (needle: string, commentText: string) => {
      const paragraph = Array.from(document.querySelectorAll("p")).find((element) =>
        element.textContent?.includes(needle),
      ) as HTMLParagraphElement;
      expect(paragraph).toBeDefined();
      const rect = paragraph.getBoundingClientRect();
      paragraph.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: rect.left + 16,
          clientY: rect.top + rect.height / 2,
        }),
      );
      const trigger = page.getByRole("button", { name: "Comment on section" });
      await expect.element(trigger).toBeVisible();
      await trigger.click();
      const editor = page.elementLocator(
        document.querySelector("[data-mail-text-comment-editor] textarea") as HTMLElement,
      );
      await expect.element(editor).toBeVisible();
      await editor.fill(commentText);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect
        .element(page.getByRole("button", { name: "Save", exact: true }))
        .not.toBeInTheDocument();
    };

    await addSectionComment("Check the release notes before cutover.", "Confirm backup checksum");
    await addSectionComment("Run a shadow consumer before cutover.", "Keep shadow for 48 hours");

    const toc = screen.getByRole("navigation", { name: "Contents" });
    await expect.element(screen.getByText("2 comments ready")).toBeVisible();
    await expect.element(toc.getByRole("img", { name: "1 comment" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
    await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
    harness.pushSnapshot({ mails: [commentedDelayed, second], counts: { open: 1, incoming: 0 } });

    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    harness.pushSnapshot({ mails: [commented, second], counts: { open: 2, incoming: 0 } });
    const article = screen.getByRole("article");
    const aside = screen.getByRole("complementary");
    await expect.element(screen.getByRole("heading", { name: "Cutover plan" })).toBeVisible();
    await expect.element(screen.getByText("2 comments ready")).toBeVisible();
    await expect
      .element(article.getByRole("button", { name: /Confirm backup checksum/ }))
      .toBeVisible();
    await expect
      .element(aside.getByRole("button", { name: /Confirm backup checksum/ }))
      .toBeVisible();
    await expect
      .element(article.getByRole("button", { name: /Keep shadow for 48 hours/ }))
      .toBeVisible();
    await expect
      .element(aside.getByRole("button", { name: /Rollout plan.*Keep shadow for 48 hours/ }))
      .toBeVisible();
    await expect
      .element(
        screen
          .getByRole("navigation", { name: "Contents" })
          .getByRole("img", { name: "1 comment" }),
      )
      .toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
    harness.pushSnapshot({ mails: [commentedDelayed, second], counts: { open: 1, incoming: 0 } });
    await userEvent.click(screen.getByRole("button", { name: /Delayed\s*1/ }));
    await userEvent.click(screen.getByRole("link", { name: /Cutover plan/ }));
    await expect.element(screen.getByText(/Put off until/)).toBeVisible();
    await expect.element(screen.getByText("2 comments ready")).toBeVisible();
    await expect
      .element(article.getByRole("button", { name: /Confirm backup checksum/ }))
      .toBeVisible();
    await expect
      .element(aside.getByRole("button", { name: /Confirm backup checksum/ }))
      .toBeVisible();
    await expect
      .element(article.getByRole("button", { name: /Keep shadow for 48 hours/ }))
      .toBeVisible();
    await expect
      .element(aside.getByRole("button", { name: /Rollout plan.*Keep shadow for 48 hours/ }))
      .toBeVisible();
  });

  it("keeps card comments across Put off, Undo, and reopening from Delayed", async () => {
    await using _desktop = await desktopViewport();
    vi.setSystemTime(new Date(now));
    using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
    const cardMail = mail("00000000-0000-4000-8000-000000000034", "Contract checks", {
      state: "open",
    });
    const cardMailDelayed = {
      ...cardMail,
      revision: 2,
      status: { state: "delayed", until },
    } as const;

    using harness = createMailboxHarness(
      { mails: [cardMail, second], counts: { open: 2, incoming: 0 } },
      [],
      {
        messages: {
          [cardMail.id]: [
            {
              by: "agent",
              id: MailMessageId.make("00000000-0000-4000-8000-000000000094"),
              seq: 1,
              at: cardMail.sentAt,
              body: "Review [14 contract checks](card:checks) before cutover.",
              cards: {
                checks: {
                  title: "14 contract checks",
                  preview: { show: "bullets", bullets: ["13 passed, 1 failed"] },
                  full: {
                    preset: "results",
                    rows: [
                      {
                        id: "retries",
                        title: "Out-of-order retry",
                        state: "failed",
                        detail: "dedupe_key mismatch",
                      },
                      {
                        id: "burst",
                        title: "Concurrent webhook burst",
                        state: "warning",
                        detail: "p95 1.8s",
                      },
                    ],
                  },
                },
              },
              files: [],
            },
          ],
        },
      },
    );
    await using screen = await render(
      createMailboxApp(harness, `/mailbox/${cardMail.id}`).element,
      { router: false },
    );

    await screen.getByRole("button", { name: "14 contract checks" }).click();
    const dialog = page.getByRole("dialog", { name: "14 contract checks" });
    await dialog.getByRole("button", { name: /Out-of-order retry/ }).click();
    await dialog.getByRole("button", { name: "Comment", exact: true }).click();
    await dialog.getByRole("textbox").fill("Check idempotency key");
    await dialog.getByRole("button", { name: "Save comment", exact: true }).click();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(screen.getByText("1 comment ready")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
    await expect.element(screen.getByRole("heading", { name: "Review" })).toBeVisible();
    harness.pushSnapshot({ mails: [cardMailDelayed, second], counts: { open: 1, incoming: 0 } });

    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    harness.pushSnapshot({ mails: [cardMail, second], counts: { open: 2, incoming: 0 } });
    await expect.element(screen.getByRole("heading", { name: "Contract checks" })).toBeVisible();
    await expect.element(screen.getByText("1 comment ready")).toBeVisible();
    const aside = screen.getByRole("complementary");
    await aside.getByRole("button", { name: /Check idempotency key/ }).click();
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog.getByText("Check idempotency key")).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();

    await userEvent.click(screen.getByRole("button", { name: "Put off" }));
    await userEvent.click(page.getByRole("menuitem", { name: /37 minutes/ }));
    harness.pushSnapshot({ mails: [cardMailDelayed, second], counts: { open: 1, incoming: 0 } });
    await userEvent.click(screen.getByRole("button", { name: /Delayed\s*1/ }));
    await userEvent.click(screen.getByRole("link", { name: /Contract checks/ }));
    await expect.element(screen.getByText(/Put off until/)).toBeVisible();
    await expect.element(screen.getByText("1 comment ready")).toBeVisible();

    await screen.getByRole("button", { name: "14 contract checks" }).click();
    await dialog.getByRole("button", { name: /Concurrent webhook burst/ }).click();
    await dialog.getByRole("button", { name: "Comment", exact: true }).click();
    await dialog.getByRole("textbox").fill("Raise timeout to 2s");
    await dialog.getByRole("button", { name: "Save comment", exact: true }).click();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect.element(screen.getByText("2 comments ready")).toBeVisible();
  });
});
