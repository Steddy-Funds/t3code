import {
  MAIL_DOCUMENT_MAX_BYTES,
  type MailComment,
  type MailDocument,
  type MailFileView,
  type MailMessageView,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  adjacentMailDocuments,
  headingSlug,
  highestDocumentCommentOffset,
  isDisplayableMailDocument,
  mailDocumentCommentCounts,
  mailDocumentFile,
  mailDocumentsOf,
  mailDocumentTitleForComment,
  resolveActiveDocumentIndex,
  splitLongDocument,
  withoutDocumentFiles,
} from "./mailDocuments.ts";
import type { AgentMailMessage } from "./mailReply.ts";
import type { MailTextComment } from "./mailTextComments.ts";

const fileView = (name: string, mimeType = "text/markdown", bytes = 120): MailFileView =>
  ({
    sha256: "a".repeat(64),
    name,
    mimeType,
    bytes,
    state: "here",
  }) as unknown as MailFileView;

const agentMessage = (overrides: Partial<AgentMailMessage> = {}): AgentMailMessage =>
  ({
    id: "m-1",
    seq: 1,
    at: "2026-12-25T20:00:00.000Z",
    by: "agent",
    body: "Summary",
    files: [
      fileView("partitioning.md"),
      fileView("rollout.md"),
      fileView("diagram.png", "image/png"),
      fileView("metrics.csv", "text/csv"),
    ],
    documents: [
      { title: "Partitioning strategy", file: "partitioning.md" },
      { title: "Rollout plan", file: "rollout.md" },
    ],
    ...overrides,
  }) as unknown as AgentMailMessage;

const textComment = (id: string, seq: number, file: string | null, end = 40): MailTextComment => ({
  id,
  seq,
  text: "Note",
  on: {
    what: "text",
    file,
    quote: "Quote",
    start: Math.max(0, end - 10),
    end,
    prefix: "",
    suffix: "",
  },
});

describe("mailDocuments", () => {
  it("strips document files from the message files list and leaves mails without documents untouched", () => {
    const withDocs = agentMessage();
    expect(withoutDocumentFiles(withDocs).files.map(({ name }) => name)).toEqual([
      "diagram.png",
      "metrics.csv",
    ]);

    const { documents: _documents, ...rest } = agentMessage();
    const plain: AgentMailMessage = rest;
    expect(withoutDocumentFiles(plain)).toBe(plain);
    expect(mailDocumentsOf(plain)).toEqual([]);
  });

  it("resolves document selection, backing files, titles, and adjacent navigation", () => {
    const message = agentMessage({
      documents: [
        { title: "Partitioning strategy", file: "partitioning.md" },
        { title: "Rollout plan", file: "rollout.md" },
        { title: "Cost & guardrails", file: "guardrails.md" },
      ],
    });
    const docs = mailDocumentsOf(message);
    expect(resolveActiveDocumentIndex(docs, null)).toBe(0);
    expect(resolveActiveDocumentIndex(docs, "rollout.md")).toBe(1);
    expect(resolveActiveDocumentIndex(docs, "missing.md")).toBe(0);
    expect(resolveActiveDocumentIndex([], null)).toBe(-1);

    expect(mailDocumentFile(message, "partitioning.md")?.name).toBe("partitioning.md");
    expect(mailDocumentFile(message, "guardrails.md")).toBeUndefined();

    expect(mailDocumentTitleForComment([message], textComment("c1", 1, "partitioning.md"))).toBe(
      "Partitioning strategy",
    );
    expect(mailDocumentTitleForComment([message], textComment("c2", 1, null))).toBeNull();
    expect(
      mailDocumentTitleForComment([message], textComment("c3", 2, "partitioning.md")),
    ).toBeNull();

    expect(adjacentMailDocuments(docs, 0)).toEqual({
      previous: null,
      next: { index: 1, document: docs[1] },
    });
    expect(adjacentMailDocuments(docs, 1)).toEqual({
      previous: { index: 0, document: docs[0] },
      next: { index: 2, document: docs[2] },
    });
    expect(adjacentMailDocuments(docs, 2)).toEqual({
      previous: { index: 1, document: docs[1] },
      next: null,
    });
  });

  it("counts waiting and sent comments per document and tracks the highest offset", () => {
    const messages = [
      agentMessage(),
      {
        id: "u-1",
        seq: 2,
        at: "2026-12-25T20:05:00.000Z",
        by: "user",
        reply: {
          text: "",
          answers: {},
          files: [],
          comments: [
            textComment("sent-1", 1, "partitioning.md", 1200),
            textComment("sent-body", 1, null, 50),
            {
              id: "sent-pic",
              seq: 1,
              text: "Pin",
              on: { what: "picture", file: "diagram.png", x: 10, y: 20, pin: 1 },
            },
          ],
        },
        delivery: { reached: "thread" },
      },
    ] as unknown as ReadonlyArray<MailMessageView>;
    const waiting: ReadonlyArray<MailComment> = [
      textComment("wait-1", 1, "partitioning.md", 3400),
      textComment("wait-2", 1, "rollout.md", 220),
      textComment("wait-other-seq", 3, "rollout.md", 9000),
    ];

    const counts = mailDocumentCommentCounts(messages, waiting, 1);
    expect(counts.get("partitioning.md")).toEqual({ waiting: 1, sent: 1 });
    expect(counts.get("rollout.md")).toEqual({ waiting: 1, sent: 0 });
    expect(counts.has("diagram.png")).toBe(false);

    expect(highestDocumentCommentOffset(messages, waiting, 1, "partitioning.md")).toBe(3400);
    expect(highestDocumentCommentOffset(messages, waiting, 1, "rollout.md")).toBe(220);
    expect(highestDocumentCommentOffset(messages, waiting, 1, "guardrails.md")).toBe(0);
  });

  it("splits very long documents on paragraph boundaries outside fenced code blocks", () => {
    const short = "# Short\n\nParagraph.";
    expect(splitLongDocument(short, 100)).toEqual({ shown: short, truncated: false });

    const intro = `${"Intro paragraph. ".repeat(10)}\n\n`;
    const fenced = ["```sql", "SELECT 1;", "", "SELECT 2;", "```", ""].join("\n");
    const tail = `\n${"Tail paragraph. ".repeat(20)}`;
    const doc = `${intro}${fenced}${tail}`;

    const split = splitLongDocument(doc, intro.length + 20);
    expect(split.truncated).toBe(true);
    expect(split.shown).toBe(intro.trimEnd());
    expect(split.shown).not.toContain("```sql");

    const insideFenceTarget = `${"A".repeat(40)}\n\n\`\`\`ts\n${"const x = 1;\n\n".repeat(12)}\`\`\`\n\nAfter fence.`;
    const fenceSplit = splitLongDocument(insideFenceTarget, 120);
    expect(fenceSplit.truncated).toBe(true);
    expect(fenceSplit.shown.endsWith("```")).toBe(true);
    expect(fenceSplit.shown).not.toContain("After fence.");
  });

  it("expands long document previews past existing comment offsets", () => {
    const sections = Array.from(
      { length: 20 },
      (_, i) => `## Section ${i + 1}\n\n${"Word ".repeat(40)}`,
    ).join("\n\n");
    const collapsed = splitLongDocument(sections, 500, 0);
    expect(collapsed.truncated).toBe(true);
    expect(collapsed.shown.length).toBeLessThan(sections.length);

    const expandedForComment = splitLongDocument(sections, 500, 1200);
    expect(expandedForComment.shown.length).toBeGreaterThanOrEqual(1800);

    const allCovered = splitLongDocument(sections, 500, sections.length);
    expect(allCovered).toEqual({ shown: sections, truncated: false });
  });

  it("handles single-line long documents without splitting surrogate pairs", () => {
    const emojiLine = "😀".repeat(60);
    const split = splitLongDocument(emojiLine, 51);
    expect(split.truncated).toBe(true);
    expect(split.shown.length).toBe(50);
    expect([...split.shown]).toHaveLength(25);
  });

  it("excludes non-Markdown and oversized files from documents and keeps them in mail files", () => {
    const message = agentMessage({
      files: [
        fileView("plan.markdown"),
        fileView("exact.md", "text/markdown", MAIL_DOCUMENT_MAX_BYTES),
        fileView("huge.md", "text/markdown", MAIL_DOCUMENT_MAX_BYTES + 1),
        fileView("report.pdf", "application/pdf"),
        fileView("shot.png", "image/png"),
      ],
      documents: [
        { title: "Plan", file: "plan.markdown" },
        { title: "Exact", file: "exact.md" },
        { title: "Huge", file: "huge.md" },
        { title: "Report", file: "report.pdf" },
        { title: "Shot", file: "shot.png" },
      ],
    });

    expect(mailDocumentsOf(message).map(({ file }) => file)).toEqual(["plan.markdown", "exact.md"]);
    expect(withoutDocumentFiles(message).files.map(({ name }) => name)).toEqual([
      "huge.md",
      "report.pdf",
      "shot.png",
    ]);
    expect(
      isDisplayableMailDocument(
        { title: "Report", file: "report.pdf" },
        fileView("report.pdf", "application/pdf"),
      ),
    ).toBe(false);
    expect(
      isDisplayableMailDocument(
        { title: "Huge", file: "huge.md" },
        fileView("huge.md", "text/markdown", MAIL_DOCUMENT_MAX_BYTES + 1),
      ),
    ).toBe(false);
  });

  it("slugifies headings for fragment matching", () => {
    expect(headingSlug("2. Phase 2: Risks & Rollback")).toBe("2-phase-2-risks-rollback");
    expect(headingSlug("  Dual-Write Rollout  ")).toBe("dual-write-rollout");
  });

  it("never requires more than title and file on MailDocument", () => {
    const docs: ReadonlyArray<MailDocument> = [{ title: "Overview", file: "overview.md" }];
    expect(resolveActiveDocumentIndex(docs, "overview.md")).toBe(0);
  });
});
