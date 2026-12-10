import { describe, expect, it } from "vite-plus/test";

import {
  computeDocDiffView,
  extractDocFencesFromText,
  extractThreadDocFences,
  isDocFenceLanguage,
  isSafeDocLinkHref,
  parseDocBlocks,
  parseDocFenceMeta,
  renderDocCleanHtml,
  resolveThreadDocBase,
  splitDocFenceBody,
  tokenizeInline,
  tokensToText,
} from "./docDiff.ts";

describe("docDiff metadata and fence parsing", () => {
  it("recognizes doc and docdiff fence languages", () => {
    expect(isDocFenceLanguage("doc")).toBe(true);
    expect(isDocFenceLanguage("DOC")).toBe(true);
    expect(isDocFenceLanguage("docdiff")).toBe(true);
    expect(isDocFenceLanguage("diff")).toBe(false);
    expect(isDocFenceLanguage("markdown")).toBe(false);
    expect(isDocFenceLanguage(undefined)).toBe(false);
  });

  it("parses title, version, thread base, file base with revision, and bare filename", () => {
    expect(parseDocFenceMeta('title="Launch Post" version=v3 base=v2')).toEqual({
      title: "Launch Post",
      version: "v3",
      base: { kind: "thread", ref: "v2" },
    });

    expect(parseDocFenceMeta("title='Refund Policy' base=file:docs/refund.md@HEAD")).toEqual({
      title: "Refund Policy",
      version: null,
      base: { kind: "file", path: "docs/refund.md", revision: "HEAD" },
    });

    expect(parseDocFenceMeta("policy.md base=file:docs/policy.md")).toEqual({
      title: "policy.md",
      version: null,
      base: { kind: "file", path: "docs/policy.md", revision: null },
    });

    expect(parseDocFenceMeta(undefined)).toEqual({
      title: null,
      version: null,
      base: { kind: "none" },
    });
  });

  it("splits inline <<<before ... >>> sections including incomplete streams", () => {
    const complete = splitDocFenceBody("<<<before\nOld line\n>>>\nNew line\n");
    expect(complete).toEqual({
      inlineBefore: "Old line",
      after: "New line",
      beforeComplete: true,
    });

    const streamingBefore = splitDocFenceBody("<<<before\nOld line still typing");
    expect(streamingBefore).toEqual({
      inlineBefore: "Old line still typing",
      after: "",
      beforeComplete: false,
    });

    const plain = splitDocFenceBody("Just a new document\n");
    expect(plain).toEqual({
      inlineBefore: null,
      after: "Just a new document",
      beforeComplete: true,
    });
  });

  it("extracts doc fences across messages and resolves explicit and implicit bases", () => {
    const m1 = [
      "Here is v2:",
      '```doc title="Launch Post" version=v2',
      "Original v2 copy.",
      "```",
    ].join("\n");
    const m2 = [
      "Revised:",
      '```doc title="Launch Post" version=v3 base=v2',
      "Updated v3 copy.",
      "```",
    ].join("\n");
    const m3 = ["Another pass:", '```doc title="Launch Post"', "Updated v4 copy.", "```"].join(
      "\n",
    );

    const entries = extractThreadDocFences([
      { id: "m1", text: m1 },
      { id: "m2", text: m2 },
      { id: "m3", text: m3 },
    ]);
    expect(entries).toHaveLength(3);

    const explicit = resolveThreadDocBase({
      entries,
      currentMessageId: "m2",
      currentFenceIndex: 0,
      meta: parseDocFenceMeta('title="Launch Post" version=v3 base=v2'),
      currentBody: "Updated v3 copy.",
    });
    expect(explicit).toMatchObject({
      before: "Original v2 copy.",
      baseVersion: "v2",
      sourceMessageId: "m1",
      implicit: false,
    });

    const implicit = resolveThreadDocBase({
      entries,
      currentMessageId: "m3",
      currentFenceIndex: 0,
      meta: parseDocFenceMeta('title="Launch Post"'),
      currentBody: "Updated v4 copy.",
    });
    expect(implicit).toMatchObject({
      before: "Updated v3 copy.",
      baseVersion: "v3",
      sourceMessageId: "m2",
      implicit: true,
    });

    // Does not match fences inside non-doc code blocks.
    const nested = extractDocFencesFromText("~~~~markdown\n```doc\nignored\n```\n~~~~");
    expect(nested).toHaveLength(0);
  });
});

describe("docDiff inline, block, and adaptive prose diffing", () => {
  it("sanitizes unsafe link schemes while keeping safe links", () => {
    expect(isSafeDocLinkHref("https://example.com")).toBe(true);
    expect(isSafeDocLinkHref("mailto:a@example.com")).toBe(true);
    expect(isSafeDocLinkHref("#section")).toBe(true);
    expect(isSafeDocLinkHref("javascript:alert(1)")).toBe(false);
    expect(isSafeDocLinkHref("data:text/html,hi")).toBe(false);

    const tokens = tokenizeInline(
      "Click [safe](https://example.com) and [bad](javascript:alert(1))",
    );
    expect(tokens.find((t) => t.text === "safe")?.marks.href).toBe("https://example.com");
    expect(tokens.find((t) => t.text === "bad")?.marks.href).toBeNull();
  });

  it("detects formatting-only changes, folds unchanged sections, and diffs lists and tables", () => {
    const before = [
      "## Refund Eligibility",
      "",
      "Customers may request a full refund within 14 calendar days of purchase. Requests after are reviewed manually.",
      "",
      "### Billing Contacts",
      "",
      "Email billing@example.com during business hours.",
      "",
      "### Covered Cases",
      "",
      "- Duplicate charges are refunded within 48 hours.",
      "- Wire transfer refunds incur a $25 fee.",
      "- Policy violations are not eligible.",
      "",
      "### Processing Times",
      "",
      "| Payment Method | Refund Timeline |",
      "| --- | --- |",
      "| Credit Card | 3–5 business days |",
      "| Account Credit | Instant |",
    ].join("\n");

    const after = [
      "## Refund & Credit Eligibility",
      "",
      "Customers may request a full refund within **30 calendar days** of purchase. Requests after are eligible for prorated credit.",
      "",
      "### Billing Contacts",
      "",
      "Email billing@example.com during business hours.",
      "",
      "### Covered Cases",
      "",
      "- Duplicate charges are refunded within 24 hours.",
      "- Annual plans receive a prorated credit.",
      "- Policy violations are not eligible.",
      "",
      "### Processing Times",
      "",
      "| Payment Method | Refund Timeline |",
      "| --- | --- |",
      "| Credit Card | 1–2 business days |",
      "| Account Credit | Instant |",
    ].join("\n");

    const view = computeDocDiffView({ before, after, mode: "changes", streaming: false });
    expect(view.hasDiff).toBe(true);
    expect(view.units.length).toBeGreaterThanOrEqual(6);

    // Billing Contacts is completely unchanged and folds to its heading row.
    const billing = view.sections.find(
      (section) => section.heading && tokensToText(section.heading.inline) === "Billing Contacts",
    );
    expect(billing?.foldable).toBe(true);

    // Combined word + formatting edit on "14 calendar days" -> "**30 calendar days**" emits a
    // single inline "was" unit with separate insertion and formatting runs.
    const introPara = view.sections[0]?.items[1];
    expect(introPara?.kind).toBe("mod-para");
    if (introPara?.kind === "mod-para") {
      const unitSeg = introPara.segments.find((seg) => seg.kind === "unit");
      expect(unitSeg?.kind).toBe("unit");
      if (unitSeg?.kind === "unit") {
        expect(unitSeg.runs.map((run) => run.kind)).toEqual(["ins", "fmt"]);
      }
    }

    // Pure formatting-only change is classified as bold-added.
    const fmtOnly = computeDocDiffView({
      before: "Full refund within 14 calendar days.",
      after: "Full refund within **14 calendar days**.",
      mode: "changes",
      streaming: false,
    });
    const boldAdded = fmtOnly.units.find(
      (unit) => unit.scope === "inline" && unit.kind === "bold-added",
    );
    expect(boldAdded).toBeDefined();
    expect(boldAdded?.newText).toContain("14 calendar days");

    // Clean mode exposes zero folded sections while preserving unit counts for header navigation.
    const clean = computeDocDiffView({ before, after, mode: "clean", streaming: false });
    expect(clean.sections.every((section) => !section.foldable)).toBe(true);
    expect(clean.units.length).toBe(view.units.length);
  });

  it("escalates high-churn paragraphs to rewrite blocks and pins changed facts", () => {
    const before =
      "Scheduled downtime alert: We are shutting down the API cluster on Saturday, Dec 12 at 11:00 PM ET for mandatory database migration work. All requests will fail with 503 errors for roughly 45 minutes.";
    const after =
      "Scheduled maintenance: We'll pause API traffic on Sunday, Dec 13 at 2:00 AM ET for a routine database upgrade. Requests will briefly pause for about 20 minutes.";

    const view = computeDocDiffView({ before, after, mode: "changes", streaming: false });
    const rewrite = view.sections[0]?.items[0];
    expect(rewrite?.kind).toBe("rewrite");
    if (rewrite?.kind === "rewrite") {
      const pinnedNew = rewrite.newFactTokens.filter((t) => t.isFact).map((t) => t.token.text);
      expect(pinnedNew).toContain("Sunday");
      expect(pinnedNew).toContain("13");
      expect(pinnedNew).toContain("2:00");
      expect(pinnedNew).toContain("20");
    }
  });

  it("holds back matching prefixes during streaming so unchanged sections never flash", () => {
    const before = [
      "## Intro",
      "",
      "Old intro line.",
      "",
      "### Unchanged",
      "",
      "Stays identical across versions.",
    ].join("\n");
    const midStream = [
      "## Intro",
      "",
      "New intro line.",
      "",
      "### Unchanged",
      "",
      "Stays identical",
    ].join("\n");

    const view = computeDocDiffView({ before, after: midStream, mode: "changes", streaming: true });
    expect(view.streaming).toBe(true);
    const tail = view.sections.at(-1);
    expect(tail?.items[0]?.kind).toBe("pending-caret");

    const awaitingBefore = computeDocDiffView({
      before: null,
      after: "",
      mode: "changes",
      streaming: true,
      beforeComplete: false,
    });
    expect(awaitingBefore.awaitingBefore).toBe(true);
    expect(awaitingBefore.hasDiff).toBe(false);
  });

  it("parses ordered lists, blockquotes, and renders escaped clean HTML for clipboard", () => {
    const md = [
      "## Summary",
      "",
      "> Quoted <script>note</script>",
      "",
      "2. Second **step**",
      "3. Third step",
    ].join("\n");
    const blocks = parseDocBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual(["heading", "quote", "list"]);
    const html = renderDocCleanHtml(md);
    expect(html).toContain("<h2>Summary</h2>");
    expect(html).toContain("&lt;script&gt;note&lt;/script&gt;");
    expect(html).toContain('<ol start="2"><li>Second <strong>step</strong></li>');
  });
});
