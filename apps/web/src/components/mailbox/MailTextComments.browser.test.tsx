import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { linkMailFiles } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import { markdownTableQuotesMatch } from "@t3tools/client-runtime/state/mailTextComments";
import {
  EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  type MailComment,
  MailFile,
  MailId,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  mailReplyProblem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ComponentProps, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { assetEnvironment } from "~/state/assets";
import { environmentSession } from "~/state/session";

import { act, fakeTimers, render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import {
  SWIPE_REPLY_COOLDOWN_MS,
  SWIPE_REPLY_RELEASE_IDLE_MS,
} from "../chat/messageSwipeReply.logic";
import { mailFileRenderer } from "./documents/MailDocuments";
import { MailCommentStrip } from "./MailCommentStrip";
import { MailPinsProvider } from "./MailPins";
import { MailText } from "./MailText";
import {
  MailCommentableText,
  MailTextCommentsProvider,
  MailTextCommentViewport,
} from "./MailTextComments";

const environmentId = EnvironmentId.make("mail-env");
const mailId = MailId.make("3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f");
const docHash = MailFile.fields.sha256.make("b".repeat(64));

const MESSAGE_MARKDOWN = [
  "## 1. Context & Failure Mode",
  "",
  "Batch webhook bursts saturated `jobs_pending` with lock contention on `SELECT ... FOR UPDATE SKIP LOCKED`.",
  "",
  "## 2. Benchmark Comparison",
  "",
  "Each candidate ran against a replayed 2-hour trace:",
  "",
  "| Strategy | P99 enqueue | Rebalance |",
  "| --- | ---: | --- |",
  "| **Hash by tenant** | 11 ms | Zero downtime |",
  "| **Range by region** | 14 ms | Manual split |",
  "| **Keep single queue** | 184 ms | None |",
  "",
  "## 3. Dual-Write Rollout Checklist",
  "",
  "- Verify shadow-consumer parity",
  "- Run 45-minute live backfill",
].join("\n");

const DOC_MARKDOWN = [
  "## Rollout Plan",
  "",
  "Start dual-write behind a tenant feature flag before draining old queues.",
].join("\n");

const messages = [
  {
    id: "agent-1",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: MESSAGE_MARKDOWN,
    files: [
      {
        sha256: docHash,
        name: "partitioning.md",
        mimeType: "text/markdown",
        bytes: 120,
        state: "here",
      },
    ],
  },
] as unknown as ReadonlyArray<MailMessageView>;

const initialReply: MailReply = {
  text: "",
  answers: {},
  comments: [
    {
      id: "pin-existing",
      seq: 1,
      text: "Existing pin",
      on: { what: "picture", file: "partitioning.md", x: 0.3, y: 0.3, pin: 1 },
    },
  ],
  files: [],
};

function MailSurface({
  messageText = MESSAGE_MARKDOWN,
  docText = DOC_MARKDOWN,
  surfaceMessages = messages,
  startReply = initialReply,
  showStrip = false,
  viewportClassName = "h-[720px] w-[760px] overflow-y-auto p-6",
  renderContextReference,
  allowChange = () => true,
  onReply,
}: {
  readonly messageText?: string;
  readonly docText?: string;
  readonly surfaceMessages?: ReadonlyArray<MailMessageView>;
  readonly startReply?: MailReply;
  readonly showStrip?: boolean;
  readonly viewportClassName?: string;
  readonly renderContextReference?: ComponentProps<typeof ChatMarkdown>["renderContextReference"];
  readonly allowChange?: () => boolean;
  readonly onReply: (reply: MailReply) => void;
}) {
  const [reply, setReply] = useState<MailReply>(startReply);
  onReply(reply);
  const handleChange = (update: (current: MailReply) => MailReply) => {
    if (!allowChange()) return false;
    setReply(update);
    return true;
  };
  return (
    <MailPinsProvider
      mailRef={{ environmentId, mailId }}
      machine="Laptop"
      messages={surfaceMessages}
      comments={reply.comments}
      canComment
      onChange={handleChange}
    >
      <MailTextCommentsProvider
        environmentId={environmentId}
        mailId={mailId}
        messages={surfaceMessages}
        comments={reply.comments}
        onChange={handleChange}
      >
        <MailTextCommentViewport className={viewportClassName}>
          <MailCommentableText seq={1} file={null}>
            <ChatMarkdown
              text={messageText}
              cwd={undefined}
              renderContextReference={renderContextReference}
            />
          </MailCommentableText>
          <div className="mt-6 border-t border-border pt-4">
            <MailCommentableText seq={1} file="partitioning.md">
              <ChatMarkdown text={docText} cwd={undefined} />
            </MailCommentableText>
          </div>
        </MailTextCommentViewport>
        {showStrip ? <MailCommentStrip /> : null}
      </MailTextCommentsProvider>
    </MailPinsProvider>
  );
}

async function swipeRight(target: Element) {
  using _timers = fakeTimers();
  await act(() => {
    for (let i = 0; i < 8; i += 1) {
      target.dispatchEvent(new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }));
    }
  });
  await act(() => {
    vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
  });
  await act(() => {
    vi.advanceTimersByTime(SWIPE_REPLY_COOLDOWN_MS);
  });
}

function selectTextIn(node: Text, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
}

function findTextNode(root: Element, needle: string, occurrence = 0): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node.textContent ?? "").includes(needle)) {
      if (seen === occurrence) return node as Text;
      seen += 1;
    }
  }
  throw new Error(`Text node containing "${needle}" (#${occurrence}) not found`);
}

describe("MailTextComments", () => {
  it("creates section, table-row, and document comments in the reply draft via swipe, and edits or removes them", async () => {
    await page.viewport(1280, 900);
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(<MailSurface onReply={onReply} />);

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    const docSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-file="partitioning.md"]',
    )!;
    await vi.waitFor(() => expect(messageSource.querySelector("tbody > tr")).not.toBeNull());

    const benchmarkHeading = [...messageSource.querySelectorAll("h2")].find((h) =>
      h.textContent?.includes("2. Benchmark Comparison"),
    )!;
    await swipeRight(benchmarkHeading);

    const editor = page.getByRole("textbox");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Double-check Redwood shard collision.{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const rangeRow = [...messageSource.querySelectorAll<HTMLElement>("tbody > tr")].find((tr) =>
      tr.textContent?.includes("Range by region"),
    )!;
    await swipeRight(rangeRow);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Keep region routing out of Q1.{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const docParagraph = docSource.querySelector("p")!;
    await swipeRight(docParagraph);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Add flag name here.{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const latest = onReply.mock.lastCall![0];
    expect(mailReplyProblem(messages, latest)).toBeNull();
    expect(latest.comments).toHaveLength(4);
    expect(latest.comments[0]?.id).toBe("pin-existing");

    const sectionComment = latest.comments[1]!;
    expect(sectionComment).toMatchObject({
      seq: 1,
      text: "Double-check Redwood shard collision.",
      on: {
        what: "text",
        file: null,
        heading: "2. Benchmark Comparison",
        quote: "2. Benchmark Comparison",
      },
    });

    const rowComment = latest.comments[2]!;
    expect(rowComment).toMatchObject({
      seq: 1,
      text: "Keep region routing out of Q1.",
      on: {
        what: "text",
        file: null,
        heading: "2. Benchmark Comparison",
        quote:
          "| Strategy | P99 enqueue | Rebalance |\n| --- | ---: | --- |\n| **Range by region** | 14 ms | Manual split |",
      },
    });
    expect(rangeRow.hasAttribute("data-mail-commented-row")).toBe(true);

    const docComment = latest.comments[3]!;
    expect(docComment).toMatchObject({
      seq: 1,
      text: "Add flag name here.",
      on: {
        what: "text",
        file: "partitioning.md",
        heading: "Rollout Plan",
        quote: "Start dual-write behind a tenant feature flag before draining old queues.",
      },
    });

    await expect.element(page.getByText("Row: Range by region")).toBeVisible();
    await expect.element(page.getByText("Double-check Redwood shard collision.")).toBeVisible();

    await page.getByText("Keep region routing out of Q1.").click();
    await expect.element(editor).toHaveValue("Keep region routing out of Q1.");
    await editor.fill("Drop region routing from Q1.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(onReply.mock.lastCall![0].comments.find((c) => c.id === rowComment.id)?.text).toBe(
      "Drop region routing from Q1.",
    );

    await page.getByRole("button", { name: "Remove comment on Row: Range by region" }).click();
    expect(onReply.mock.lastCall![0].comments.some((c) => c.id === rowComment.id)).toBe(false);
    expect(rangeRow.hasAttribute("data-mail-commented-row")).toBe(false);
  });

  it("returns from the waiting strip to the named section and row without changing the draft", async () => {
    await page.viewport(1280, 900);
    const onReply = vi.fn<(reply: MailReply) => void>();
    const draft: MailReply = {
      ...initialReply,
      comments: [
        {
          id: "section",
          seq: 1,
          text: "Check the sample",
          on: {
            what: "text",
            file: null,
            heading: "2. Benchmark Comparison",
            quote: "Each candidate ran against a replayed 2-hour trace:",
            start: 0,
            end: 50,
            prefix: "",
            suffix: "",
          },
        },
        {
          id: "row",
          seq: 1,
          text: "Check latency",
          on: {
            what: "text",
            file: null,
            heading: "2. Benchmark Comparison",
            quote:
              "| Strategy | P99 enqueue | Rebalance |\n| --- | ---: | --- |\n| **Range by region** | 14 ms | Manual split |",
            start: 0,
            end: 28,
            prefix: "",
            suffix: "",
          },
        },
      ],
    };
    await using screen = await render(
      <MailSurface
        showStrip
        startReply={draft}
        messageText={`${MESSAGE_MARKDOWN}\n\n${"Extra notes.\n\n".repeat(40)}`}
        onReply={onReply}
      />,
    );
    const row = screen.getByRole("row", { name: /Range by region/ });
    const editor = page.getByRole("textbox");
    await expect.element(row).toBeVisible();
    const viewport = row.element().closest(".overflow-y-auto")!;
    viewport.scrollTop = viewport.scrollHeight;
    expect(row.element().getBoundingClientRect().bottom).toBeLessThan(0);
    await screen.getByRole("button", { name: "Row: Range by region Check latency" }).click();
    await expect.element(editor).toHaveValue("Check latency");
    expect(row.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    await userEvent.keyboard("{Escape}");
    await screen.getByRole("button", { name: "2. Benchmark Comparison Check the sample" }).click();
    await expect.element(editor).toHaveValue("Check the sample");
    expect(onReply.mock.lastCall?.[0]).toEqual(draft);
  });

  it("supports mouse selection, mouse hover on a table row, and keyboard commenting", async () => {
    await page.viewport(1280, 900);
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => expect(messageSource.querySelector("tbody > tr")).not.toBeNull());

    const lockText = findTextNode(messageSource, "SELECT ... FOR UPDATE SKIP LOCKED");
    await act(() => {
      selectTextIn(lockText, 0, lockText.data.length);
    });
    const commentAction = page.getByRole("button", { name: "Comment on selected text" });
    await expect.element(commentAction).toBeVisible();
    await commentAction.click();

    const editor = page.getByRole("textbox");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Can we add a lock timeout?{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    expect(onReply.mock.lastCall![0].comments).toHaveLength(1);
    expect(onReply.mock.lastCall![0].comments[0]).toMatchObject({
      seq: 1,
      text: "Can we add a lock timeout?",
      on: {
        what: "text",
        file: null,
        heading: "1. Context & Failure Mode",
        quote: "SELECT ... FOR UPDATE SKIP LOCKED",
      },
    });

    const hashRow = [...messageSource.querySelectorAll<HTMLElement>("tbody > tr")].find((tr) =>
      tr.textContent?.includes("Hash by tenant"),
    )!;
    const hashRect = hashRow.getBoundingClientRect();
    await act(() => {
      hashRow.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: hashRect.left + 20,
          clientY: hashRect.top + 8,
        }),
      );
    });
    const hoverButton = page.getByRole("button", { name: "Comment on table row" });
    await expect.element(hoverButton).toBeVisible();
    await hoverButton.click();
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Verify 16 shards is enough.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(onReply.mock.lastCall![0].comments).toHaveLength(2);
    expect(onReply.mock.lastCall![0].comments[1]).toMatchObject({
      on: {
        what: "text",
        quote:
          "| Strategy | P99 enqueue | Rebalance |\n| --- | ---: | --- |\n| **Hash by tenant** | 11 ms | Zero downtime |",
      },
    });

    const parityText = findTextNode(messageSource, "Verify shadow-consumer parity");
    await act(() => {
      selectTextIn(parityText, 0, "Verify shadow-consumer parity".length);
    });
    await expect.element(commentAction).toBeVisible();
    await userEvent.keyboard("{Tab}{Enter}");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Keyboard selection comment{Enter}");
    expect(onReply.mock.lastCall![0].comments).toHaveLength(3);

    const picker = messageSource.querySelector<HTMLButtonElement>("[data-mail-section-picker]")!;
    picker.focus();
    await userEvent.keyboard("{Enter}");
    for (let step = 0; step < 12; step += 1) {
      const highlighted = messageSource.querySelector<HTMLElement>("[data-swipe-reply-section]");
      if (highlighted?.tagName === "TR" && highlighted.textContent?.includes("Keep single queue")) {
        break;
      }
      await userEvent.keyboard("{ArrowDown}");
    }
    const pickedRow = messageSource.querySelector<HTMLElement>("[data-swipe-reply-section]");
    expect(pickedRow?.tagName).toBe("TR");
    expect(pickedRow?.textContent).toContain("Keep single queue");
    await userEvent.keyboard("{Enter}");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Keyboard row comment{Enter}");
    expect(onReply.mock.lastCall![0].comments).toHaveLength(4);
    expect(onReply.mock.lastCall![0].comments[3]).toMatchObject({
      text: "Keyboard row comment",
      on: {
        what: "text",
        quote:
          "| Strategy | P99 enqueue | Rebalance |\n| --- | ---: | --- |\n| **Keep single queue** | 184 ms | None |",
      },
    });
  });

  it("re-resolves passages and duplicate table rows by quote and surrounding context when text is redrawn", async () => {
    await page.viewport(1280, 900);
    const original = [
      "## Notes",
      "",
      "Alpha dual-write first pass.",
      "",
      "Beta dual-write second pass.",
      "",
      "| Mode | Latency |",
      "| --- | --- |",
      "| Range | 14 ms |",
      "| Hash | 11 ms |",
      "| Range | 14 ms |",
      "| Final | 5 ms |",
    ].join("\n");

    const redrawn = `Prepended context banner shifting every character offset forward.\n\n${original}`;

    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        messageText={original}
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => expect(messageSource.querySelectorAll("tbody > tr")).toHaveLength(4));

    const secondDualWrite = findTextNode(messageSource, "dual-write", 1);
    const offset = secondDualWrite.data.indexOf("dual-write");
    await act(() => {
      selectTextIn(secondDualWrite, offset, offset + "dual-write".length);
    });
    await page.getByRole("button", { name: "Comment on selected text" }).click();
    await userEvent.type(page.getByRole("textbox"), "Keep second dual-write{Enter}");

    const rowsBefore = messageSource.querySelectorAll<HTMLElement>("tbody > tr");
    await swipeRight(rowsBefore[2]!);
    await userEvent.type(page.getByRole("textbox"), "Second Range row{Enter}");

    const savedReply = onReply.mock.lastCall![0];
    expect(savedReply.comments).toHaveLength(2);

    await screen.rerender(
      <MailSurface
        key="remounted"
        messageText={redrawn}
        startReply={savedReply}
        onReply={onReply}
      />,
    );

    const remountedSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => {
      const rows = remountedSource.querySelectorAll<HTMLElement>("tbody > tr");
      expect(rows).toHaveLength(4);
      expect(rows[0]!.hasAttribute("data-mail-commented-row")).toBe(false);
      expect(rows[2]!.hasAttribute("data-mail-commented-row")).toBe(true);
    });

    await expect.element(page.getByText("Keep second dual-write")).toBeVisible();
    await expect.element(page.getByText("Second Range row")).toBeVisible();
    expect(remountedSource.querySelector("[data-mail-unresolved-comments]")).toBeNull();
  });

  it("commits changed comments on outside click, discards only on Esc or Cancel, and stays open when save is refused or invalid", async () => {
    await page.viewport(1280, 900);
    let canSave = true;
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        allowChange={() => canSave}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    const paragraph = messageSource.querySelector("p")!;
    const outsideHeading = messageSource.querySelector("h2")!;

    await swipeRight(paragraph);
    const editor = page.getByRole("textbox");
    await expect.element(editor).toBeVisible();
    await editor.fill("Saved by outside click");
    await userEvent.click(outsideHeading);
    await expect.element(editor).not.toBeInTheDocument();
    expect(onReply.mock.lastCall![0].comments).toHaveLength(1);
    expect(onReply.mock.lastCall![0].comments[0]?.text).toBe("Saved by outside click");

    await page.getByText("Saved by outside click").click();
    await expect.element(editor).toHaveValue("Saved by outside click");
    await editor.fill("Edited by outside click");
    await userEvent.click(outsideHeading);
    await expect.element(editor).not.toBeInTheDocument();
    expect(onReply.mock.lastCall![0].comments[0]?.text).toBe("Edited by outside click");

    await page.getByText("Edited by outside click").click();
    await editor.fill("Dropped by Escape");
    await userEvent.keyboard("{Escape}");
    await expect.element(editor).not.toBeInTheDocument();
    expect(onReply.mock.lastCall![0].comments[0]?.text).toBe("Edited by outside click");

    await page.getByText("Edited by outside click").click();
    await editor.fill("Dropped by Cancel");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();
    expect(onReply.mock.lastCall![0].comments[0]?.text).toBe("Edited by outside click");

    canSave = false;
    await page.getByText("Edited by outside click").click();
    await editor.fill("Blocked while sending");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect.element(editor).toBeVisible();
    await expect.element(editor).toHaveValue("Blocked while sending");
    await userEvent.click(outsideHeading);
    await expect.element(editor).toBeVisible();
    await expect.element(editor).toHaveValue("Blocked while sending");

    canSave = true;
    await editor.fill("x".repeat(MAIL_COMMENT_MAX_CHARS + 1));
    await userEvent.click(outsideHeading);
    await expect.element(editor).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.element(editor).not.toBeInTheDocument();
    expect(onReply.mock.lastCall![0].comments[0]?.text).toBe("Edited by outside click");
  });

  it("opens only one editor across decaying swipe momentum and survives hover changes mid-swipe", async () => {
    await page.viewport(1280, 900);
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    const paragraphs = [...messageSource.querySelectorAll<HTMLElement>("p")];
    const firstParagraph = paragraphs[0]!;
    const secondParagraph = paragraphs[1]!;

    {
      using _timers = fakeTimers();
      await act(() => {
        for (let i = 0; i < 4; i += 1) {
          firstParagraph.dispatchEvent(
            new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }),
          );
        }
      });
      const secondRect = secondParagraph.getBoundingClientRect();
      await act(() => {
        secondParagraph.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerType: "mouse",
            clientX: secondRect.left + 12,
            clientY: secondRect.top + 8,
          }),
        );
      });
      await act(() => {
        for (let i = 0; i < 6; i += 1) {
          firstParagraph.dispatchEvent(
            new WheelEvent("wheel", { deltaX: -10, deltaY: 0, bubbles: true }),
          );
        }
      });
      await act(() => {
        vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
      });
      const editor = page.getByRole("textbox");
      await expect.element(editor).toBeVisible();
      await editor.fill("First swipe note");

      await act(() => {
        for (const deltaX of [-10, -9, -8, -7, -6, -5, -4, -3, -2]) {
          secondParagraph.dispatchEvent(
            new WheelEvent("wheel", { deltaX, deltaY: 0, bubbles: true }),
          );
        }
      });
      await act(() => {
        vi.advanceTimersByTime(SWIPE_REPLY_RELEASE_IDLE_MS);
      });
      await expect.element(editor).toBeVisible();
      await expect.element(editor).toHaveValue("First swipe note");
      await act(() => {
        vi.advanceTimersByTime(SWIPE_REPLY_COOLDOWN_MS);
      });
    }

    expect(onReply.mock.lastCall![0].comments).toHaveLength(0);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    expect(onReply.mock.lastCall![0].comments).toHaveLength(1);
    expect(onReply.mock.lastCall![0].comments[0]).toMatchObject({
      text: "First swipe note",
      on: { quote: firstParagraph.textContent?.trim() },
    });
  });

  it("skips horizontal rules and uncaptioned image paragraphs for hover and keyboard picking", async () => {
    await page.viewport(1280, 900);
    const emptySectionMarkdown = [
      "## Visual Check",
      "",
      "---",
      "",
      "![](t3-context://v1/mail-file/0)",
      "",
      "Real paragraph with text.",
    ].join("\n");
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        messageText={emptySectionMarkdown}
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        renderContextReference={() => (
          <img
            alt=""
            src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
            className="block size-12"
          />
        )}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    const rule = messageSource.querySelector<HTMLElement>("hr")!;
    const image = messageSource.querySelector<HTMLElement>("img")!;
    expect(rule).not.toBeNull();
    expect(image).not.toBeNull();

    for (const emptyElement of [rule, image]) {
      const rect = emptyElement.getBoundingClientRect();
      await act(() => {
        emptyElement.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerType: "mouse",
            clientX: rect.left + 4,
            clientY: rect.top + 2,
          }),
        );
      });
      expect(document.querySelector("[data-mail-section-comment-trigger]")).toBeNull();
    }

    const picker = messageSource.querySelector<HTMLButtonElement>("[data-mail-section-picker]")!;
    picker.focus();
    await userEvent.keyboard("{Enter}");
    const seenTags: string[] = [];
    for (let step = 0; step < 5; step += 1) {
      const highlighted = messageSource.querySelector<HTMLElement>("[data-swipe-reply-section]");
      expect(highlighted).not.toBeNull();
      expect(highlighted?.tagName).not.toBe("HR");
      expect(highlighted?.querySelector("img")).toBeNull();
      seenTags.push(highlighted!.tagName);
      await userEvent.keyboard("{ArrowDown}");
    }
    expect(seenTags).toContain("H2");
    expect(seenTags).toContain("P");
  });

  it("keeps the hover comment button clear of a fenced code block's Copy button", async () => {
    await page.viewport(1280, 900);
    const codeMarkdown = ["## Retry Config", "", "```ts", "const retryMs = 250;", "```"].join("\n");
    const onReply = vi.fn<(reply: MailReply) => void>();
    using writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    await using screen = await render(
      <MailSurface
        messageText={codeMarkdown}
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    const copyButton = screen.getByRole("button", { name: "Copy code" });
    await expect.element(copyButton).toBeVisible();
    await vi.waitFor(() => {
      expect(messageSource.querySelector(".chat-markdown-shiki")).not.toBeNull();
    });
    const codeBlock = messageSource.querySelector<HTMLElement>(".chat-markdown-codeblock")!;

    const copyRect = copyButton.element().getBoundingClientRect();
    await act(() => {
      codeBlock.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerType: "mouse",
          clientX: copyRect.left + 4,
          clientY: copyRect.top + 4,
        }),
      );
    });

    const hoverTrigger = page.getByRole("button", { name: "Comment on section" });
    await expect.element(hoverTrigger).toBeVisible();
    const hoverRect = hoverTrigger.element().getBoundingClientRect();
    const overlaps =
      hoverRect.left < copyRect.right &&
      hoverRect.right > copyRect.left &&
      hoverRect.top < copyRect.bottom &&
      hoverRect.bottom > copyRect.top;
    expect(overlaps).toBe(false);
    expect(hoverRect.left).toBeGreaterThanOrEqual(codeBlock.getBoundingClientRect().right);

    await copyButton.click();
    expect(writeText).toHaveBeenCalledWith("const retryMs = 250;");
  });

  it("distinguishes a whole 1-row table comment from a single-row comment on the same table", async () => {
    await page.viewport(1280, 900);
    const singleRowTableMarkdown = [
      "## Single Row Summary",
      "",
      "| Strategy | P99 enqueue |",
      "| --- | ---: |",
      "| **Range by region** | 14 ms |",
    ].join("\n");
    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        messageText={singleRowTableMarkdown}
        startReply={{ text: "", answers: {}, comments: [], files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => expect(messageSource.querySelector("tbody > tr")).not.toBeNull());
    const headerCell = messageSource.querySelector<HTMLElement>("thead th")!;
    const dataRow = messageSource.querySelector<HTMLElement>("tbody > tr")!;

    await swipeRight(headerCell);
    const editor = page.getByRole("textbox");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Comment on the whole table{Enter}");

    expect(dataRow.hasAttribute("data-mail-commented-row")).toBe(false);
    await vi.waitFor(() => {
      const card = screen.container.querySelector("[data-mail-inline-comment]");
      expect(card?.textContent ?? "").toContain("Single Row Summary");
      expect(card?.textContent ?? "").not.toContain("Row: Range by region");
    });

    await swipeRight(dataRow);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Comment on just the row{Enter}");

    expect(dataRow.hasAttribute("data-mail-commented-row")).toBe(true);
    await expect.element(page.getByText("Row: Range by region")).toBeVisible();
  });

  it("keeps table-row comments anchored and quotes free of digits when inline pictures have pins", async () => {
    await page.viewport(1280, 900);
    const connection = Atom.make(
      Option.some({
        environmentId,
        label: "Mail",
        httpBaseUrl: location.origin,
        socketUrl: "",
        httpAuthorization: null,
        target: new PrimaryConnectionTarget({
          environmentId,
          label: "Mail",
          httpBaseUrl: location.origin,
          wsBaseUrl: location.origin,
        }),
      }),
    );
    using _connection = vi
      .spyOn(environmentSession, "preparedConnectionValueAtom")
      .mockReturnValue(connection);
    const assetUrl = Atom.make(
      AsyncResult.success({ relativeUrl: "/favicon-32x32.png", expiresAt: 4_000_000_000_000 }),
    );
    using _addresses = vi.spyOn(assetEnvironment, "createUrl").mockReturnValue(assetUrl);

    const pictureTableMarkdown = [
      "## Visual Check",
      "",
      "| Shot | Preview |",
      "| --- | --- |",
      "| A | ![](a.png) |",
      "| B | ![](b.png) |",
    ].join("\n");

    const pictureMessage: AgentMailMessage = {
      id: MailMessageId.make("4b7a3d2e-9c1f-4e6a-8b5d-2c3a4f5e6d7c"),
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: pictureTableMarkdown,
      files: [
        {
          sha256: MailFile.fields.sha256.make("a".repeat(64)),
          name: "a.png",
          mimeType: "image/png",
          bytes: 100,
          state: "here",
        },
        {
          sha256: MailFile.fields.sha256.make("b".repeat(64)),
          name: "b.png",
          caption: "Before deploy",
          mimeType: "image/png",
          bytes: 100,
          state: "here",
        },
      ],
    };
    const pictureMessages: ReadonlyArray<MailMessageView> = [pictureMessage];

    type UpdateReply = (update: (reply: MailReply) => MailReply) => void;
    const onReply = vi.fn<(reply: MailReply, setReply: UpdateReply) => void>();

    function PictureTableMail() {
      const [reply, setReply] = useState<MailReply>({
        text: "",
        answers: {},
        comments: [],
        files: [],
      });
      onReply(reply, setReply);
      const handleChange = (update: (current: MailReply) => MailReply) => {
        setReply(update);
        return true;
      };
      return (
        <MailPinsProvider
          mailRef={{ environmentId, mailId }}
          machine="Laptop"
          messages={pictureMessages}
          comments={reply.comments}
          canComment
          onChange={handleChange}
        >
          <MailTextCommentsProvider
            environmentId={environmentId}
            mailId={mailId}
            messages={pictureMessages}
            comments={reply.comments}
            onChange={handleChange}
          >
            <MailTextCommentViewport className="h-[720px] w-[760px] overflow-y-auto p-6">
              <MailText environmentId={environmentId} message={pictureMessage} />
            </MailTextCommentViewport>
          </MailTextCommentsProvider>
        </MailPinsProvider>
      );
    }

    await using screen = await render(<PictureTableMail />);
    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => expect(messageSource.querySelectorAll("tbody > tr")).toHaveLength(2));
    const [rowA, rowB] = [...messageSource.querySelectorAll<HTMLElement>("tbody > tr")];
    expect(rowA).toBeDefined();
    expect(rowB).toBeDefined();

    const editor = page.getByRole("textbox");
    await swipeRight(rowA!);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Check shot A{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    await swipeRight(rowB!);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Check shot B{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const beforePins = onReply.mock.lastCall![0].comments;
    expect(beforePins).toHaveLength(2);
    const quoteABefore = beforePins[0]!.on.what === "text" ? beforePins[0]!.on.quote : "";
    const quoteBBefore = beforePins[1]!.on.what === "text" ? beforePins[1]!.on.quote : "";
    expect(quoteABefore).not.toMatch(/\d/);
    expect(quoteBBefore).toContain("| B | Before deploy |");
    expect(quoteBBefore).not.toMatch(/\d/);
    expect(rowA!.hasAttribute("data-mail-commented-row")).toBe(true);
    expect(rowB!.hasAttribute("data-mail-commented-row")).toBe(true);

    await act(() => {
      onReply.mock.lastCall![1]((reply) => ({
        ...reply,
        comments: [
          ...reply.comments,
          {
            id: "pin-a",
            seq: 1,
            text: "Crop top bar",
            on: { what: "picture", file: "a.png", x: 0.25, y: 0.25, pin: 1 },
          },
          {
            id: "pin-b",
            seq: 1,
            text: "Shift badge right",
            on: { what: "picture", file: "b.png", x: 0.5, y: 0.5, pin: 1 },
          },
        ],
      }));
    });

    await vi.waitFor(() => {
      const badges = messageSource.querySelectorAll('[data-mail-pins="waiting"]');
      expect(badges).toHaveLength(2);
      expect([...badges].map((badge) => badge.textContent)).toEqual(["1", "1"]);
    });

    await vi.waitFor(() => {
      expect(rowA!.hasAttribute("data-mail-commented-row")).toBe(true);
      expect(rowB!.hasAttribute("data-mail-commented-row")).toBe(true);
      expect(screen.container.querySelector("[data-mail-unresolved-comments]")).toBeNull();
    });

    await swipeRight(rowA!);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Follow-up on shot A{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    await swipeRight(rowB!);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Follow-up on shot B{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const latest = onReply.mock.lastCall![0];
    expect(mailReplyProblem(pictureMessages, latest)).toBeNull();
    const followUpA = latest.comments.find((c) => c.text === "Follow-up on shot A")!;
    const followUpB = latest.comments.find((c) => c.text === "Follow-up on shot B")!;
    expect(followUpA.on.what).toBe("text");
    expect(followUpB.on.what).toBe("text");
    if (followUpA.on.what !== "text" || followUpB.on.what !== "text") {
      throw new Error("Expected text comments");
    }
    expect(followUpA.on.quote).toBe(quoteABefore);
    expect(followUpA.on.quote).not.toMatch(/\d/);
    expect(followUpB.on.quote).toBe(quoteBBefore);
    expect(followUpB.on.quote).not.toMatch(/\d/);
    expect(followUpA.on.prefix ?? "").not.toMatch(/\d/);
    expect(followUpA.on.suffix ?? "").not.toMatch(/\d/);
    expect(followUpB.on.prefix ?? "").not.toMatch(/\d/);
    expect(followUpB.on.suffix ?? "").not.toMatch(/\d/);
    expect(rowA!.hasAttribute("data-mail-commented-row")).toBe(true);
    expect(rowB!.hasAttribute("data-mail-commented-row")).toBe(true);
    expect(screen.container.querySelector("[data-mail-unresolved-comments]")).toBeNull();
  it("resolves phone-created heading, table-row, and passage comments at the exact places on web", async () => {
    await page.viewport(1280, 900);
    const markdown = [
      "## Rollout plan",
      "",
      "Check the canary window before full rollout.",
      "",
      "| Plan | Scope | Risk |",
      "| --- | --- | :---: |",
      "| **Option A — Single pass** | One worker, `4` files | Low |",
      "| **Option B — Split by type** | Two workers, `9` files | Medium |",
    ].join("\n");
    const fullPlain = [
      "Rollout plan",
      "Check the canary window before full rollout.",
      "Plan",
      "Scope",
      "Risk",
      "Option A — Single pass",
      "One worker, 4 files",
      "Low",
      "Option B — Split by type",
      "Two workers, 9 files",
      "Medium",
    ].join("\n");
    const canaryStart = fullPlain.indexOf("canary window");
    const rowBStart = fullPlain.indexOf("Option B — Split by type");
    const rowBEnd = fullPlain.indexOf("Medium") + "Medium".length;
    const phoneComments: ReadonlyArray<MailComment> = [
      {
        id: "phone-head",
        seq: 1,
        on: {
          what: "text",
          file: null,
          heading: "Rollout plan",
          quote: "Rollout plan",
          start: 0,
          end: 12,
          prefix: "",
          suffix: "\nCheck the canary window before ",
        },
        text: "Phone section note",
      },
      {
        id: "phone-passage",
        seq: 1,
        on: {
          what: "text",
          file: null,
          heading: "Rollout plan",
          quote: "canary window",
          start: canaryStart,
          end: canaryStart + "canary window".length,
          prefix: "Rollout plan\nCheck the ",
          suffix: " before full rollout.\nPlan\nScope",
        },
        text: "Phone passage note",
      },
      {
        id: "phone-row",
        seq: 1,
        on: {
          what: "text",
          file: null,
          heading: "Rollout plan",
          quote:
            "| Plan | Scope | Risk |\n| --- | --- | :---: |\n| **Option B — Split by type** | Two workers, `9` files | Medium |",
          start: rowBStart,
          end: rowBEnd,
          prefix: "One worker, 4 files\nLow\n",
          suffix: "",
        },
        text: "Phone row note",
      },
    ];

    await using screen = await render(
      <MailSurface
        messageText={markdown}
        startReply={{ text: "", answers: {}, comments: phoneComments, files: [] }}
        onReply={() => undefined}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => {
      expect(messageSource.querySelectorAll("tbody > tr")).toHaveLength(2);
      expect(screen.container.querySelectorAll("[data-mail-inline-comment]")).toHaveLength(3);
    });
    expect(screen.container.querySelector("[data-mail-unresolved-comments]")).toBeNull();
    const rows = messageSource.querySelectorAll<HTMLElement>("tbody > tr");
    expect(rows[0]!.hasAttribute("data-mail-commented-row")).toBe(false);
    expect(rows[1]!.hasAttribute("data-mail-commented-row")).toBe(true);
    expect(screen.container.textContent).toContain("Phone section note");
    expect(screen.container.textContent).toContain("Phone passage note");
    expect(screen.container.textContent).toContain("Phone row note");
  });

  it("matches phone prose and table-row quotes beside a web-button mail-file document link", async () => {
    await page.viewport(1280, 900);
    const planHash = MailFile.fields.sha256.make("d".repeat(64));
    const linkMarkdown = [
      "See [plan.md](plan.md) for the steps.",
      "",
      "| Option | Details |",
      "| --- | --- |",
      "| A | See [plan.md](plan.md) for the steps. |",
    ].join("\n");
    const linkMessage = {
      id: "agent-link",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: linkMarkdown,
      files: [
        {
          sha256: planHash,
          name: "plan.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "here",
        },
      ],
      documents: [{ file: "plan.md", title: "Architecture" }],
    } as unknown as AgentMailMessage;
    const linked = linkMailFiles(linkMarkdown, linkMessage.files);
    const renderRef = mailFileRenderer(linkMessage, () => undefined, linked.hashes);

    // Phone omits the web <button> label ("Architecture") from plain text and table row quotes
    const phoneComments: ReadonlyArray<MailComment> = [
      {
        id: "phone-link-prose",
        seq: 1,
        on: {
          what: "text",
          file: null,
          quote: "See for the steps.",
          start: 0,
          end: 18,
          prefix: "",
          suffix: "\nOption\nDetails\nA\nSee  for the",
        },
        text: "Phone note beside link",
      },
      {
        id: "phone-link-row",
        seq: 1,
        on: {
          what: "text",
          file: null,
          quote: "| Option | Details |\n| --- | --- |\n| A | See for the steps. |",
          start: 34,
          end: 54,
          prefix: "Option\nDetails\n",
          suffix: "",
        },
        text: "Phone row note beside link",
      },
    ];

    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        messageText={linked.text}
        surfaceMessages={[linkMessage]}
        renderContextReference={renderRef}
        startReply={{ text: "", answers: {}, comments: phoneComments, files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => {
      expect(messageSource.querySelector("p button")?.textContent).toBe("Architecture");
      expect(messageSource.querySelector("tbody > tr button")?.textContent).toBe("Architecture");
      expect(screen.container.querySelectorAll("[data-mail-inline-comment]")).toHaveLength(2);
    });
    expect(screen.container.querySelector("[data-mail-unresolved-comments]")).toBeNull();
    const row = messageSource.querySelector<HTMLElement>("tbody > tr")!;
    expect(row.hasAttribute("data-mail-commented-row")).toBe(true);
    expect(screen.container.textContent).toContain("Phone note beside link");
    expect(screen.container.textContent).toContain("Phone row note beside link");

    // Swipe the same paragraph and table row on web and verify web emits matching quotes
    const paragraph = messageSource.querySelector<HTMLElement>("p")!;
    await swipeRight(paragraph);
    const editor = page.getByRole("textbox");
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Web note beside link{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    await swipeRight(row);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Web row note beside link{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const latest = onReply.mock.lastCall![0];
    const webProseComment = latest.comments.find((c) => c.text === "Web note beside link");
    const webRowComment = latest.comments.find((c) => c.text === "Web row note beside link");
    expect(webProseComment?.on.what === "text" ? webProseComment.on.quote : "").toBe(
      "See  for the steps.",
    );
    expect(
      webRowComment?.on.what === "text" &&
        markdownTableQuotesMatch(
          webRowComment.on.quote,
          "| Option | Details |\n| --- | --- |\n| A | See for the steps. |",
        ),
    ).toBe(true);
  });

  it("matches phone table-row quotes for mail-file pictures without and with captions", async () => {
    await page.viewport(1280, 900);
    const aHash = MailFile.fields.sha256.make("e".repeat(64));
    const bHash = MailFile.fields.sha256.make("f".repeat(64));
    const picMarkdown = [
      "| Option | Look |",
      "| --- | --- |",
      "| A | ![a](a.png) |",
      "| B | ![b](b.png) |",
    ].join("\n");
    const picMessage = {
      id: "agent-pic-row",
      seq: 1,
      at: "2026-12-25T20:00:00.000Z",
      by: "agent",
      body: picMarkdown,
      files: [
        {
          sha256: aHash,
          name: "a.png",
          mimeType: "image/png",
          bytes: 80,
          state: "here",
        },
        {
          sha256: bHash,
          name: "b.png",
          mimeType: "image/png",
          bytes: 80,
          caption: "Before deploy",
          state: "here",
        },
      ],
    } as unknown as AgentMailMessage;
    const linked = linkMailFiles(picMarkdown, picMessage.files);
    const renderRef = mailFileRenderer(picMessage, () => undefined, linked.hashes);

    const phoneComments: ReadonlyArray<MailComment> = [
      {
        id: "phone-pic-uncaptioned",
        seq: 1,
        on: {
          what: "text",
          file: null,
          quote: "| Option | Look |\n| --- | --- |\n| A |  |",
          start: 12,
          end: 13,
          prefix: "Option\nLook\n",
          suffix: "\nB\nBefore deploy",
        },
        text: "Phone note on uncaptioned picture row",
      },
      {
        id: "phone-pic-captioned",
        seq: 1,
        on: {
          what: "text",
          file: null,
          quote: "| Option | Look |\n| --- | --- |\n| B | Before deploy |",
          start: 14,
          end: 29,
          prefix: "Option\nLook\nA\n",
          suffix: "",
        },
        text: "Phone note on captioned picture row",
      },
    ];

    const onReply = vi.fn<(reply: MailReply) => void>();
    await using screen = await render(
      <MailSurface
        messageText={linked.text}
        surfaceMessages={[picMessage]}
        renderContextReference={renderRef}
        startReply={{ text: "", answers: {}, comments: phoneComments, files: [] }}
        onReply={onReply}
      />,
    );

    const messageSource = screen.container.querySelector<HTMLElement>(
      '[data-mail-comment-seq="1"]:not([data-mail-comment-file])',
    )!;
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll("[data-mail-inline-comment]")).toHaveLength(2);
    });
    expect(screen.container.querySelector("[data-mail-unresolved-comments]")).toBeNull();
    const rows = messageSource.querySelectorAll<HTMLElement>("tbody > tr");
    expect(rows[0]!.hasAttribute("data-mail-commented-row")).toBe(true);
    expect(rows[1]!.hasAttribute("data-mail-commented-row")).toBe(true);

    // Swipe both rows on web and verify web emits matching quotes
    const editor = page.getByRole("textbox");
    await swipeRight(rows[0]!);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Web uncaptioned row note{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    await swipeRight(rows[1]!);
    await expect.element(editor).toBeVisible();
    await userEvent.type(editor, "Web captioned row note{Enter}");
    await expect.element(editor).not.toBeInTheDocument();

    const latest = onReply.mock.lastCall![0];
    const webA = latest.comments.find((c) => c.text === "Web uncaptioned row note");
    const webB = latest.comments.find((c) => c.text === "Web captioned row note");
    expect(
      webA?.on.what === "text" &&
        markdownTableQuotesMatch(webA.on.quote, "| Option | Look |\n| --- | --- |\n| A |  |"),
    ).toBe(true);
    expect(
      webB?.on.what === "text" &&
        markdownTableQuotesMatch(
          webB.on.quote,
          "| Option | Look |\n| --- | --- |\n| B | Before deploy |",
        ),
    ).toBe(true);
  });
});
