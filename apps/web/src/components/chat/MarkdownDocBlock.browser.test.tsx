import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { extractThreadDocFences } from "@t3tools/shared/docDiff";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import "../../index.css";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { captureAssistantTextSelection } from "~/lib/assistantTextSelection";
import { chatMarkdownClipboardPayload } from "~/markdown-clipboard";
import ChatMarkdown from "../ChatMarkdown";
import { AssistantCitationSource } from "./AssistantCitationSource";
import { MessageSwipeReply } from "./MessageSwipeReply";
import { SWIPE_REPLY_RELEASE_IDLE_MS } from "./messageSwipeReply.logic";
import {
  CurrentMessageIdContext,
  ThreadDocContext,
  type DocUnitReplyInput,
} from "./threadDocContext";

const DOC_BEFORE = [
  "## Refund Eligibility",
  "",
  "Customers may request a full refund within 14 calendar days of purchase. Requests after the window are reviewed manually.",
  "",
  "### Billing Contacts",
  "",
  "All billing inquiries go to billing@example.com during business hours.",
  "",
  "### Covered Cases",
  "",
  "- Duplicate charges are refunded within 48 hours.",
  "- Wire transfer refunds incur a $25 fee.",
  "- Accounts suspended for violations are not eligible.",
].join("\n");

const DOC_AFTER = [
  "## Refund & Credit Eligibility",
  "",
  "Customers may request a full refund within **30 calendar days** of purchase. Requests after the window are eligible for prorated credit.",
  "",
  "### Billing Contacts",
  "",
  "All billing inquiries go to billing@example.com during business hours.",
  "",
  "### Covered Cases",
  "",
  "- Duplicate charges are refunded within 24 hours.",
  "- Annual plans receive a prorated credit.",
  "- Accounts suspended for violations are not eligible.",
].join("\n");

const INLINE_DOC_MARKDOWN = [
  "Updated the refund policy:",
  "",
  '```doc title="Refund Policy.md"',
  "<<<before",
  DOC_BEFORE,
  ">>>",
  DOC_AFTER,
  "```",
].join("\n");

describe("MarkdownDocBlock", () => {
  it("renders Changes, Redline, and Clean views, expands folds/stubs, and navigates changes with the Was popover", async () => {
    const onReplyToDocUnit = vi.fn((_input: DocUnitReplyInput) => {});
    await using screen = await render(
      <div style={{ width: 720 }}>
        <ThreadDocContext
          value={{
            entries: [],
            onJumpToDoc: vi.fn(),
            onReplyToDocUnit,
          }}
        >
          <CurrentMessageIdContext value="msg-1">
            <ChatMarkdown text={INLINE_DOC_MARKDOWN} cwd={undefined} />
          </CurrentMessageIdContext>
        </ThreadDocContext>
      </div>,
    );

    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']");
    expect(card).not.toBeNull();
    expect(card!.dataset.docMode).toBe("changes");
    expect(card!.textContent).toContain("Refund Policy.md");

    // Unchanged "Billing Contacts" section starts folded to its heading row.
    expect(card!.textContent).toContain("Billing Contacts");
    expect(card!.textContent).not.toContain("billing@example.com");

    // Clicking the folded heading expands the unchanged section.
    const foldButton = [...card!.querySelectorAll<HTMLElement>('[role="button"]')].find((el) =>
      el.textContent?.includes("Billing Contacts"),
    );
    expect(foldButton).toBeDefined();
    await userEvent.click(foldButton!);
    expect(card!.textContent).toContain("billing@example.com");

    // Clicking Next focuses the first inline change and opens the Was popover.
    const nextButton = card!.querySelector<HTMLButtonElement>('button[aria-label="Next change"]');
    expect(nextButton).not.toBeNull();
    await userEvent.click(nextButton!);

    const popover = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-doc-diff-popover="true"]');
      expect(el).not.toBeNull();
      return el!;
    });

    // Clicking Reply inside the Was popover forwards the change unit for reply/citation.
    const replyButton = popover.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply about this change"]',
    );
    expect(replyButton).not.toBeNull();
    await userEvent.click(replyButton!);
    expect(onReplyToDocUnit).toHaveBeenCalledTimes(1);
    expect(onReplyToDocUnit.mock.calls[0]?.[0]).toMatchObject({
      messageId: "msg-1",
      docTitle: "Refund Policy.md",
    });

    // Removed bullet starts as a clickable stub in Changes view.
    const stub = card!.querySelector<HTMLElement>(".doc-diff-stub");
    expect(stub).not.toBeNull();
    expect(stub!.classList.contains("doc-diff-open")).toBe(false);
    await userEvent.click(stub!);
    expect(stub!.classList.contains("doc-diff-open")).toBe(true);

    // Switching to Redline renders inline <del> tags; Clean expands everything with no diff chrome.
    const redlineBtn = [...card!.querySelectorAll<HTMLButtonElement>(".doc-diff-seg button")].find(
      (btn) => btn.textContent === "Redline",
    );
    await userEvent.click(redlineBtn!);
    expect(card!.dataset.docMode).toBe("redline");
    expect(card!.querySelectorAll("del.doc-diff-del").length).toBeGreaterThan(0);

    const cleanBtn = [...card!.querySelectorAll<HTMLButtonElement>(".doc-diff-seg button")].find(
      (btn) => btn.textContent === "Clean",
    );
    await userEvent.click(cleanBtn!);
    expect(card!.dataset.docMode).toBe("clean");
    expect(card!.querySelectorAll("del.doc-diff-del")).toHaveLength(0);
    expect(card!.textContent).toContain("billing@example.com");
  });

  it("switches to the dropdown mode menu at narrow widths", async () => {
    await using screen = await render(
      <div style={{ width: 360 }}>
        <ChatMarkdown text={INLINE_DOC_MARKDOWN} cwd={undefined} />
      </div>,
    );

    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    const dropdownTrigger = card.querySelector<HTMLButtonElement>(".doc-diff-dd-btn")!;
    expect(getComputedStyle(card.querySelector(".doc-diff-seg")!).display).toBe("none");
    expect(getComputedStyle(card.querySelector(".doc-diff-dd")!).display).toBe("block");

    await userEvent.click(dropdownTrigger);
    const redlineItem = await vi.waitFor(() => {
      const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
        (el) => el.textContent?.includes("Redline"),
      );
      expect(item).toBeDefined();
      return item!;
    });
    await userEvent.click(redlineItem);
    expect(card.dataset.docMode).toBe("redline");
  });

  it("excludes headers, deletions, and stubs from text selections, citations, and clipboard copy", async () => {
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };
    await using screen = await render(
      <div data-assistant-citation-viewport="true" style={{ width: 720 }}>
        <AssistantCitationSource
          messageId={MessageId.make("msg-1")}
          threadRef={threadRef}
          itemKey="msg-1"
          request={null}
          listRef={{ current: null }}
        >
          <ChatMarkdown text={INLINE_DOC_MARKDOWN} cwd={undefined} />
        </AssistantCitationSource>
      </div>,
    );

    const viewport = screen.container.querySelector<HTMLElement>(
      "[data-assistant-citation-viewport]",
    )!;
    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    // Switch to Redline so inline <del> nodes are present in the DOM.
    const redlineBtn = [...card.querySelectorAll<HTMLButtonElement>(".doc-diff-seg button")].find(
      (btn) => btn.textContent === "Redline",
    )!;
    await userEvent.click(redlineBtn);

    const introParagraph = card.querySelector<HTMLElement>(".doc-diff-body p")!;
    expect(introParagraph.querySelector("del.doc-diff-del")).not.toBeNull();

    const range = document.createRange();
    range.selectNodeContents(introParagraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    const captured = captureAssistantTextSelection(viewport, selection);
    expect(captured).not.toBeNull();
    expect(captured!.selector.text).toContain("30 calendar days");
    expect(captured!.selector.text).not.toContain("14");
    expect(captured!.selector.text).not.toContain("Refund Policy.md");

    const clipboard = chatMarkdownClipboardPayload(selection);
    expect(clipboard).not.toBeNull();
    expect(clipboard!.text).toContain("within **30** **calendar days** of purchase.");
    expect(clipboard!.text).toContain("are eligible for prorated credit.");
    expect(clipboard!.text).not.toContain("  ");
    expect(clipboard!.text).not.toContain("14");
    selection.removeAllRanges();
  });

  it("resolves multi-turn base=v2 references and jumps to the base version on click", async () => {
    const v2Message = [
      "Here is v2:",
      '```doc title="Launch Post" version=v2',
      "Available today for Pro and Enterprise workspaces.",
      "```",
    ].join("\n");
    const v3Message = [
      "Tightened v3:",
      '```doc title="Launch Post" version=v3 base=v2',
      "Available today across all workspaces.",
      "```",
    ].join("\n");

    const entries = extractThreadDocFences([
      { id: "m1", text: v2Message },
      { id: "m2", text: v3Message },
    ]);
    const onJumpToDoc = vi.fn();

    await using screen = await render(
      <ThreadDocContext value={{ entries, onJumpToDoc }}>
        <CurrentMessageIdContext value="m2">
          <ChatMarkdown text={v3Message} cwd={undefined} />
        </CurrentMessageIdContext>
      </ThreadDocContext>,
    );

    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    expect(card.textContent).toContain("v2");
    expect(card.textContent).toContain("v3");
    expect(card.querySelectorAll("[data-doc-unit]").length).toBeGreaterThan(0);

    const jumpButton = card.querySelector<HTMLButtonElement>(".doc-diff-ver-btn");
    expect(jumpButton).not.toBeNull();
    await userEvent.click(jumpButton!);
    expect(onJumpToDoc).toHaveBeenCalledWith("m1", "m1:doc:0");
  });

  it("disables Copy while streaming and holds back unchanged prefixes", async () => {
    const partialStream = [
      '```doc title="Refund Policy.md"',
      "<<<before",
      DOC_BEFORE,
      ">>>",
      "## Refund & Credit Eligibility",
      "",
      "### Billing Contacts",
      "",
      "All billing inquiries go to",
    ].join("\n");

    await using screen = await render(
      <ChatMarkdown text={partialStream} cwd={undefined} isStreaming />,
    );

    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    const copyButton = card.querySelector<HTMLButtonElement>(".doc-diff-copy button")!;
    expect(copyButton.disabled).toBe(true);
    // Partial prefix matching the original "Billing Contacts" paragraph is held back.
    expect(card.textContent).not.toContain("All billing inquiries go to");
  });

  it("supports two-finger swipe-to-reply on individual blocks, bullets, and removed stubs inside a doc diff", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, swipeReplyTarget: "section" });
    onTestFinished(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
    const onReply = vi.fn();
    await using screen = await render(
      <div data-testid="viewport" style={{ width: 700, height: 600, overflow: "auto" }}>
        <div data-message-id="msg-doc" data-message-role="assistant">
          <div data-swipe-reply-surface="true">
            <ChatMarkdown text={INLINE_DOC_MARKDOWN} cwd={undefined} />
          </div>
        </div>
      </div>,
    );

    const viewport = screen.container.querySelector<HTMLElement>('[data-testid="viewport"]')!;
    await using _swipe = await render(<MessageSwipeReply viewport={viewport} onReply={onReply} />);

    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    const removedBullet = card.querySelector<HTMLElement>("li.doc-diff-stub")!;
    const changedBullet = card.querySelector<HTMLElement>("li.doc-diff-chg:not(.doc-diff-stub)")!;
    expect(removedBullet).not.toBeNull();
    expect(changedBullet).not.toBeNull();

    using _timers = fakeTimers();
    // Swipe right on the changed bullet: targets that specific <li>, not the whole card.
    await act(() => {
      for (let i = 0; i < 8; i++) {
        changedBullet.dispatchEvent(
          new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }),
        );
      }
    });
    await act(() => {
      vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
    });

    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply.mock.calls[0]?.[0]).toBe("msg-doc");
    expect(onReply.mock.calls[0]?.[1]).toBe(changedBullet);

    // Cooldown before swiping the removed bullet stub.
    await act(() => {
      vi.advanceTimersByTime(500);
    });

    await act(() => {
      for (let i = 0; i < 8; i++) {
        removedBullet.dispatchEvent(
          new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }),
        );
      }
    });
    await act(() => {
      vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
    });

    expect(onReply).toHaveBeenCalledTimes(2);
    const swipedRemoved = onReply.mock.calls[1]?.[1] as HTMLElement;
    expect(swipedRemoved).toBe(removedBullet);
    expect(swipedRemoved.dataset.docDiffReplyText).toContain(
      "Wire transfer refunds incur a $25 fee.",
    );
  });
});
