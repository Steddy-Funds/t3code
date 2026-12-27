import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { createMailboxHarness, environmentId, mail } from "./mailbox.browser.testkit";
import { MailboxPage } from "./MailboxPage";
import { MailQueue } from "./MailQueue";
import { OpenMail } from "./OpenMail";
import { SidebarMailPane } from "./SidebarMailPane";

function stubManualIntersectionObserver() {
  let active: {
    readonly target: Element;
    readonly callback: IntersectionObserverCallback;
    readonly observer: IntersectionObserver;
  } | null = null;

  class ManualIntersectionObserver {
    constructor(readonly callback: IntersectionObserverCallback) {}
    observe(target: Element) {
      active = {
        target,
        callback: this.callback,
        observer: this as unknown as IntersectionObserver,
      };
    }
    unobserve() {}
    disconnect() {
      active = null;
    }
  }

  vi.stubGlobal("IntersectionObserver", ManualIntersectionObserver);
  return {
    trigger() {
      if (active === null) throw new Error("No observed sentinel");
      active.callback(
        [{ target: active.target, isIntersecting: true } as IntersectionObserverEntry],
        active.observer,
      );
    },
    [Symbol.dispose]: () => vi.unstubAllGlobals(),
  };
}

describe("MailAnswered", () => {
  it("opens the closed list under the queue, loads pages on scroll, and steps by keyboard", async () => {
    using observer = stubManualIntersectionObserver();
    const openMail = mail("00000000-0000-4000-8000-000000000001", "Approve staging", {
      state: "open",
    });
    const closedNewest = mail("00000000-0000-4000-8000-000000000002", "Release 1.4", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T11:50:00.000Z",
    });
    const closedSecond = mail("00000000-0000-4000-8000-000000000003", "Staging checks", {
      state: "closed",
      outcome: "done",
      closedAt: "2026-12-25T11:30:00.000Z",
    });
    const closedOlder = mail("00000000-0000-4000-8000-000000000004", "Older audit", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T10:30:00.000Z",
    });
    using harness = createMailboxHarness(
      { mails: [openMail], counts: { open: 1, incoming: 0 }, closedRevision: 1 },
      [
        ["", { mails: [closedNewest, closedSecond], icons: {}, nextCursor: "cursor-2" }],
        ["cursor-2", { mails: [closedOlder], icons: {}, nextCursor: null }],
      ],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <MailQueue />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();
    const answeredButton = screen.getByRole("button", { name: "Answered", exact: true });
    await expect.element(answeredButton).toBeInTheDocument();
    expect(harness.closedRequests).toEqual([]);

    await userEvent.click(answeredButton);

    await expect.element(screen.getByRole("list", { name: "Answered mail" })).toBeInTheDocument();
    const firstRow = screen.getByRole("link", { name: /Release 1.4/ });
    const secondRow = screen.getByRole("link", { name: /Staging checks/ });
    await expect.element(firstRow).toBeInTheDocument();
    await expect.element(secondRow).toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /Older audit/ })).not.toBeInTheDocument();
    expect(harness.closedRequests).toEqual([{}]);

    observer.trigger();
    await expect.element(screen.getByRole("link", { name: /Older audit/ })).toBeInTheDocument();
    expect(harness.closedRequests).toEqual([{}, { cursor: "cursor-2" }]);

    const rowLinks = [...screen.container.querySelectorAll("ul a")].map((el) => el.textContent);
    expect(rowLinks[0]).toContain("Release 1.4");
    expect(rowLinks[1]).toContain("Staging checks");
    expect(rowLinks[2]).toContain("Older audit");

    (firstRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(secondRow.element());
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(firstRow.element());
  });

  it("returns to the queue from the header button and on Escape", async () => {
    const openMail = mail("00000000-0000-4000-8000-000000000001", "Approve staging", {
      state: "open",
    });
    const closedMail = mail("00000000-0000-4000-8000-000000000002", "Release 1.4", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T11:50:00.000Z",
    });
    using harness = createMailboxHarness(
      { mails: [openMail], counts: { open: 1, incoming: 0 }, closedRevision: 1 },
      [["", { mails: [closedMail], icons: {}, nextCursor: null }]],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <MailQueue />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();
    const answeredButton = screen.getByRole("button", { name: "Answered", exact: true });
    let activeAfterOpen: Element | null = null;
    await act(() => {
      (answeredButton.element() as HTMLButtonElement).click();
      activeAfterOpen = document.activeElement;
    });
    const backButton = screen.getByRole("button", { name: "Mail", exact: true });
    expect(activeAfterOpen).toBe(backButton.element());
    await expect.element(screen.getByRole("link", { name: /Release 1.4/ })).toBeInTheDocument();

    let activeAfterBack: Element | null = null;
    await act(() => {
      (backButton.element() as HTMLButtonElement).click();
      activeAfterBack = document.activeElement;
    });
    expect(activeAfterBack).toBe(
      screen.getByRole("button", { name: "Answered", exact: true }).element(),
    );
    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Answered", exact: true }));
    await expect.element(screen.getByRole("link", { name: /Release 1.4/ })).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("link", { name: /Approve staging/ })).toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Answered", exact: true }))
      .toHaveFocus();
  });

  it("keeps the empty mailbox state with Answered under it, and says when no closed mail exists", async () => {
    using harness = createMailboxHarness(
      { mails: [], counts: { open: 0, incoming: 0 }, closedRevision: 0 },
      [["", { mails: [], icons: {}, nextCursor: null }]],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider defaultOpen={false}>
          <MailboxPage />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await expect.element(screen.getByText("Mailbox empty")).toBeInTheDocument();
    const answeredButton = screen.getByRole("button", { name: "Answered", exact: true });
    await expect.element(answeredButton).toBeInTheDocument();

    await userEvent.click(answeredButton);
    await expect.element(screen.getByText("No answered mail yet.")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
    await expect.element(screen.getByText("Mailbox empty")).toBeInTheDocument();
  });

  it("follows when a closed mail gets a message from the agent and returns to the queue", async () => {
    const reopenedId = "00000000-0000-4000-8000-000000000010";
    const staysClosedId = "00000000-0000-4000-8000-000000000011";
    const reopenedClosed = mail(reopenedId, "Database cutover", {
      state: "closed",
      outcome: "answered",
      closedAt: "2026-12-25T11:50:00.000Z",
    });
    const staysClosed = mail(staysClosedId, "Staging checks", {
      state: "closed",
      outcome: "done",
      closedAt: "2026-12-25T11:00:00.000Z",
    });
    using harness = createMailboxHarness(
      { mails: [], counts: { open: 0, incoming: 0 }, closedRevision: 1 },
      [["", { mails: [reopenedClosed, staysClosed], icons: {}, nextCursor: null }]],
    );

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <MailQueue />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    await userEvent.click(screen.getByRole("button", { name: "Answered", exact: true }));
    await expect
      .element(screen.getByRole("link", { name: /Database cutover/ }))
      .toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /Staging checks/ })).toBeInTheDocument();

    const reopenedOpen = mail(
      reopenedId,
      "Database cutover",
      { state: "open" },
      { queuedAt: "2026-12-25T12:05:00.000Z" },
    );
    harness.setClosedPages([["", { mails: [staysClosed], icons: {}, nextCursor: null }]]);
    harness.pushSnapshot({
      mails: [reopenedOpen],
      counts: { open: 1, incoming: 0 },
      closedRevision: 2,
    });

    await expect
      .element(screen.getByRole("link", { name: /Database cutover/ }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("link", { name: /Staging checks/ })).toBeInTheDocument();
    expect(harness.closedRequests).toEqual([{}, {}]);

    await userEvent.click(screen.getByRole("button", { name: "Mail", exact: true }));
    await expect
      .element(screen.getByRole("link", { name: /Database cutover/ }))
      .toBeInTheDocument();
  });

  it("splits waiting-on-agent mails into a collapsible Working section below the queue and steps across visible rows only", async () => {
    const waitingMail = mail(
      "00000000-0000-4000-8000-000000000041",
      "Approve staging",
      { state: "open" },
      { queuedAt: "2026-12-25T12:00:00.000Z" },
    );
    const workingNewer = mail(
      "00000000-0000-4000-8000-000000000042",
      "Deploy API",
      { state: "open", waitingOnAgent: "2026-12-25T12:10:00.000Z" },
      { queuedAt: "2026-12-25T11:40:00.000Z" },
    );
    const workingOlder = mail(
      "00000000-0000-4000-8000-000000000043",
      "Audit billing",
      { state: "open", waitingOnAgent: "2026-12-25T12:02:00.000Z" },
      { queuedAt: "2026-12-25T11:50:00.000Z" },
    );
    const delayedMail = mail("00000000-0000-4000-8000-000000000044", "Hold rollout", {
      state: "delayed",
      until: "2026-12-26T09:00:00.000Z",
    });
    using harness = createMailboxHarness({
      mails: [workingOlder, delayedMail, waitingMail, workingNewer],
      counts: { open: 1, incoming: 0 },
      closedRevision: 1,
    });

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider>
          <SidebarMailPane />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    const topList = screen.getByRole("list", { name: "Mail waiting for you" });
    const workingList = screen.getByRole("list", { name: "Working mail" });
    const workingToggle = screen.getByRole("button", { name: /Working\s*2/ });

    await expect.element(topList).toBeVisible();
    await expect.element(workingToggle).toBeVisible();
    await expect.element(workingToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(workingList).toBeVisible();

    const topRow = topList.getByRole("link", { name: /Approve staging/ });
    const firstWorking = workingList.getByRole("link", { name: /Deploy API/ });
    const secondWorking = workingList.getByRole("link", { name: /Audit billing/ });
    await expect.element(topRow).toBeVisible();
    expect(topList.getByRole("link", { name: /Deploy API/ }).query()).toBeNull();
    expect(topList.getByRole("link", { name: /Audit billing/ }).query()).toBeNull();
    const workingLinks = [...workingList.element().querySelectorAll("a")].map(
      (el) => el.textContent,
    );
    expect(workingLinks[0]).toContain("Deploy API");
    expect(workingLinks[1]).toContain("Audit billing");

    const delayedButton = screen.getByRole("button", { name: /Delayed\s*1/ });
    expect(
      topList.element().compareDocumentPosition(workingToggle.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      workingList.element().compareDocumentPosition(delayedButton.element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    (topRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(firstWorking.element());
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(secondWorking.element());
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(firstWorking.element());
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(topRow.element());

    await userEvent.click(workingToggle);
    await expect.element(workingToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("list", { name: "Working mail" }).query()).toBeNull();

    (topRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(topRow.element());

    await userEvent.click(workingToggle);
    await expect.element(workingToggle).toHaveAttribute("aria-expanded", "true");

    const repliedDeploy = mail(
      workingNewer.id,
      "Deploy API",
      { state: "open" },
      { queuedAt: "2026-12-25T12:15:00.000Z" },
    );
    harness.pushSnapshot({
      mails: [workingOlder, delayedMail, waitingMail, repliedDeploy],
      counts: { open: 2, incoming: 0 },
      closedRevision: 1,
    });

    await expect.element(topList.getByRole("link", { name: /Deploy API/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /Working\s*1/ })).toBeVisible();

    harness.pushSnapshot({
      mails: [delayedMail, waitingMail, repliedDeploy],
      counts: { open: 2, incoming: 0 },
      closedRevision: 2,
    });
    await expect.element(screen.getByRole("button", { name: /Working/ })).not.toBeInTheDocument();
  });

  it("keeps Working visible at the top when the top queue is empty", async () => {
    const workingMail = mail(
      "00000000-0000-4000-8000-000000000045",
      "Migrate schema",
      { state: "open", waitingOnAgent: "2026-12-25T12:05:00.000Z" },
      { queuedAt: "2026-12-25T11:40:00.000Z" },
    );
    using harness = createMailboxHarness({
      mails: [workingMail],
      counts: { open: 0, incoming: 0 },
      closedRevision: 0,
    });

    await using narrow = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider defaultOpen={false}>
          <MailboxPage />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    expect(narrow.getByText("Mailbox empty").query()).toBeNull();
    await expect.element(narrow.getByText("Nothing waiting for you")).toBeVisible();
    await expect.element(narrow.getByRole("button", { name: /Working\s*1/ })).toBeVisible();
    await expect
      .element(
        narrow
          .getByRole("list", { name: "Working mail" })
          .getByRole("link", { name: /Migrate schema/ }),
      )
      .toBeVisible();
    await expect
      .element(narrow.getByRole("button", { name: "Answered", exact: true }))
      .toBeVisible();

    await using desktop = await render(
      <RegistryContext.Provider value={harness.registry}>
        <SidebarProvider defaultOpen>
          <MailboxPage />
        </SidebarProvider>
      </RegistryContext.Provider>,
      { router: "/mailbox" },
    );

    expect(desktop.getByText("Mailbox empty").query()).toBeNull();
    await expect.element(desktop.getByText("Nothing waiting for you")).toBeVisible();
  });

  it("steps thread.next and thread.previous across top queue and Working, skipping collapsed Working rows", async () => {
    const waitingMail = mail(
      "00000000-0000-4000-8000-000000000046",
      "Approve staging",
      { state: "open" },
      { queuedAt: "2026-12-25T12:00:00.000Z" },
    );
    const workingNewer = mail(
      "00000000-0000-4000-8000-000000000047",
      "Deploy API",
      { state: "open", waitingOnAgent: "2026-12-25T12:10:00.000Z" },
      { queuedAt: "2026-12-25T11:40:00.000Z" },
    );
    const workingOlder = mail(
      "00000000-0000-4000-8000-000000000048",
      "Audit billing",
      { state: "open", waitingOnAgent: "2026-12-25T12:02:00.000Z" },
      { queuedAt: "2026-12-25T11:50:00.000Z" },
    );
    using harness = createMailboxHarness({
      mails: [workingOlder, waitingMail, workingNewer],
      counts: { open: 1, incoming: 0 },
      closedRevision: 0,
    });

    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider>
          <SidebarMailPane />
          <Outlet />
        </SidebarProvider>
      ),
    });
    const chatRoute = createRoute({
      getParentRoute: () => rootRoute,
      id: "_chat",
      component: () => <Outlet />,
    });
    const indexRoute = createRoute({
      getParentRoute: () => chatRoute,
      path: "/mailbox",
      component: () => <div />,
    });
    const mailRoute = createRoute({
      getParentRoute: () => chatRoute,
      path: "/mailbox/$mailId",
      component: () => <div />,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([chatRoute.addChildren([indexRoute, mailRoute])]),
      history: createMemoryHistory({ initialEntries: [`/mailbox/${waitingMail.id}`] }),
      disableGlobalCatchBoundary: true,
    });
    await router.load();

    await using screen = await render(
      <RegistryContext.Provider value={harness.registry}>
        <RouterProvider router={router} />
      </RegistryContext.Provider>,
      { router: false },
    );

    await expect.element(screen.getByRole("button", { name: /Working\s*2/ })).toBeVisible();
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
    const stepShortcut = (key: "[" | "]") =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          shiftKey: true,
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
        }),
      );

    await expect
      .element(screen.getByRole("link", { name: /Approve staging/ }))
      .toHaveAttribute("aria-current", "page");

    stepShortcut("]");
    await expect
      .element(screen.getByRole("link", { name: /Deploy API/ }))
      .toHaveAttribute("aria-current", "page");
    expect(router.state.location.pathname).toBe(`/mailbox/${workingNewer.id}`);

    stepShortcut("]");
    await expect
      .element(screen.getByRole("link", { name: /Audit billing/ }))
      .toHaveAttribute("aria-current", "page");
    expect(router.state.location.pathname).toBe(`/mailbox/${workingOlder.id}`);

    stepShortcut("[");
    await expect
      .element(screen.getByRole("link", { name: /Deploy API/ }))
      .toHaveAttribute("aria-current", "page");
    expect(router.state.location.pathname).toBe(`/mailbox/${workingNewer.id}`);

    stepShortcut("[");
    await expect
      .element(screen.getByRole("link", { name: /Approve staging/ }))
      .toHaveAttribute("aria-current", "page");
    expect(router.state.location.pathname).toBe(`/mailbox/${waitingMail.id}`);

    await userEvent.click(screen.getByRole("button", { name: /Working\s*2/ }));
    await expect
      .element(screen.getByRole("button", { name: /Working\s*2/ }))
      .toHaveAttribute("aria-expanded", "false");

    stepShortcut("]");
    expect(router.state.location.pathname).toBe(`/mailbox/${waitingMail.id}`);
  });
});

it("shows an open mail's amount when its text leaves the amount out", async () => {
  const summary = mail(
    "00000000-0000-4000-8000-000000000020",
    "Run the full evaluation?",
    { state: "open" },
    { kind: "money", amount: "$420" },
  );
  using harness = createMailboxHarness({ mails: [summary], counts: { open: 1, incoming: 0 } });

  await using screen = await render(
    <RegistryContext.Provider value={harness.registry}>
      <SidebarProvider>
        <OpenMail environmentId={environmentId} mailId={summary.id} queue={[summary]} />
      </SidebarProvider>
    </RegistryContext.Provider>,
    { router: "/mailbox" },
  );

  await expect.element(screen.getByText("Check the release notes.")).toBeVisible();
  await expect.element(screen.getByText(/ · \$420$/)).toBeVisible();
});
