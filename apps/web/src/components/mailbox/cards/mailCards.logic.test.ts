import {
  MailDetail,
  type MailMessageView,
  type MailReply,
  type MailResultRow,
} from "@t3tools/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeWorkspaceCardParams,
  filterMailResultRows,
  isMailCardHref,
  mailCardBeforeAfterKind,
  mailCardGalleryPictures,
  mailCardPreviewBullets,
  mailCardResultCounts,
  mailHtmlCommentsOn,
  mailResultCommentsOn,
  parseMailCardHref,
  withMailHtmlComment,
  withMailResultComment,
} from "./mailCards.logic";

const decodeMessages = Schema.decodeUnknownSync(MailDetail.fields.messages);

const file = (name: string, mimeType: string, mobile?: string) => ({
  sha256: "a".repeat(64),
  name,
  mimeType,
  bytes: 42,
  state: "here",
  ...(mobile === undefined ? {} : { mobile }),
});

const messages: ReadonlyArray<MailMessageView> = decodeMessages([
  {
    id: "3f2b8c1e-5d4a-4c6b-9e7f-1a2b3c4d5e6f",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: "See [checks](card:checks)",
    files: [
      file("first.png", "image/png", "first-mobile.png"),
      file("first-mobile.png", "image/png"),
      file("second.png", "image/png"),
      file("before.md", "text/markdown"),
      file("after.md", "text/markdown"),
      file("page.html", "text/html"),
    ],
  },
]);

const emptyReply: MailReply = { text: "", answers: {}, comments: [], files: [] };

describe("card link href parsing", () => {
  it("parses valid card: ids and catches invalid or unknown card: hrefs", () => {
    expect(isMailCardHref("card:checks")).toBe(true);
    expect(isMailCardHref("CARD:checks")).toBe(true);
    expect(isMailCardHref("https://example.com")).toBe(false);
    expect(parseMailCardHref("card:checks_1-a")).toBe("checks_1-a");
    expect(parseMailCardHref("card:bad id")).toBeNull();
    expect(parseMailCardHref("card:")).toBeNull();
    expect(parseMailCardHref("CARD:checks")).toBeNull();
    expect(decodeWorkspaceCardParams("1", "checks")).toEqual({ seq: 1, cardId: "checks" });
    expect(decodeWorkspaceCardParams("0", "checks")).toBeNull();
    expect(decodeWorkspaceCardParams("1", "../etc")).toBeNull();
  });
});

describe("preview bullets with Neon writer", () => {
  it("uses written previews on the first message and agent bullets otherwise", () => {
    const mail = {
      messages,
      written: {
        title: "Summary",
        message: "Body",
        writtenBy: "gemini-4-neon",
        previews: { checks: ["Neon bullet 1", "Neon bullet 2"] },
      },
    };
    const preview = { show: "bullets", bullets: ["Agent bullet"] } as const;
    expect(mailCardPreviewBullets(mail, { seq: 1 }, "checks", preview)).toEqual([
      "Neon bullet 1",
      "Neon bullet 2",
    ]);
    expect(mailCardPreviewBullets(mail, { seq: 1 }, "other", preview)).toEqual(["Agent bullet"]);
    expect(mailCardPreviewBullets(mail, { seq: 1 }, "toString", preview)).toEqual(["Agent bullet"]);
    expect(mailCardPreviewBullets(mail, { seq: 3 }, "checks", preview)).toEqual(["Agent bullet"]);
  });
});

describe("card presets logic", () => {
  const first = messages[0]!;
  if (first.by !== "agent") throw new Error("expected agent message");

  it("orders gallery card pictures as named and attaches mobile versions", () => {
    const selected = mailCardGalleryPictures(first, ["second.png", "first.png"]);
    expect(
      selected.map(({ file: item, mobile }) =>
        mobile === undefined ? item.name : `${item.name}+${mobile.name}`,
      ),
    ).toEqual(["second.png", "first.png+first-mobile.png"]);
  });

  it("counts and filters results rows by state and group", () => {
    const rows: ReadonlyArray<MailResultRow> = [
      { id: "r1", title: "Retry dedupe", state: "passed", group: "Retries" },
      { id: "r2", title: "Timeout", state: "failed", group: "Retries" },
      { id: "r3", title: "Slow query", state: "warning", group: "Ordering" },
    ];
    const counts = mailCardResultCounts(rows);
    expect(counts.total).toBe(3);
    expect(counts.states).toEqual(["failed", "warning", "passed"]);
    expect(counts.groups).toEqual([
      { name: "Retries", count: 2 },
      { name: "Ordering", count: 1 },
    ]);
    expect(filterMailResultRows(rows, "failed", null).map(({ id }) => id)).toEqual(["r2"]);
    expect(filterMailResultRows(rows, "all", "Retries").map(({ id }) => id)).toEqual(["r1", "r2"]);
    expect(filterMailResultRows(rows, "passed", "Retries").map(({ id }) => id)).toEqual(["r1"]);
  });

  it("distinguishes picture pairs from markdown text pairs", () => {
    expect(mailCardBeforeAfterKind(first, { before: "first.png", after: "second.png" })).toBe(
      "pictures",
    );
    expect(mailCardBeforeAfterKind(first, { before: "before.md", after: "after.md" })).toBe("text");
  });
});

describe("result and html comments in reply draft", () => {
  it("adds, updates, and reads result and html comments", () => {
    const withResult = withMailResultComment(messages, emptyReply, {
      id: "c1",
      seq: 1,
      card: "checks",
      row: "r1",
      text: "Extend window to 72h",
    });
    const updatedResult = withMailResultComment(messages, withResult, {
      id: "c1",
      seq: 1,
      card: "checks",
      row: "r1",
      text: "Extend window to 48h",
    });
    expect(
      mailResultCommentsOn(messages, updatedResult.comments, { seq: 1, card: "checks", row: "r1" })
        .waiting,
    ).toHaveLength(1);
    expect(updatedResult.comments[0]?.text).toBe("Extend window to 48h");

    const withHtml = withMailHtmlComment(messages, updatedResult, {
      id: "c2",
      seq: 1,
      card: "chart",
      part: "header",
      quote: "Latency chart",
      text: "Check p99 too",
    });
    expect(
      mailHtmlCommentsOn(messages, withHtml.comments, { seq: 1, card: "chart" }).waiting,
    ).toEqual([
      {
        id: "c2",
        seq: 1,
        text: "Check p99 too",
        on: { what: "html", card: "chart", part: "header", quote: "Latency chart" },
      },
    ]);
  });
});
