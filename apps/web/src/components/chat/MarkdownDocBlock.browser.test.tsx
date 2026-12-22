import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { extractThreadDocFences } from "@t3tools/shared/docDiff";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import "../../index.css";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { captureAssistantTextSelection } from "~/lib/assistantTextSelection";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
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

  it("numbers a reply's doc cards alike while it streams and once it is done", async () => {
    const fence = (title: string) => `\`\`\`doc title="${title}"\nBody of ${title}.\n\`\`\``;
    const text = ["First:", fence("One"), "Second:", fence("Two"), "Third:", fence("Three")].join(
      "\n\n",
    );
    const message = (shown: string, isStreaming: boolean) => (
      <CurrentMessageIdContext value={MessageId.make("reply")}>
        <ChatMarkdown text={shown} cwd={undefined} streamingId="reply" isStreaming={isStreaming} />
      </CurrentMessageIdContext>
    );
    await using screen = await render(message("", true));
    const docKeys = () =>
      Array.from(screen.container.querySelectorAll("[data-doc-key]"), (card) =>
        card.getAttribute("data-doc-key"),
      );
    for (let end = 20; end < text.length; end += 20) {
      await screen.rerender(message(text.slice(0, end), true));
    }
    await screen.rerender(message(text, true));
    const streamed = docKeys();
    expect(new Set(streamed).size).toBe(3);

    await screen.rerender(message(text, false));
    expect(docKeys()).toEqual(streamed);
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

  it("avoids double spaces on pure deletions in both citations and clipboard", async () => {
    const md = [
      '```doc title="Note"',
      "<<<before",
      "We ship very fast today.",
      ">>>",
      "We ship fast today.",
      "```",
    ].join("\n");
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };
    await using screen = await render(
      <div data-assistant-citation-viewport="true" style={{ width: 720 }}>
        <AssistantCitationSource
          messageId={MessageId.make("msg-del-space")}
          threadRef={threadRef}
          itemKey="msg-del-space"
          request={null}
          listRef={{ current: null }}
        >
          <ChatMarkdown text={md} cwd={undefined} />
        </AssistantCitationSource>
      </div>,
    );

    const viewport = screen.container.querySelector<HTMLElement>(
      "[data-assistant-citation-viewport]",
    )!;
    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    const selection = window.getSelection()!;

    for (const modeName of ["Changes", "Redline"] as const) {
      const btn = [...card.querySelectorAll<HTMLButtonElement>(".doc-diff-seg button")].find(
        (el) => el.textContent === modeName,
      )!;
      await userEvent.click(btn);
      const para = card.querySelector<HTMLElement>(".doc-diff-body p")!;
      const range = document.createRange();
      range.selectNodeContents(para);
      selection.removeAllRanges();
      selection.addRange(range);

      const captured = captureAssistantTextSelection(viewport, selection);
      expect(captured).not.toBeNull();
      expect(captured!.selector.text).toBe("We ship fast today.");
      expect(captured!.selector.text).not.toContain("  ");

      const clipboard = chatMarkdownClipboardPayload(selection);
      expect(clipboard).not.toBeNull();
      expect(clipboard!.text).toBe("We ship fast today.");
      expect(clipboard!.text).not.toContain("  ");
      selection.removeAllRanges();
    }
  });

  it("excludes whole-deleted tables in Redline and strips reply/copy metadata from HTML clipboard", async () => {
    const md = [
      "Intro prose above the card.",
      "",
      '```doc title="Cleanup"',
      "<<<before",
      "First sentence stays.",
      "",
      "Removed secret paragraph.",
      "",
      "| Plan | Price |",
      "| --- | --- |",
      "| Legacy | $99 |",
      "",
      "Second paragraph stays.",
      ">>>",
      "First sentence stays.",
      "",
      "Second paragraph stays.",
      "```",
    ].join("\n");
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };
    await using screen = await render(
      <div data-assistant-citation-viewport="true" style={{ width: 720 }}>
        <AssistantCitationSource
          messageId={MessageId.make("msg-clip")}
          threadRef={threadRef}
          itemKey="msg-clip"
          request={null}
          listRef={{ current: null }}
        >
          <ChatMarkdown text={md} cwd={undefined} />
        </AssistantCitationSource>
      </div>,
    );

    const viewport = screen.container.querySelector<HTMLElement>(
      "[data-assistant-citation-viewport]",
    )!;
    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    const selection = window.getSelection()!;

    // 1. Partial selection from preceding prose into the doc card's first sentence does NOT copy the whole card.
    const introP = screen.container.querySelector<HTMLElement>(".chat-markdown > p")!;
    const docParas = [...card.querySelectorAll<HTMLElement>(".doc-diff-body p")];
    const firstDocPara = docParas.find((p) => p.textContent?.includes("First sentence stays."))!;
    const partialRange = document.createRange();
    partialRange.setStart(introP.firstChild!, 0);
    partialRange.setEnd(firstDocPara, firstDocPara.childNodes.length);
    selection.removeAllRanges();
    selection.addRange(partialRange);
    const partialClip = chatMarkdownClipboardPayload(selection);
    expect(partialClip).not.toBeNull();
    expect(partialClip!.text).toContain("Intro prose above the card.");
    expect(partialClip!.text).toContain("First sentence stays.");
    expect(partialClip!.text).not.toContain("Second paragraph stays.");
    selection.removeAllRanges();

    // 2. Selecting across removed paragraph + removed table in Redline excludes both from citation & both clipboard formats.
    const redlineBtn = [...card.querySelectorAll<HTMLButtonElement>(".doc-diff-seg button")].find(
      (btn) => btn.textContent === "Redline",
    )!;
    await userEvent.click(redlineBtn);

    const delTable = card.querySelector<HTMLElement>(".doc-diff-del-tbl");
    expect(delTable).not.toBeNull();
    expect(delTable!.getAttribute("data-citation-exclude")).toBe("true");

    const body = card.querySelector<HTMLElement>(".doc-diff-body")!;
    const bodyRange = document.createRange();
    bodyRange.selectNodeContents(body);
    selection.removeAllRanges();
    selection.addRange(bodyRange);

    const captured = captureAssistantTextSelection(viewport, selection);
    expect(captured).not.toBeNull();
    expect(captured!.selector.text).toContain("First sentence stays.");
    expect(captured!.selector.text).toContain("Second paragraph stays.");
    expect(captured!.selector.text).not.toContain("Removed secret paragraph.");
    expect(captured!.selector.text).not.toContain("Legacy");

    const clip = chatMarkdownClipboardPayload(selection);
    expect(clip).not.toBeNull();
    expect(clip!.text).not.toContain("Removed secret paragraph.");
    expect(clip!.text).not.toContain("Legacy");
    expect(clip!.html).not.toContain("Removed secret paragraph.");
    expect(clip!.html).not.toContain("data-doc-diff-reply-text");
    expect(clip!.html).not.toContain("data-markdown-copy");
    selection.removeAllRanges();
  });

  it("allows citing stacked table cells at narrow widths without duplicating cells at wide widths", async () => {
    const md = [
      '```doc title="Pricing"',
      "<<<before",
      "| Plan | Price |",
      "| --- | --- |",
      "| Pro | $20 |",
      ">>>",
      "| Plan | Price |",
      "| --- | --- |",
      "| Pro | $29 |",
      "```",
    ].join("\n");
    const threadRef = {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    };

    // Narrow 500px card: stacked cells are active and citable.
    await using narrowScreen = await render(
      <div data-assistant-citation-viewport="true" style={{ width: 500 }}>
        <AssistantCitationSource
          messageId={MessageId.make("msg-tbl-narrow")}
          threadRef={threadRef}
          itemKey="msg-tbl-narrow"
          request={null}
          listRef={{ current: null }}
        >
          <ChatMarkdown text={md} cwd={undefined} />
        </AssistantCitationSource>
      </div>,
    );
    const narrowViewport = narrowScreen.container.querySelector<HTMLElement>(
      "[data-assistant-citation-viewport]",
    )!;
    const narrowStack = await vi.waitFor(() => {
      const stack = narrowScreen.container.querySelector<HTMLElement>(".doc-diff-tbl-stack")!;
      expect(stack.hasAttribute("data-citation-exclude")).toBe(false);
      return stack;
    });
    const narrowWrap = narrowScreen.container.querySelector<HTMLElement>(".doc-diff-tbl-wrap")!;
    expect(narrowWrap.getAttribute("data-citation-exclude")).toBe("true");

    const valueNode = narrowStack.querySelector<HTMLElement>(".doc-diff-v")!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(valueNode);
    selection.removeAllRanges();
    selection.addRange(range);
    const cited = captureAssistantTextSelection(narrowViewport, selection);
    expect(cited).not.toBeNull();
    expect(cited!.selector.text).toBe("$29");
    selection.removeAllRanges();

    // Wide 720px card: stacked copy is excluded so copying the table emits "$29" once.
    await using wideScreen = await render(
      <div style={{ width: 720 }}>
        <ChatMarkdown text={md} cwd={undefined} />
      </div>,
    );
    const wideCard = wideScreen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;
    const wideBody = wideCard.querySelector<HTMLElement>(".doc-diff-body")!;
    const wideRange = document.createRange();
    wideRange.selectNodeContents(wideBody);
    selection.removeAllRanges();
    selection.addRange(wideRange);
    const wideClip = chatMarkdownClipboardPayload(selection);
    expect(wideClip).not.toBeNull();
    expect(wideClip!.text.match(/\$29/g)).toHaveLength(1);
    selection.removeAllRanges();
  });

  it("renumbers surviving ordered list items and targets rewrite stubs and whole-deleted list items on swipe", async () => {
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, swipeReplyTarget: "section" });
    onTestFinished(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
    const onReply = vi.fn();

    const md = [
      '```doc title="Checklist"',
      "<<<before",
      "## Release Window",
      "",
      "Scheduled downtime alert: We are shutting down the API cluster on Saturday, Dec 12 at 11:00 PM ET for mandatory database migration work. All requests will fail with 503 errors for roughly 45 minutes.",
      "",
      "## Steps",
      "",
      "1. Alpha step",
      "2. Beta removed step",
      "3. Gamma step",
      "",
      "- Legacy item one",
      "- Legacy item two",
      ">>>",
      "## Release Window",
      "",
      "Scheduled maintenance: We'll pause API traffic on Sunday, Dec 13 at 2:00 AM ET for a routine database upgrade. Requests will briefly pause for about 20 minutes.",
      "",
      "## Steps",
      "",
      "1. Alpha step",
      "2. Gamma step",
      "```",
    ].join("\n");

    await using screen = await render(
      <div data-testid="viewport" style={{ width: 700, height: 600, overflow: "auto" }}>
        <div data-message-id="msg-ol" data-message-role="assistant">
          <div data-swipe-reply-surface="true">
            <ChatMarkdown text={md} cwd={undefined} />
          </div>
        </div>
      </div>,
    );
    const viewport = screen.container.querySelector<HTMLElement>('[data-testid="viewport"]')!;
    await using _swipe = await render(<MessageSwipeReply viewport={viewport} onReply={onReply} />);

    const card = screen.container.querySelector<HTMLElement>("[data-doc-diff='true']")!;

    // Ordered list surviving item "Gamma step" has value=2 (not 3).
    const gammaLi = [...card.querySelectorAll<HTMLLIElement>("ol li")].find((li) =>
      li.textContent?.includes("Gamma step"),
    );
    expect(gammaLi).toBeDefined();
    expect(gammaLi!.value).toBe(2);

    // Swiping the rewrite's struck stub targets the stub itself with oldText, not the revised paragraph.
    const rewriteStub = card.querySelector<HTMLElement>(
      '.doc-diff-rw > .doc-diff-stub[data-doc-diff-block="true"]',
    );
    expect(rewriteStub).not.toBeNull();
    using _timers = fakeTimers();
    await act(() => {
      for (let i = 0; i < 8; i++) {
        rewriteStub!.dispatchEvent(
          new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }),
        );
      }
    });
    await act(() => {
      vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
    });
    expect(onReply).toHaveBeenCalledTimes(1);
    const swipedStub = onReply.mock.calls[0]?.[1] as HTMLElement;
    expect(swipedStub).toBe(rewriteStub);
    expect(swipedStub.dataset.docDiffReplyText).toContain("Saturday, Dec 12 at 11:00 PM");

    // In Redline, swiping an item in a whole-deleted list targets that item with its own reply text.
    const redlineBtn = [...card.querySelectorAll<HTMLButtonElement>(".doc-diff-seg button")].find(
      (btn) => btn.textContent === "Redline",
    )!;
    await userEvent.click(redlineBtn);

    const deletedListItem = [...card.querySelectorAll<HTMLLIElement>(".doc-diff-rm ul li")].find(
      (li) => li.textContent?.includes("Legacy item two"),
    );
    expect(deletedListItem).toBeDefined();
    await act(() => {
      vi.advanceTimersByTime(500);
    });
    await act(() => {
      for (let i = 0; i < 8; i++) {
        deletedListItem!.dispatchEvent(
          new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }),
        );
      }
    });
    await act(() => {
      vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
    });
    expect(onReply).toHaveBeenCalledTimes(2);
    const swipedDelLi = onReply.mock.calls[1]?.[1] as HTMLElement;
    expect(swipedDelLi).toBe(deletedListItem);
    expect(swipedDelLi.dataset.docDiffReplyText).toBe("Legacy item two");
  });
});
