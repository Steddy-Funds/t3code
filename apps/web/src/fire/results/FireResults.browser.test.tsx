import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  type FireDelivery,
  FireDeliveryId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import {
  clearThreadMessageJump,
  pendingThreadMessageJump,
} from "~/components/chat/threadMessageJump";
import { ToastProvider } from "~/components/ui/toast";
import { selectActiveRightPanelSurface, useRightPanelStore } from "~/rightPanelStore";
import { environmentPresentations } from "~/state/presentation";
import { environmentThreadShells } from "~/state/threads";
import { makeThreadFixture } from "~/test-fixtures";
import { FireAttentionRow } from "../list/FireAttentionRow";
import { FiredMessagesDialog } from "../list/FiredMessagesList";
import { openFiredMessagesList } from "../list";
import { FIRE_TYPING_GRACE_MS, hasTextCaret } from "./activity";
import { FireResults } from "./FireResults";
import { fireMove } from "./MoveFire";

const environmentId = EnvironmentId.make("studio");
const panel = { environmentId, threadId: ThreadId.make("release") };
const at = "2026-12-26T15:00:00.000Z";
const candidate = { environmentId, threadId: ThreadId.make("holiday"), title: "Holiday hours" };
const copy = {
  environmentId,
  threadId: ThreadId.make("photo"),
  messageId: MessageId.make("copy"),
  title: "Photo upload",
};
const delivery: FireDelivery = {
  id: FireDeliveryId.make("forward"),
  state: "sent",
  started: false,
  to: copy,
  at,
  candidates: [candidate],
};

function fixture(id: string, deliveries: readonly FireDelivery[], local = true, allowMove = true) {
  const key = "t3:fire:origin-threads";
  vi.setSystemTime(at);
  if (local) localStorage.setItem(key, JSON.stringify({ [id]: Date.parse(at) }));
  const shell = makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    title: "Keep the last album",
  });
  const thread = {
    ...shell,
    source: { ...shell.source, fired: { messageId: MessageId.make(id), firedAt: at, deliveries } },
  };
  const registry = AtomRegistry.make({
    initialValues: [
      [environmentThreadShells.navigationThreadShellsAtom, [thread]],
      [
        environmentPresentations.serverConfigsAtom,
        new Map([
          [
            environmentId,
            { environment: { capabilities: { fire: true } } } as unknown as EnvironmentServerConfig,
          ],
        ]),
      ],
      [fireMove.permissionAtom(environmentId), allowMove],
    ],
  });
  const release = registry.mount(fireMove.permissionAtom(environmentId));
  const root = createRootRoute({
    component: () => (
      <RegistryContext value={registry}>
        <ToastProvider>
          <textarea aria-label="Draft" />
          <FireResults />
          <FireAttentionRow />
          <FiredMessagesDialog />
        </ToastProvider>
      </RegistryContext>
    ),
  });
  const route = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: ["/studio/release"] }),
    disableGlobalCatchBoundary: true,
  });
  return {
    router,
    ui: <RouterProvider router={router} />,
    [Symbol.dispose]: () => {
      vi.useRealTimers();
      localStorage.removeItem(key);
      localStorage.removeItem("t3:fire:shown-deliveries");
      clearThreadMessageJump();
      useRightPanelStore.setState({ byThreadKey: {} });
      release();
      registry.dispose();
    },
  };
}

it.each([false, true])(
  "offers the same move on an existing or new delivery (started=%s)",
  async (started) => {
    using _focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    using app = fixture("move-" + started, [
      {
        ...delivery,
        started,
        candidates: [
          candidate,
          { ...candidate, threadId: ThreadId.make("files"), title: "Import checker" },
          { ...candidate, title: "Third choice" },
        ],
      },
    ]);
    await using screen = await render(app.ui, { router: false });
    await expect
      .element(page.getByText(started ? "Started Photo upload" : "Added to Photo upload"))
      .toBeInTheDocument();
    await expect.element(page.getByText("Move to")).toBeInTheDocument();
    await expect.element(page.getByText("Import checker")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Third choice");
    await expect.element(page.getByRole("button", { name: "Holiday hours" })).toBeEnabled();
    expect(screen.container.querySelector("textarea")).toBeTruthy();
    expect(app.router.state.location.pathname).toBe("/studio/release");
  },
);

it("describes the replacement of a moved delivery without repeating its former notice", async () => {
  using _focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using app = fixture("replaced", [
    { ...delivery, state: "moved", id: FireDeliveryId.make("old"), movedTo: delivery.id },
    { ...delivery, candidates: [] },
  ]);
  await using screen = await render(app.ui, { router: false });
  await expect.element(page.getByText("Moved to Photo upload")).toBeInTheDocument();
  expect(screen.container.querySelector('[data-sidebar-row="fire:attention"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Added to Photo upload");
});

it("holds a failure while away and opens its origin instead of the failed destination", async () => {
  using focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using app = fixture("failure", [{ ...delivery, state: "failed", show: "main" }]);
  await using screen = await render(app.ui, { router: false });
  expect(screen.container.textContent).toContain("1 stuck");
  expect(document.body.textContent).not.toContain("Not delivered to Photo upload");
  focused.mockReturnValue(true);
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(page.getByText("Not delivered to Photo upload")).toBeInTheDocument();
  await page.getByRole("button", { name: "Open", exact: true }).click();
  await expect.poll(() => app.router.state.location.pathname).toBe("/studio/failure");
});

it("defers main until typing stops and offers Back without raising a window", async () => {
  using focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using raise = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  using app = fixture("main", [{ ...delivery, show: "main" }]);
  await using screen = await render(app.ui, { router: false });
  const editor = screen.container.querySelector("textarea")!;
  editor.value = "Still typing";
  editor.focus();
  focused.mockReturnValue(true);
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(page.getByText("Added to Photo upload")).toBeInTheDocument();
  expect(document.activeElement).toBe(editor);
  expect(app.router.state.location.pathname).toBe("/studio/release");
  editor.value = "";
  await act(() => {
    editor.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await expect.element(page.getByText("Opened Photo upload")).toBeInTheDocument();
  expect(app.router.state.location.pathname).toBe("/studio/photo");
  expect(document.activeElement).toBe(editor);
  expect(raise).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect.poll(() => app.router.state.location.pathname).toBe("/studio/release");
});

it("opens beside only after a full 1.5 seconds without a key and leaves the caret in place", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  using focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using app = fixture("beside", [{ ...delivery, show: "beside" }]);
  await using screen = await render(app.ui, { router: false });
  const editor = screen.container.querySelector("textarea")!;
  editor.focus();
  using _timers = fakeTimers();
  focused.mockReturnValue(true);
  await act(() => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
  });
  const tab = () => selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panel);
  await act(() => {
    vi.advanceTimersByTime(FIRE_TYPING_GRACE_MS - 1);
  });
  expect(tab()).toBeNull();
  await act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(tab()).toMatchObject({ kind: "thread", environmentId, threadId: copy.threadId });
  expect(app.router.state.location.pathname).toBe("/studio/release");
  expect(document.activeElement).toBe(editor);
});

it("offers Open without covering the chat with a modal sheet on narrow screens", async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(900, 700);
  await using _viewport = { [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight) };
  using focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using app = fixture("narrow", [{ ...delivery, show: "beside" }]);
  await using screen = await render(app.ui, { router: false });
  const editor = screen.container.querySelector("textarea")!;
  editor.focus();
  focused.mockReturnValue(true);
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(page.getByRole("button", { name: "Open", exact: true })).toBeInTheDocument();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panel),
  ).toBeNull();
  expect(document.activeElement).toBe(editor);
});

it("holds a requested panel while typing without hiding a later delivery failure", async () => {
  using focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using app = fixture("two", [
    { ...delivery, show: "beside" },
    {
      ...delivery,
      state: "failed",
      id: FireDeliveryId.make("later"),
      to: { ...candidate, messageId: MessageId.make("later") },
      at: "2026-12-26T15:00:01.000Z",
    },
  ]);
  await using screen = await render(app.ui, { router: false });
  const editor = screen.container.querySelector("textarea")!;
  editor.value = "Unfinished";
  editor.focus();
  focused.mockReturnValue(true);
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await expect.element(page.getByText("Added to Photo upload")).toBeInTheDocument();
  await expect.element(page.getByText("Not delivered to Holiday hours")).toBeInTheDocument();
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panel),
  ).toBeNull();
  expect(document.activeElement).toBe(editor);
});

it("does not replay a main switch already claimed by a different window", async () => {
  using focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  using app = fixture("second-window", [{ ...delivery, show: "main" }]);
  await using screen = await render(app.ui, { router: false });
  const key = JSON.stringify([environmentId, "second-window", delivery.id, delivery.state]);
  localStorage.setItem("t3:fire:shown-deliveries", JSON.stringify({ [key]: Date.parse(at) }));
  focused.mockReturnValue(true);
  await act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(screen.container.querySelector("textarea")).toBeTruthy();
  expect(document.body.textContent).not.toContain("Photo upload");
  expect(app.router.state.location.pathname).toBe("/studio/release");
});

it("recognizes a nonempty rich-text caret, including whitespace", () => {
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  editor.innerHTML = "<p><br></p>";
  expect(hasTextCaret(editor)).toBe(false);
  editor.textContent = " ";
  expect(hasTextCaret(editor)).toBe(true);
});

it("makes another client's delivery searchable in the list without opening it or notifying", async () => {
  using _focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using app = fixture("other", [{ ...delivery, show: "main" }], false);
  await using screen = await render(app.ui, { router: false });
  expect(document.body.textContent).not.toContain("Photo upload");
  expect(screen.container.textContent).not.toContain("waiting");
  await act(() => openFiredMessagesList());
  expect(document.body.textContent).toContain("Keep the last album");
  await page.getByRole("button", { name: "Move to", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Holiday hours" })).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Holiday hours" })).toBeEnabled();
  await page.getByRole("button", { name: "Move to", exact: true }).click();
  await page.getByRole("button", { name: /Keep the last album/ }).click();
  await expect.poll(() => app.router.state.location.pathname).toBe("/studio/photo");
  expect(pendingThreadMessageJump(scopedThreadKey(copy))?.messageId).toBe(copy.messageId);
});

it("hides Move to when the user lacks fire.move permission", async () => {
  using _focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using app = fixture("no-move", [delivery], true, false);
  await using screen = await render(app.ui, { router: false });
  await expect.element(page.getByText("Added to Photo upload")).toBeInTheDocument();
  expect(document.body.textContent).not.toContain("Move to");
  expect(document.body.textContent).not.toContain("Holiday hours");
  await act(() => openFiredMessagesList());
  await expect.element(page.getByText("Keep the last album")).toBeInTheDocument();
  expect(screen.container.querySelector('[aria-label="Move to"]')).toBeNull();
  expect(document.querySelector('[aria-label="Move to"]')).toBeNull();
});
