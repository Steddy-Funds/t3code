import { RegistryContext } from "@effect/atom-react";
import { type MailId } from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { startWorkspaceFocusIn } from "~/lib/workspaceFocus";
import { useWaitingMailCount } from "~/state/mailbox";

import { act, fakeTimers, render } from "../../../test/render";
import { CustomSnoozeDialogHost } from "../LazyRootDialogs";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarProvider } from "../ui/sidebar";
import { createMailboxHarness, mail } from "./mailbox.browser.testkit";
import { MailboxPage } from "./MailboxPage";
import { MailQueue } from "./MailQueue";
import { MailUndoNotice } from "./MailUndoNotice";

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
    <SharedTooltipProvider>
      <SidebarProvider>
        <div className="flex w-64 flex-col">
          <output>Waiting: {count}</output>
          <MailQueue />
          <MailUndoNotice />
        </div>
        <Outlet />
        <CustomSnoozeDialogHost />
      </SidebarProvider>
    </SharedTooltipProvider>
  );
}

function mailbox(harness: ReturnType<typeof createMailboxHarness>) {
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
    history: createMemoryHistory({ initialEntries: [`/mailbox/${first.id}`] }),
    disableGlobalCatchBoundary: true,
  });
  return (
    <RegistryContext.Provider value={harness.registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>
  );
}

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
});
