import { EnvironmentId, readView, ThreadId, ViewContextRecord } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxStateAtom } from "~/state/mailbox";
import { environmentThreadShells } from "~/state/threads";
import { environmentId, mail } from "~/components/mailbox/mailbox.browser.testkit";
import { render } from "../../../test/render";
import { dispatchCommandPalette } from "~/commandPaletteStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { observeFireView, takeView, viewBeforePalette } from "./index";

const isView = Schema.is(ViewContextRecord);

it("freezes the visible rows, focus, last clicked link and panels before the palette can move them", async () => {
  const ref = { environmentId: EnvironmentId.make("desk"), threadId: ThreadId.make("primary") };
  const stop = observeFireView({
    state: { matches: [{ params: ref }], location: { pathname: "/desk/primary" } },
  });
  using _cleanup = {
    [Symbol.dispose]: () => {
      stop();
      dispatchCommandPalette({ _tag: "SetOpen", open: false });
      useRightPanelStore.getState().removeThread(ref);
      useTerminalUiStateStore.getState().setTerminalOpen(ref, false);
    },
  };
  useRightPanelStore.getState().open(ref, "diff");
  useTerminalUiStateStore.getState().setTerminalOpen(ref, true);
  await using screen = await render(
    <div>
      <div data-thread-find-key="desk:primary">
        <div className="messages-timeline-scroll" style={{ height: 80, overflowY: "auto" }}>
          <div data-message-id="a" style={{ height: 80 }}>
            Before
          </div>
          <div data-message-id="b" style={{ height: 80 }}>
            <div data-thread-find-text>Two things are open for 2.4</div>
            <a
              href="https://example.com/recipes/photo-limits"
              onClick={(event) => event.preventDefault()}
            >
              limits
            </a>
          </div>
          <div data-message-id="c" style={{ height: 80 }}>
            After
          </div>
        </div>
      </div>
      <div data-workspace-area="composer">
        <textarea />
      </div>
      <button data-terminal-owner="drawer">Term</button>
      <button data-workspace-area="panel">Diff</button>
      <div data-slot="scroll-area-viewport" style={{ height: 25, overflowY: "auto" }}>
        <div data-thread-item="desk:other" style={{ height: 25 }}>
          Import checker
        </div>
        <div data-thread-item="desk:outside" style={{ height: 25 }}>
          Below the fold
        </div>
      </div>
    </div>,
  );
  const scroller = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
  scroller.scrollTop = 80;
  screen.container.querySelector("a")!.click();
  screen.container.querySelector("textarea")!.focus();
  appAtomRegistry.ensureNode(environmentThreadShells.threadShellAtom(ref)).setInitialValue({
    id: ref.threadId,
    environmentId: ref.environmentId,
    title: "Release captain",
  } as EnvironmentThreadShell);
  dispatchCommandPalette({ _tag: "SetOpen", open: true });
  scroller.scrollTop = 160;
  screen.container.querySelector<HTMLElement>("[data-terminal-owner]")!.focus();
  const view = viewBeforePalette();
  expect(isView(view)).toBe(true);
  expect(readView(view.payload)).toMatchObject({
    thread: {
      ...ref,
      title: "Release captain",
      startsWith: "Two things are open for 2.4",
      messageIds: ["b"],
      atEnd: false,
    },
    threadsInView: [
      { where: "main", ...ref },
      { where: "sidebar", threadId: "other" },
    ],
    focus: "composer",
    side: { showing: "Diff", focused: false, fullScreen: false },
    terminal: { focused: false },
    lastLink: { url: "https://example.com/recipes/photo-limits", in: ref },
    mail: null,
  });
  expect(readView(takeView(false).payload)).toMatchObject({
    thread: { messageIds: ["c"], atEnd: true },
    inFront: false,
    focus: "terminal",
    terminal: { focused: true },
  });
  useRightPanelStore.getState().setMaximized(ref, true);
  screen.container.querySelector<HTMLElement>('[data-workspace-area="panel"]')!.focus();
  expect(readView(takeView().payload).side).toEqual({
    focused: true,
    fullScreen: true,
    showing: "Diff",
  });
});

it("uses the open mail and its origin rather than treating a mail comment as a timeline row", () => {
  const id = "7a9851c6-2855-406e-809b-a1fc02e35bcd";
  const item = mail(id, "Which photos should stay full size?", { state: "open" });
  appAtomRegistry.ensureNode(mailboxStateAtom).setInitialValue({
    state: "ready",
    environmentId,
    name: "desk",
    away: null,
    view: {
      now: item.sentAt,
      mails: [item],
      icons: {},
      counts: { open: 1, incoming: 0 },
      closedRevision: 0,
      stuck: [],
    },
  });
  const stop = observeFireView({
    state: { matches: [{ params: { mailId: id } }], location: { pathname: `/mailbox/${id}` } },
  });
  using _cleanup = { [Symbol.dispose]: stop };
  expect(readView(takeView().payload)).toMatchObject({
    page: "mailbox",
    mail: {
      mailId: id,
      title: "Which photos should stay full size?",
      from: { environmentId, threadId: "thread:1", title: "release-bot" },
    },
    thread: null,
    side: null,
    terminal: null,
    lastLink: null,
  });
});

it("captures an empty loaded server thread instead of treating it as unknown", async () => {
  const ref = { environmentId: EnvironmentId.make("desk"), threadId: ThreadId.make("empty-one") };
  const stop = observeFireView({
    state: { matches: [{ params: ref }], location: { pathname: "/desk/empty-one" } },
  });
  using _cleanup = { [Symbol.dispose]: stop };
  await using _screen = await render(
    <div data-timeline-empty="desk:empty-one">No messages yet</div>,
  );
  appAtomRegistry.ensureNode(environmentThreadShells.threadShellAtom(ref)).setInitialValue({
    id: ref.threadId,
    environmentId: ref.environmentId,
    title: "Fresh thread",
  } as EnvironmentThreadShell);
  expect(readView(takeView().payload).thread).toEqual({
    ...ref,
    title: "Fresh thread",
    atEnd: true,
    messageIds: [],
    startsWith: "",
  });
});
