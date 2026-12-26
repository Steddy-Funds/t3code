import { EMPTY_MAIL_REPLY, type AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  IsoDateTime,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailCards,
  type MailFileView,
  MailMessageId,
  type MailMessageView,
  type MailReply,
  type MailResultRow,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterMailResultRows,
  hasMailHtmlCard,
  hasMailResultRow,
  isMailCardHref,
  mailCardBeforeAfterKind,
  mailCardGalleryPictures,
  mailCardPreviewBullets,
  mailCardResultCounts,
  mailHtmlCommentsOn,
  mailResultCommentsOn,
  parseMailCardHref,
  stripUnknownCardLinks,
  withMailHtmlComment,
  withMailResultComment,
} from "./mailCardsLogic";

const AT = IsoDateTime.make("2026-12-26T00:00:00.000Z");

const file = (name: string, overrides: Partial<MailFileView> = {}): MailFileView =>
  ({
    sha256: `sha-${name}`,
    name,
    mimeType: name.endsWith(".png")
      ? "image/png"
      : name.endsWith(".md")
        ? "text/markdown"
        : name.endsWith(".txt")
          ? "text/plain"
          : "application/pdf",
    bytes: 512,
    state: "here",
    ...overrides,
  }) as MailFileView;

const rows: ReadonlyArray<MailResultRow> = [
  { id: "r1", title: "Migration dry-run", state: "failed", group: "DB" },
  { id: "r2", title: "Lint pass", state: "passed", group: "Web" },
  { id: "r3", title: "Bundle size", state: "warning", group: "Web" },
  { id: "r4", title: "Cold start", state: "info", group: "Mobile" },
];

const cards: MailCards = {
  checks: {
    title: "Release checks",
    preview: { show: "bullets", bullets: ["1 failed", "1 passed"] },
    full: { preset: "results", rows: [...rows] as [MailResultRow, ...MailResultRow[]] },
  },
  demo: {
    title: "Interactive chart",
    preview: { show: "drawing", html: "chart.html" },
    full: { preset: "html", file: "chart.html" },
  },
  shots: {
    title: "Screenshots",
    preview: { show: "pictures", pictures: ["home.png"] },
    full: { preset: "gallery", pictures: ["home.png"] },
  },
};

const agentMessage = (seq: number, overrides: Partial<AgentMailMessage> = {}): AgentMailMessage =>
  ({
    id: MailMessageId.make(`00000000-0000-4000-8000-00000000000${seq}`),
    seq,
    at: AT,
    by: "agent",
    body: "See [Release checks](card:checks)",
    files: [file("home.png"), file("chart.html")],
    cards,
    ...overrides,
  }) as AgentMailMessage;

const userMessage = (seq: number, reply: MailReply): MailMessageView =>
  ({
    id: MailMessageId.make(`00000000-0000-4000-8000-00000000001${seq}`),
    seq,
    at: AT,
    by: "user",
    lastSeen: seq - 1,
    surface: "mobile",
    reply,
  }) as MailMessageView;

describe("card link parsing and sanitization", () => {
  it("recognizes valid card hrefs and strips unknown, malformed, or image card links while keeping code spans", () => {
    expect(isMailCardHref("card:checks")).toBe(true);
    expect(isMailCardHref("CARD:checks")).toBe(true);
    expect(isMailCardHref("https://example.com")).toBe(false);
    expect(parseMailCardHref("card:checks")).toBe("checks");
    expect(parseMailCardHref("card:../bad")).toBeNull();
    expect(parseMailCardHref("card:-bad")).toBeNull();

    const input = [
      "Open [Checks](card:checks), [Missing](card:nope), ![Img](card:checks), [Bad](card:../x).",
      "Keep `[Ignored](card:nope)` and:",
      "```md",
      "[Code](card:nope)",
      "```",
    ].join("\n");

    expect(stripUnknownCardLinks(input, cards)).toBe(
      [
        "Open [Checks](card:checks), Missing, Img, Bad.",
        "Keep `[Ignored](card:nope)` and:",
        "```md",
        "[Code](card:nope)",
        "```",
      ].join("\n"),
    );
  });
});

describe("preview bullets, gallery subset, result counts, and before/after kind", () => {
  it("uses written.previews only on the first message and falls back to preview.bullets", () => {
    const first = agentMessage(1);
    const second = agentMessage(3);
    const preview = { show: "bullets" as const, bullets: ["Original"] as [string] };
    const mail = {
      messages: [first, second],
      written: {
        title: "Summary",
        message: "Summary",
        writtenBy: "writer",
        previews: { checks: ["Rewritten bullet"] },
      },
    };

    expect(mailCardPreviewBullets(mail, first, "checks", preview)).toEqual(["Rewritten bullet"]);
    expect(mailCardPreviewBullets(mail, second, "checks", preview)).toEqual(["Original"]);
    expect(mailCardPreviewBullets(mail, first, "other", preview)).toEqual(["Original"]);
  });

  it("orders gallery pictures by card subset, pairs mobile variants, skips downloads, and dedupes", () => {
    const msg = agentMessage(1, {
      files: [
        file("desktop.png", { mobile: "mobile.png" }),
        file("mobile.png"),
        file("second.png"),
        file("spec.pdf"),
      ],
    });
    const gallery = mailCardGalleryPictures(msg, [
      "second.png",
      "spec.pdf",
      "desktop.png",
      "second.png",
    ]);
    expect(gallery.map(({ file: f, mobile }) => [f.name, mobile?.name])).toEqual([
      ["second.png", undefined],
      ["desktop.png", "mobile.png"],
    ]);
  });

  it("counts and filters result rows by state and group", () => {
    const counts = mailCardResultCounts(rows);
    expect(counts.total).toBe(4);
    expect(counts.states).toEqual(["failed", "warning", "passed", "info"]);
    expect(counts.groups).toEqual([
      { name: "DB", count: 1 },
      { name: "Web", count: 2 },
      { name: "Mobile", count: 1 },
    ]);
    expect(filterMailResultRows(rows, "warning", "Web").map(({ id }) => id)).toEqual(["r3"]);
    expect(filterMailResultRows(rows, "failed", "Web")).toEqual([]);
  });

  it("classifies before/after pairs into pictures, text, or download", () => {
    const msg = agentMessage(1, {
      files: [
        file("a.png"),
        file("b.png"),
        file("old.md"),
        file("new.txt"),
        file("old.pdf"),
        file("new.pdf"),
      ],
    });
    expect(mailCardBeforeAfterKind(msg, { before: "a.png", after: "b.png" })).toBe("pictures");
    expect(mailCardBeforeAfterKind(msg, { before: "old.md", after: "new.txt" })).toBe("text");
    expect(mailCardBeforeAfterKind(msg, { before: "old.pdf", after: "new.pdf" })).toBe("download");
    expect(mailCardBeforeAfterKind(msg, { before: "a.png", after: "new.txt" })).toBe("download");
    expect(mailCardBeforeAfterKind(msg, { before: "missing.png", after: "b.png" })).toBe(
      "download",
    );
  });
});

describe("card comment target validation (wrong card, row, or message)", () => {
  const m1 = agentMessage(1);
  const m2 = userMessage(2, {
    ...EMPTY_MAIL_REPLY,
    comments: [
      {
        id: "sent-1",
        seq: 1,
        text: "Already sent",
        on: { what: "result", card: "checks", row: "r1" },
      },
    ],
  });
  const m3 = agentMessage(3, {
    cards: {
      checks: {
        title: "Follow-up checks",
        preview: { show: "bullets", bullets: ["Second round"] },
        full: { preset: "results", rows: [{ id: "r1", title: "Retry check", state: "failed" }] },
      },
    },
  });
  const messages: ReadonlyArray<MailMessageView> = [m1, m2, m3];

  it("rejects result comments targeting a missing message, user message, missing card, non-results card, or missing row", () => {
    expect(hasMailResultRow(messages, { seq: 1, card: "checks", row: "r1" })).toBe(true);
    expect(hasMailResultRow(messages, { seq: 99, card: "checks", row: "r1" })).toBe(false);
    expect(hasMailResultRow(messages, { seq: 2, card: "checks", row: "r1" })).toBe(false);
    expect(hasMailResultRow(messages, { seq: 1, card: "missing", row: "r1" })).toBe(false);
    expect(hasMailResultRow(messages, { seq: 1, card: "shots", row: "r1" })).toBe(false);
    expect(hasMailResultRow(messages, { seq: 1, card: "checks", row: "no-row" })).toBe(false);

    for (const bad of [
      { id: "c1", seq: 99, card: "checks", row: "r1", text: "Wrong seq" },
      { id: "c2", seq: 2, card: "checks", row: "r1", text: "User message seq" },
      { id: "c3", seq: 1, card: "ghost", row: "r1", text: "Missing card" },
      { id: "c4", seq: 1, card: "demo", row: "r1", text: "Wrong preset" },
      { id: "c5", seq: 1, card: "checks", row: "ghost-row", text: "Missing row" },
      { id: "c6", seq: 3, card: "checks", row: "r2", text: "Row only exists on seq 1" },
    ]) {
      expect(withMailResultComment(messages, EMPTY_MAIL_REPLY, bad)).toBe(EMPTY_MAIL_REPLY);
    }
  });

  it("rejects html comments targeting a missing message, user message, missing card, or non-html card", () => {
    expect(hasMailHtmlCard(messages, { seq: 1, card: "demo" })).toBe(true);
    expect(hasMailHtmlCard(messages, { seq: 3, card: "demo" })).toBe(false);
    expect(hasMailHtmlCard(messages, { seq: 1, card: "checks" })).toBe(false);
    expect(hasMailHtmlCard(messages, { seq: 2, card: "demo" })).toBe(false);

    for (const bad of [
      { id: "h1", seq: 99, card: "demo", text: "Wrong seq" },
      { id: "h2", seq: 2, card: "demo", text: "User message" },
      { id: "h3", seq: 1, card: "checks", text: "Results preset, not html" },
      { id: "h4", seq: 3, card: "demo", text: "Card only exists on seq 1" },
    ]) {
      expect(withMailHtmlComment(messages, EMPTY_MAIL_REPLY, bad)).toBe(EMPTY_MAIL_REPLY);
    }
  });

  it("refuses to overwrite an existing comment id under a different card, row, or message", () => {
    const first = withMailResultComment(messages, EMPTY_MAIL_REPLY, {
      id: "c1",
      seq: 1,
      card: "checks",
      row: "r1",
      text: "On seq 1 row r1",
    });
    expect(first.comments).toHaveLength(1);

    expect(
      withMailResultComment(messages, first, {
        id: "c1",
        seq: 3,
        card: "checks",
        row: "r1",
        text: "Hijack to seq 3",
      }),
    ).toBe(first);

    expect(
      withMailResultComment(messages, first, {
        id: "c1",
        seq: 1,
        card: "checks",
        row: "r2",
        text: "Hijack to row r2",
      }),
    ).toBe(first);

    const updated = withMailResultComment(messages, first, {
      id: "c1",
      seq: 1,
      card: "checks",
      row: "r1",
      text: "  Edited cleanly  ",
    });
    expect(updated.comments[0]?.text).toBe("Edited cleanly");
  });

  it("keeps same-named cards and rows isolated by message seq, trims/caps text, respects sent ids and max comments", () => {
    const onFirst = withMailResultComment(messages, EMPTY_MAIL_REPLY, {
      id: "c-seq1",
      seq: 1,
      card: "checks",
      row: "r1",
      text: "x".repeat(MAIL_COMMENT_MAX_CHARS + 50),
    });
    const onThird = withMailResultComment(messages, onFirst, {
      id: "c-seq3",
      seq: 3,
      card: "checks",
      row: "r1",
      text: "Third message note",
    });
    expect(onThird.comments[0]?.text).toHaveLength(MAIL_COMMENT_MAX_CHARS);
    expect(
      mailResultCommentsOn(messages, onThird.comments, {
        seq: 1,
        card: "checks",
        row: "r1",
      }).waiting.map((c) => c.id),
    ).toEqual(["c-seq1"]);
    expect(
      mailResultCommentsOn(messages, onThird.comments, {
        seq: 1,
        card: "checks",
        row: "r1",
      }).sent.map((c) => c.id),
    ).toEqual(["sent-1"]);
    expect(
      mailResultCommentsOn(messages, onThird.comments, {
        seq: 3,
        card: "checks",
        row: "r1",
      }).waiting.map((c) => c.id),
    ).toEqual(["c-seq3"]);

    expect(
      withMailResultComment(messages, onThird, {
        id: "sent-1",
        seq: 1,
        card: "checks",
        row: "r1",
        text: "Cannot edit sent",
      }),
    ).toBe(onThird);

    const htmlReply = withMailHtmlComment(messages, onThird, {
      id: "h-seq1",
      seq: 1,
      card: "demo",
      part: "Header",
      quote: "Revenue +12%",
      text: "Verify Q4 number",
    });
    expect(
      mailHtmlCommentsOn(messages, htmlReply.comments, { seq: 1, card: "demo" }).waiting,
    ).toEqual([
      {
        id: "h-seq1",
        seq: 1,
        text: "Verify Q4 number",
        on: { what: "html", card: "demo", part: "Header", quote: "Revenue +12%" },
      },
    ]);

    let full = EMPTY_MAIL_REPLY;
    for (let i = 0; i < MAIL_REPLY_MAX_COMMENTS; i += 1) {
      full = withMailResultComment(messages, full, {
        id: `cap-${i}`,
        seq: 1,
        card: "checks",
        row: "r1",
        text: `Note ${i}`,
      });
    }
    expect(full.comments).toHaveLength(MAIL_REPLY_MAX_COMMENTS);
    expect(
      withMailResultComment(messages, full, {
        id: "cap-over",
        seq: 1,
        card: "checks",
        row: "r1",
        text: "One too many",
      }),
    ).toBe(full);
  });
});
