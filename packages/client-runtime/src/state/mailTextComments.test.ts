import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  MailFile,
  type MailMessageView,
  MailReply,
  mailReplyProblem,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  isWholeSingleRowTable,
  mailTextCommentLabel,
  mailTextCommentsOn,
  mailTextSourceKey,
  markdownTableQuotesMatch,
  parseMailTextSourceKey,
  parseMarkdownTableQuote,
  serializeMarkdownTableQuote,
  serializeMarkdownTableRowQuote,
  withMailTextComment,
  withMailTextCommentsBack,
  withoutMailTextComments,
  withUpdatedMailTextComment,
} from "./mailTextComments.ts";

const decodeReply = Schema.decodeUnknownSync(MailReply);
const hash = MailFile.fields.sha256.make("a".repeat(64));

const messages = [
  {
    id: "agent-1",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: "Body text",
    files: [
      {
        sha256: hash,
        name: "plan.md",
        mimeType: "text/markdown",
        bytes: 42,
        state: "here",
      },
    ],
  },
  {
    id: "user-2",
    seq: 2,
    at: "2026-12-25T20:05:00.000Z",
    by: "user",
    lastSeen: 1,
    surface: "web",
    delivery: { reached: "thread", at: "2026-12-25T20:05:10.000Z" },
    reply: {
      text: "",
      answers: {},
      files: [],
      comments: [
        {
          id: "sent-1",
          seq: 1,
          text: "Already sent",
          on: {
            what: "text",
            file: null,
            heading: "Context",
            quote: "Body text",
            start: 0,
            end: 9,
            prefix: "",
            suffix: "",
          },
        },
      ],
    },
  },
] as unknown as ReadonlyArray<MailMessageView>;

const emptyReply: MailReply = { text: "", answers: {}, comments: [], files: [] };

describe("mailTextComments", () => {
  it("adds, updates, removes, and restores text comments on messages and documents while preserving picture pins", () => {
    const withPin: MailReply = {
      ...emptyReply,
      comments: [
        {
          id: "pin-1",
          seq: 1,
          text: "Too dark",
          on: { what: "picture", file: "plan.md", x: 0.2, y: 0.4, pin: 1 },
        },
      ],
    };

    const withMsg = withMailTextComment(messages, withPin, {
      id: "c1",
      seq: 1,
      file: null,
      heading: "2. Benchmark Comparison",
      quote: "| Strategy | P99 |\n| --- | --- |\n| **Range by region** | 14 ms |",
      start: 40,
      end: 65,
      prefix: "Hash by tenant 11 ms ",
      suffix: " Keep single queue",
      text: "  Keep region routing out of Q1.  ",
    });

    const withDoc = withMailTextComment(messages, withMsg, {
      id: "c2",
      seq: 1,
      file: "plan.md",
      quote: "Rollout step",
      start: 10,
      end: 22,
      prefix: "Step 1: ",
      suffix: " next",
      text: "Clarify rollback.",
    });

    expect(withDoc.comments).toHaveLength(3);
    expect(decodeReply(withDoc)).toEqual(withDoc);
    expect(mailReplyProblem(messages, withDoc)).toBeNull();

    const updated = withUpdatedMailTextComment(withDoc, "c1", "Updated note");
    expect(updated.comments.find((c) => c.id === "c1")?.text).toBe("Updated note");

    const removed = withoutMailTextComments(updated, ["c1"]);
    expect(removed.comments.map((c) => c.id)).toEqual(["pin-1", "c2"]);

    const restored = withMailTextCommentsBack(removed, [
      updated.comments.find((c) => c.id === "c1")!,
    ]);
    expect(restored.comments.map((c) => c.id)).toEqual(["c1", "pin-1", "c2"]);
  });

  it("rejects invalid targets, blank comments, and caps at MAIL_REPLY_MAX_COMMENTS while clamping fields safely", () => {
    expect(
      withMailTextComment(messages, emptyReply, {
        id: "bad-seq",
        seq: 2,
        file: null,
        quote: "Body",
        start: 0,
        end: 4,
        prefix: "",
        suffix: "",
        text: "On user message",
      }),
    ).toBe(emptyReply);

    expect(
      withMailTextComment(messages, emptyReply, {
        id: "bad-file",
        seq: 1,
        file: "missing.md",
        quote: "Body",
        start: 0,
        end: 4,
        prefix: "",
        suffix: "",
        text: "Missing doc",
      }),
    ).toBe(emptyReply);

    expect(
      withMailTextComment(messages, emptyReply, {
        id: "blank",
        seq: 1,
        file: null,
        quote: "Body",
        start: 0,
        end: 4,
        prefix: "",
        suffix: "",
        text: "   \n  ",
      }),
    ).toBe(emptyReply);

    const emojiBoundary = (limit: number) => `${"a".repeat(limit - 1)}😀`;
    const clamped = withMailTextComment(messages, emptyReply, {
      id: "clamped",
      seq: 1,
      file: null,
      heading: emojiBoundary(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS),
      quote: emojiBoundary(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
      start: -5,
      end: -10,
      prefix: `😀${"p".repeat(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS - 1)}`,
      suffix: emojiBoundary(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS),
      text: emojiBoundary(MAIL_COMMENT_MAX_CHARS),
    });

    const saved = clamped.comments[0]!;
    expect(saved.text.length).toBeLessThanOrEqual(MAIL_COMMENT_MAX_CHARS);
    expect(saved.on.what).toBe("text");
    if (saved.on.what === "text") {
      expect(saved.on.start).toBe(0);
      expect(saved.on.end).toBe(0);
      expect(saved.on.quote.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS);
      expect(saved.on.prefix.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
      expect(saved.on.suffix.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
      expect(saved.on.heading?.length).toBeLessThanOrEqual(COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS);
      expect(saved.on.quote.endsWith("\uD83D")).toBe(false);
    }
    expect(decodeReply(clamped)).toEqual(clamped);

    let full = emptyReply;
    for (let i = 0; i < MAIL_REPLY_MAX_COMMENTS + 2; i += 1) {
      full = withMailTextComment(messages, full, {
        id: `c-${i}`,
        seq: 1,
        file: null,
        quote: "Body",
        start: 0,
        end: 4,
        prefix: "",
        suffix: "",
        text: `Note ${i}`,
      });
    }
    expect(full.comments).toHaveLength(MAIL_REPLY_MAX_COMMENTS);

    // Refuses to re-add a comment id that already landed in a sent user reply
    const dupAttempt = withMailTextComment(messages, emptyReply, {
      id: "sent-1",
      seq: 1,
      file: null,
      quote: "Body",
      start: 0,
      end: 4,
      prefix: "",
      suffix: "",
      text: "Already sent",
    });
    expect(dupAttempt.comments).toEqual([]);
  });

  it("serializes, parses, and matches table-row quotes and formats row, heading, and passage labels", () => {
    const rowQuote = serializeMarkdownTableRowQuote(
      ["Strategy", "P99 enqueue"],
      ["**Range by region**", "14 ms"],
      [null, "right"],
    );
    expect(rowQuote).toBe(
      ["| Strategy | P99 enqueue |", "| --- | ---: |", "| **Range by region** | 14 ms |"].join(
        "\n",
      ),
    );
    const parsed = parseMarkdownTableQuote(rowQuote);
    expect(parsed).toEqual({
      kind: "row",
      headerCells: ["Strategy", "P99 enqueue"],
      rowCells: ["Range by region", "14 ms"],
    });
    expect(
      markdownTableQuotesMatch(
        rowQuote,
        "| Strategy | P99 enqueue |\n| --- | --- |\n| Range by region | 14 ms |",
      ),
    ).toBe(true);
    expect(
      markdownTableQuotesMatch(
        rowQuote,
        "| Strategy | P99 enqueue |\n| --- | ---: |\n| Hash by tenant | 11 ms |",
      ),
    ).toBe(false);

    const wholeTable = serializeMarkdownTableQuote(
      ["Strategy", "P99"],
      [
        ["Hash", "11 ms"],
        ["Range", "14 ms"],
      ],
      ["left", "right"],
    );
    expect(parseMarkdownTableQuote(wholeTable)?.kind).toBe("table");
    expect(
      isWholeSingleRowTable(
        { quote: rowQuote, start: 20, end: 41, prefix: "Strategy P99 enqueue " },
        parsed!,
      ),
    ).toBe(false);
    expect(
      isWholeSingleRowTable(
        { quote: rowQuote, start: 0, end: 42, prefix: "Before table " },
        parsed!,
      ),
    ).toBe(true);

    expect(
      mailTextCommentLabel({
        heading: "2. Benchmark Comparison",
        quote: rowQuote,
        start: 20,
        end: 41,
        prefix: "Strategy P99 enqueue ",
      }),
    ).toEqual({ kind: "row", label: "Range by region" });

    expect(
      mailTextCommentLabel({
        heading: "2. Benchmark Comparison",
        quote: rowQuote,
        start: 0,
        end: 42,
        prefix: "Before table ",
      }),
    ).toEqual({ kind: "heading", label: "2. Benchmark Comparison" });

    expect(
      mailTextCommentLabel({
        quote: rowQuote,
        start: 0,
        end: 42,
        prefix: "Before table ",
      }),
    ).toEqual({ kind: "quote", label: "Strategy · P99 enqueue" });

    expect(
      mailTextCommentLabel({
        heading: "2. Benchmark Comparison",
        quote: "2. Benchmark Comparison",
      }),
    ).toEqual({ kind: "heading", label: "2. Benchmark Comparison" });

    expect(
      mailTextCommentLabel({
        heading: "1. Context",
        quote: "SELECT ... FOR UPDATE SKIP LOCKED",
      }),
    ).toEqual({ kind: "quote", label: "SELECT ... FOR UPDATE SKIP LOCKED" });
  });

  it("separates sent and waiting comments per message and file, and round-trips source keys", () => {
    const waiting = withMailTextComment(messages, emptyReply, {
      id: "w1",
      seq: 1,
      file: null,
      quote: "Body text",
      start: 0,
      end: 9,
      prefix: "",
      suffix: "",
      text: "Draft comment",
    }).comments;

    const onMessage = mailTextCommentsOn(messages, waiting, { seq: 1, file: null });
    expect(onMessage.sent.map((c) => c.id)).toEqual(["sent-1"]);
    expect(onMessage.waiting.map((c) => c.id)).toEqual(["w1"]);

    const onDoc = mailTextCommentsOn(messages, waiting, { seq: 1, file: "plan.md" });
    expect(onDoc.sent).toEqual([]);
    expect(onDoc.waiting).toEqual([]);

    const key = mailTextSourceKey({ seq: 3, file: "docs:v2.md" });
    expect(parseMailTextSourceKey(key)).toEqual({ seq: 3, file: "docs:v2.md" });
    expect(parseMailTextSourceKey(mailTextSourceKey({ seq: 1, file: null }))).toEqual({
      seq: 1,
      file: null,
    });
    expect(parseMailTextSourceKey("invalid")).toBeNull();
  });
});
