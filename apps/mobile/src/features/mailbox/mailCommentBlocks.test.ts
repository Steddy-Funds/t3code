import { linkMailFiles } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  isWholeSingleRowTable,
  mailTextCommentLabel,
  markdownTableQuotesMatch,
  parseMarkdownTableQuote,
  type MailTextComment,
} from "@t3tools/client-runtime/state/mailTextComments";
import { IsoDateTime, MailMessageId } from "@t3tools/contracts";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  findMobileHeadingByHash,
  highlightsForRenderedText,
  isWebButtonMailFileHref,
  mailImageDisplayText,
  mailImageQuoteText,
  parseMailCommentDocument,
  resolveMobileTextComments,
  resolveSelectionInProseBlock,
  rewriteDocumentLinkLabels,
  tableFitsAsGrid,
  type MailCommentHeadingBlock,
  type MailCommentProseBlock,
  type MailCommentTableBlock,
} from "./mailCommentBlocks";

const AT = IsoDateTime.make("2026-12-26T00:00:00.000Z");

const SAMPLE_DOC = [
  "## Approach comparison",
  "",
  "Choose the rollout path that keeps migrations safe and rollback quick.",
  "",
  "| Plan | Scope | Risk |",
  "| --- | --- | :---: |",
  "| **Option A — Single pass** | One worker, `4` files | Low |",
  "| **Option B — Split by type** | Two workers, `9` files | Medium |",
  "| **Option C — Rebuild** | Rewrite parser + UI | High |",
  "",
  "## Rollout",
  "",
  "Roll out carefully, then repeat carefully after canary checks.",
].join("\n");

const makeComment = (
  id: string,
  anchor: MailTextComment["on"],
  text = "Looks good",
  seq = 1,
): MailTextComment => ({
  id,
  seq,
  on: anchor,
  text,
});

describe("parseMailCommentDocument and layout decisions", () => {
  it("parses headings, prose, and tables with clean text and exact GFM row quotes", () => {
    const doc = parseMailCommentDocument(SAMPLE_DOC);
    expect(doc.blocks.map((block) => block.kind)).toEqual([
      "heading",
      "prose",
      "table",
      "heading",
      "prose",
    ]);

    const heading = doc.blocks[0] as MailCommentHeadingBlock;
    expect(heading.text).toBe("Approach comparison");
    expect(heading.slug).toBe("approach-comparison");

    const table = doc.blocks[2] as MailCommentTableBlock;
    expect(table.headers.map((h) => h.plain)).toEqual(["Plan", "Scope", "Risk"]);
    expect(table.alignments).toEqual([null, null, "center"]);
    expect(table.rows).toHaveLength(3);
    expect(table.rows[1]!.cells.map((c) => c.plain)).toEqual([
      "Option B — Split by type",
      "Two workers, 9 files",
      "Medium",
    ]);
    expect(table.rows[1]!.quote).toBe(
      [
        "| Plan | Scope | Risk |",
        "| --- | --- | :---: |",
        "| **Option B — Split by type** | Two workers, `9` files | Medium |",
      ].join("\n"),
    );
  });

  it("keeps narrow 2-3 column tables as tables and stacks wide or 4+ column tables as cards", () => {
    const wideDoc = parseMailCommentDocument(SAMPLE_DOC);
    const wideTable = wideDoc.blocks[2] as MailCommentTableBlock;
    expect(tableFitsAsGrid(wideTable, 358)).toBe(false);

    const narrowDoc = parseMailCommentDocument(
      [
        "| Item | Qty | Cost |",
        "| --- | ---: | ---: |",
        "| Tea | 2 | $6 |",
        "| Milk | 1 | $4 |",
      ].join("\n"),
    );
    const narrowTable = narrowDoc.blocks[0] as MailCommentTableBlock;
    expect(tableFitsAsGrid(narrowTable, 358)).toBe(true);

    const fourColDoc = parseMailCommentDocument(
      ["| A | B | C | D |", "| - | - | - | - |", "| 1 | 2 | 3 | 4 |"].join("\n"),
    );
    const fourColTable = fourColDoc.blocks[0] as MailCommentTableBlock;
    expect(tableFitsAsGrid(fourColTable, 600)).toBe(false);
  });

  it("rewrites bare document filenames in mail-file link labels to agent titles", () => {
    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000101"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "",
      files: [
        {
          sha256: "sha-plan",
          name: "plan.md",
          mimeType: "text/markdown",
          bytes: 100,
          state: "here",
        },
      ],
      documents: [{ file: "plan.md", title: "Migration plan" }],
    } as unknown as AgentMailMessage;

    const input =
      "Read [plan.md](t3-context://v1/mail-file/0) and [the full rollout](t3-context://v1/mail-file/0), not `plan.md`.";
    expect(rewriteDocumentLinkLabels(input, message)).toBe(
      "Read [Migration plan](t3-context://v1/mail-file/0) and [the full rollout](t3-context://v1/mail-file/0), not `plan.md`.",
    );
  });

  it("finds headings by exact and compact hash slug", () => {
    const doc = parseMailCommentDocument("## Step 1: Rollout & Canary\n\nBody.");
    expect(findMobileHeadingByHash(doc.blocks, "step-1-rollout--canary")?.text).toBe(
      "Step 1: Rollout & Canary",
    );
    expect(findMobileHeadingByHash(doc.blocks, "step-1-rollout-canary")?.text).toBe(
      "Step 1: Rollout & Canary",
    );
    expect(findMobileHeadingByHash(doc.blocks, "missing")).toBeNull();
  });

  it("keeps an image-only heading instead of dropping it", () => {
    const doc = parseMailCommentDocument("## ![diagram](t3-context://v1/mail-file/0)\n\nAfter.");
    expect(doc.blocks.map((block) => block.kind)).toEqual(["heading", "prose"]);
  });

  it("preserves leading indentation of an indented code block right after a heading or table", () => {
    const afterHeading = parseMailCommentDocument(
      "## Example\n\n    const x = 1;\n    const y = 2;",
    );
    const headingProse = afterHeading.blocks[1] as MailCommentProseBlock;
    expect(headingProse.markdown).toBe("    const x = 1;\n    const y = 2;");

    const afterTable = parseMailCommentDocument(
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n\n    const z = 3;\n    const w = 4;",
    );
    const tableProse = afterTable.blocks[1] as MailCommentProseBlock;
    expect(tableProse.markdown).toBe("    const z = 3;\n    const w = 4;");
  });
});

describe("cross-platform anchor parity (Phone <-> Web through shared code)", () => {
  it("Phone -> Web: phone-created heading, table row, and passage anchors resolve via shared selectors and table matchers", () => {
    const doc = parseMailCommentDocument(SAMPLE_DOC);
    const heading = doc.blocks[0] as MailCommentHeadingBlock;
    const table = doc.blocks[2] as MailCommentTableBlock;
    const row = table.rows[1]!;
    const rolloutProse = doc.blocks[4] as MailCommentProseBlock;

    // 1. Heading anchor resolves via shared findAssistantCitationText + mailTextCommentLabel
    const foundHeading = findAssistantCitationText(doc.fullPlainText, {
      text: heading.anchor.quote,
      start: heading.anchor.start,
      end: heading.anchor.end,
      prefix: heading.anchor.prefix,
      suffix: heading.anchor.suffix,
    });
    expect(foundHeading).not.toBeNull();
    expect(doc.fullPlainText.slice(foundHeading!.start, foundHeading!.end)).toBe(
      "Approach comparison",
    );
    expect(mailTextCommentLabel(heading.anchor)).toEqual({
      kind: "heading",
      label: "Approach comparison",
    });

    // 2. Table row anchor matches shared GFM parser, isWholeSingleRowTable === false, and label
    const parsedTable = parseMarkdownTableQuote(row.anchor.quote);
    expect(parsedTable).not.toBeNull();
    expect(isWholeSingleRowTable(row.anchor, parsedTable!)).toBe(false);
    expect(
      markdownTableQuotesMatch(
        row.anchor.quote,
        "| Plan | Scope | Risk |\n| --- | --- | --- |\n| Option B — Split by type | Two workers, 9 files | Medium |",
      ),
    ).toBe(true);
    expect(mailTextCommentLabel(row.anchor)).toEqual({
      kind: "row",
      label: "Option B — Split by type",
    });

    // 3. Duplicate passage in prose narrowed via rendered block offsets resolves to the 2nd occurrence
    const text = rolloutProse.plainText;
    const secondStart = text.lastIndexOf("carefully");
    const choices = resolveSelectionInProseBlock(
      doc,
      rolloutProse,
      { text: "carefully", start: secondStart, end: secondStart + "carefully".length },
      { text, blocks: [{ start: 0, end: text.length }] },
    );
    expect(choices).toHaveLength(1);
    const passageAnchor = choices[0]!.anchor;
    expect(passageAnchor.heading).toBe("Rollout");
    expect(passageAnchor.prefix).toContain("repeat");
    const foundPassage = findAssistantCitationText(doc.fullPlainText, {
      text: passageAnchor.quote,
      start: passageAnchor.start,
      end: passageAnchor.end,
      prefix: passageAnchor.prefix,
      suffix: passageAnchor.suffix,
    });
    expect(foundPassage).not.toBeNull();
    expect(foundPassage!.start).toBe(doc.fullPlainText.lastIndexOf("carefully"));
  });

  it("Web -> Phone: web-captured heading, single-row & multi-row table, whole-table, and duplicate-passage anchors resolve on phone", () => {
    const singleRowMd = [
      "## Budget",
      "",
      "Check the total carefully and confirm carefully.",
      "",
      "| Item | Cost |",
      "| --- | --- |",
      "| Compute | $42 |",
    ].join("\n");
    const doc = parseMailCommentDocument(singleRowMd);
    const headingBlock = doc.blocks[0] as MailCommentHeadingBlock;
    const proseBlock = doc.blocks[1] as MailCommentProseBlock;
    const tableBlock = doc.blocks[2] as MailCommentTableBlock;

    // Simulate web's captureMailSelectionAnchor / captureMailSectionAnchor output
    const headingSelector = createAssistantTextSelector(
      doc.fullPlainText,
      headingBlock.plainStart,
      headingBlock.plainEnd,
    )!;
    const secondCarefullyIdx = doc.fullPlainText.lastIndexOf("carefully");
    const passageSelector = createAssistantTextSelector(
      doc.fullPlainText,
      secondCarefullyIdx,
      secondCarefullyIdx + "carefully".length,
    )!;
    const rowSelector = createAssistantTextSelector(
      doc.fullPlainText,
      tableBlock.rows[0]!.plainStart,
      tableBlock.rows[0]!.plainEnd,
    )!;
    const wholeTableSelector = createAssistantTextSelector(
      doc.fullPlainText,
      tableBlock.tablePlainStart,
      tableBlock.tablePlainEnd,
    )!;

    const webHeading = makeComment("c-head", {
      what: "text",
      file: null,
      heading: "Budget",
      quote: headingSelector.text,
      start: headingSelector.start,
      end: headingSelector.end,
      prefix: headingSelector.prefix,
      suffix: headingSelector.suffix,
    });
    const webPassage = makeComment("c-passage", {
      what: "text",
      file: null,
      heading: "Budget",
      quote: passageSelector.text,
      start: passageSelector.start,
      end: passageSelector.end,
      prefix: passageSelector.prefix,
      suffix: passageSelector.suffix,
    });
    // Row comment on a single-row table (start points to row body, after header cells)
    const webRow = makeComment("c-row", {
      what: "text",
      file: null,
      heading: "Budget",
      quote: "| Item | Cost |\n| --- | --- |\n| Compute | $42 |",
      start: rowSelector.start,
      end: rowSelector.end,
      prefix: rowSelector.prefix,
      suffix: rowSelector.suffix,
    });
    // Whole-table comment on the same single-row table (start points to header cells)
    const webWholeTable = makeComment("c-table", {
      what: "text",
      file: null,
      heading: "Budget",
      quote: "| Item | Cost |\n| --- | --- |\n| Compute | $42 |",
      start: wholeTableSelector.start,
      end: wholeTableSelector.end,
      prefix: wholeTableSelector.prefix,
      suffix: wholeTableSelector.suffix,
    });
    // Unmatched comment (e.g., from another version of text) stays unresolved, never dropped
    const webMissing = makeComment("c-missing", {
      what: "text",
      file: null,
      quote: "text that no longer appears anywhere",
      start: 0,
      end: 36,
      prefix: "",
      suffix: "",
    });

    const resolved = resolveMobileTextComments(doc, [
      { comment: webHeading, sent: false },
      { comment: webPassage, sent: false },
      { comment: webRow, sent: true },
      { comment: webWholeTable, sent: false },
      { comment: webMissing, sent: false },
    ]);

    expect(resolved.headingComments.get(headingBlock.id)?.map((e) => e.comment.id)).toEqual([
      "c-head",
    ]);
    expect(resolved.proseComments.get(proseBlock.id)?.map((e) => e.comment.id)).toEqual([
      "c-passage",
    ]);
    expect(resolved.rowComments.get(tableBlock.rows[0]!.id)?.map((e) => e.comment.id)).toEqual([
      "c-row",
    ]);
    expect(resolved.tableComments.get(tableBlock.id)?.map((e) => e.comment.id)).toEqual([
      "c-table",
    ]);
    expect(resolved.unresolved.map((e) => e.comment.id)).toEqual(["c-missing"]);

    // Highlights in prose block point to the 2nd "carefully", not the 1st
    const highlights = highlightsForRenderedText(
      proseBlock.plainText,
      resolved.proseComments.get(proseBlock.id)!,
      "c-passage",
      { passive: "#passive", active: "#active", sent: "#sent" },
    );
    expect(highlights).toEqual([
      {
        start: proseBlock.plainText.lastIndexOf("carefully"),
        end: proseBlock.plainText.lastIndexOf("carefully") + "carefully".length,
        color: "#active",
        borderRadius: 4,
      },
    ]);
  });

  it("keeps duplicate passages ambiguous when rendered offsets cannot disambiguate so UI asks the user", () => {
    const doc = parseMailCommentDocument("Check retry, then retry again.");
    const prose = doc.blocks[0] as MailCommentProseBlock;
    const choices = resolveSelectionInProseBlock(doc, prose, {
      text: "retry",
      start: 0,
      end: 5,
    });
    expect(choices).toHaveLength(2);
    expect(choices[0]!.anchor.start).toBeLessThan(choices[1]!.anchor.start);
  });

  it("never misattributes identical table rows across two sections when prefix/suffix is empty", () => {
    const duplicateTables = [
      "## Alpha",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| Same | Row |",
      "",
      "## Beta",
      "",
      "| Key | Value |",
      "| --- | --- |",
      "| Same | Row |",
    ].join("\n");
    const doc = parseMailCommentDocument(duplicateTables);
    const ambiguous = makeComment("c-ambiguous", {
      what: "text",
      file: null,
      quote: "| Key | Value |\n| --- | --- |\n| Same | Row |",
      start: 20,
      end: 28,
      prefix: "",
      suffix: "",
    });
    const resolved = resolveMobileTextComments(doc, [{ comment: ambiguous, sent: false }]);
    expect(resolved.rowComments.size).toBe(0);
    expect(resolved.unresolved.map((e) => e.comment.id)).toEqual(["c-ambiguous"]);
  });

  it("omits only web-button mail-file link labels (documents with opener and inline pictures) while keeping download and web links, and maps highlights back to rendered text", () => {
    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000199"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "",
      files: [
        {
          sha256: "a".repeat(64),
          name: "plan.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "here",
        },
        {
          sha256: "b".repeat(64),
          name: "shot.png",
          mimeType: "image/png",
          bytes: 80,
          state: "here",
        },
        {
          sha256: "c".repeat(64),
          name: "report.pdf",
          mimeType: "application/pdf",
          bytes: 80,
          state: "here",
        },
      ],
      documents: [{ file: "plan.md", title: "Architecture" }],
    } as unknown as AgentMailMessage;

    const raw = [
      "See [plan.md](plan.md), [shot](shot.png), [report](report.pdf), and [docs](https://example.com) for the steps.",
      "",
      "| Option | Details |",
      "| --- | --- |",
      "| A | See [plan.md](plan.md) and [report](report.pdf) |",
    ].join("\n");
    const linked = linkMailFiles(raw, message.files);
    const md = rewriteDocumentLinkLabels(linked.text, message);

    expect(isWebButtonMailFileHref(message, "t3-context://v1/mail-file/0", true)).toBe(true);
    expect(isWebButtonMailFileHref(message, "t3-context://v1/mail-file/0", false)).toBe(false);
    expect(isWebButtonMailFileHref(message, "t3-context://v1/mail-file/1", true)).toBe(true);
    expect(isWebButtonMailFileHref(message, "t3-context://v1/mail-file/2", true)).toBe(false);
    expect(isWebButtonMailFileHref(message, "https://example.com", true)).toBe(false);

    const doc = parseMailCommentDocument(md, {
      omitLinkLabel: (href) => isWebButtonMailFileHref(message, href, true),
      imageQuoteText: (href) => mailImageQuoteText(message, href, true),
      imageDisplayText: (href) => mailImageDisplayText(message, href),
    });
    const prose = doc.blocks[0] as MailCommentProseBlock;
    const table = doc.blocks[1] as MailCommentTableBlock;

    // Document and inline-picture button labels are omitted; download and web link labels remain
    expect(prose.plainText).toBe("See , , report, and docs for the steps.");
    expect(prose.displayPlainText).toBe("See Architecture, shot, report, and docs for the steps.");
    expect(table.rows[0]!.quote).toBe(
      "| Option | Details |\n| --- | --- |\n| A | See and report |",
    );

    // Web -> Phone comment spanning the omitted document link resolves and highlights the rendered display text
    const webComment = makeComment("c-web-span", {
      what: "text",
      file: null,
      quote: "See , , report",
      start: 0,
      end: 14,
      prefix: "",
      suffix: ", and docs for the steps.",
    });
    const resolved = resolveMobileTextComments(doc, [{ comment: webComment, sent: false }]);
    expect(resolved.proseComments.get(prose.id)?.map((e) => e.comment.id)).toEqual(["c-web-span"]);
    const highlights = highlightsForRenderedText(
      prose.displayPlainText,
      resolved.proseComments.get(prose.id)!,
      "c-web-span",
      { passive: "#p", active: "#a", sent: "#s" },
      prose,
    );
    expect(highlights).toHaveLength(1);
    expect(prose.displayPlainText.slice(highlights[0]!.start, highlights[0]!.end)).toBe(
      "See Architecture, shot, report",
    );
  });

  it("leaves out mail-file picture alt text in row quotes, includes file captions, escapes numbered headings, and places image-only heading comments", () => {
    const message: AgentMailMessage = {
      id: MailMessageId.make("00000000-0000-4000-8000-000000000205"),
      seq: 1,
      at: AT,
      by: "agent",
      body: "",
      files: [
        {
          sha256: "a".repeat(64),
          name: "a.png",
          mimeType: "image/png",
          bytes: 80,
          state: "here",
        },
        {
          sha256: "b".repeat(64),
          name: "b.png",
          mimeType: "image/png",
          bytes: 80,
          caption: "Before deploy",
          state: "here",
        },
        {
          sha256: "c".repeat(64),
          name: "plan.md",
          mimeType: "text/markdown",
          bytes: 80,
          state: "here",
        },
      ],
      documents: [{ file: "plan.md", title: "Rollout Plan" }],
    } as unknown as AgentMailMessage;

    const raw = [
      "# ![](a.png)",
      "",
      "Compare against a.png before shipping.",
      "",
      "## 1. See [plan.md](plan.md)",
      "",
      "| Option | Look |",
      "| --- | --- |",
      "| A | ![a](a.png) |",
      "| B | ![b](b.png) |",
    ].join("\n");
    const linked = linkMailFiles(raw, message.files);
    const md = rewriteDocumentLinkLabels(linked.text, message);

    const doc = parseMailCommentDocument(md, {
      omitLinkLabel: (href) => isWebButtonMailFileHref(message, href, true),
      imageQuoteText: (href) => mailImageQuoteText(message, href, true),
      imageDisplayText: (href) => mailImageDisplayText(message, href),
    });
    const imageHeading = doc.blocks[0] as MailCommentHeadingBlock;
    const prose = doc.blocks[1]!;
    const numberedHeading = doc.blocks[2] as MailCommentHeadingBlock;
    const table = doc.blocks[3] as MailCommentTableBlock;

    expect(imageHeading.anchor.quote).toBe("a.png");
    const imageHeadingComment = makeComment("c-img-heading", {
      what: "text",
      file: null,
      ...imageHeading.anchor,
    });
    const proseStart = doc.fullPlainText.indexOf("a.png");
    expect(proseStart).toBeGreaterThanOrEqual(0);
    const proseSelector = createAssistantTextSelector(
      doc.fullPlainText,
      proseStart,
      proseStart + "a.png".length,
    )!;
    const proseFileComment = makeComment("c-prose-file", {
      what: "text",
      file: null,
      quote: proseSelector.text,
      start: proseSelector.start,
      end: proseSelector.end,
      prefix: proseSelector.prefix,
      suffix: proseSelector.suffix,
    });
    const resolvedImageHeading = resolveMobileTextComments(doc, [
      { comment: imageHeadingComment, sent: false },
      { comment: proseFileComment, sent: false },
    ]);
    expect(
      resolvedImageHeading.headingComments.get(imageHeading.id)?.map((e) => e.comment.id),
    ).toEqual(["c-img-heading"]);
    expect(resolvedImageHeading.proseComments.get(prose.id)?.map((e) => e.comment.id)).toEqual([
      "c-prose-file",
    ]);
    expect(resolvedImageHeading.unresolved).toEqual([]);

    // Numbered heading with link escapes leading `1.` so it isn't rendered as an ordered list
    expect(numberedHeading.markdown).toMatch(/^1\\\.\s+See\s+\[Rollout Plan\]/);

    // Row quotes omit alt text for mail-file images and include caption when present
    expect(table.rows[0]!.quote).toBe("| Option | Look |\n| --- | --- |\n| A |  |");
    expect(table.rows[1]!.quote).toBe("| Option | Look |\n| --- | --- |\n| B | Before deploy |");
  });
});
