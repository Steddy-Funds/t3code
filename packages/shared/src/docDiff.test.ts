import { describe, expect, it } from "vite-plus/test";

import {
  computeDocDiffView,
  extractDocFencesFromText,
  extractThreadDocFences,
  isDocFenceLanguage,
  isSafeDocLinkHref,
  isWorkspaceRelativeDocPath,
  parseDocBlocks,
  parseDocFenceMeta,
  renderDocCleanHtml,
  resolveThreadDocBase,
  splitDocFenceBody,
  stripDocFencesToCleanMarkdown,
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

    expect(
      parseDocFenceMeta("title='Refund Policy' base=file:packages/@t3tools/shared/README.md"),
    ).toEqual({
      title: "Refund Policy",
      version: null,
      base: { kind: "file", path: "packages/@t3tools/shared/README.md" },
    });

    expect(parseDocFenceMeta("policy.md base=file:docs/policy.md")).toEqual({
      title: "policy.md",
      version: null,
      base: { kind: "file", path: "docs/policy.md" },
    });

    // Rejects non-workspace-relative paths (absolute, home, UNC, drive, traversal).
    for (const unsafe of [
      "base=file:~/.ssh/id_rsa",
      "base=file:/etc/passwd",
      "base=file:\\\\server\\share\\a.md",
      "base=file:C:\\Windows\\win.ini",
      "base=file:../secret.md",
      "base=file:docs/../../secret.md",
    ]) {
      expect(parseDocFenceMeta(unsafe).base).toEqual({ kind: "none" });
    }
    expect(isWorkspaceRelativeDocPath("docs/a.md")).toBe(true);
    expect(isWorkspaceRelativeDocPath("~/.aws/credentials")).toBe(false);
    expect(isWorkspaceRelativeDocPath("../x.md")).toBe(false);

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

  it("preserves exact surviving spacing across pure deletions and punctuation replacements", () => {
    const survivingOf = (before: string, after: string) => {
      const view = computeDocDiffView({ before, after, mode: "changes", streaming: false });
      const item = view.sections[0]?.items[0];
      if (!item || item.kind !== "mod-para") {
        throw new Error(`expected mod-para, got ${item?.kind}`);
      }
      return item.segments
        .map((seg) => {
          if (seg.kind === "eq") {
            return seg.tokens
              .map((t, i) => (i === 0 && seg.skipLead ? "" : t.lead) + t.text)
              .join("");
          }
          if (seg.runs.length === 0) return seg.lead;
          return seg.lead + seg.runs.map((run) => run.lead + tokensToText(run.tokens)).join("");
        })
        .join("");
    };

    expect(survivingOf("We ship very fast today.", "We ship fast today.")).toBe(
      "We ship fast today.",
    );
    expect(survivingOf("Hello, friends.", "Hello everybody.")).toBe("Hello everybody.");
    expect(survivingOf("Hello old.", "Hello!")).toBe("Hello!");
    expect(survivingOf("Hello world.", "Hello.")).toBe("Hello.");
  });

  it("counts and represents added/removed table rows and dropped columns", () => {
    const before = [
      "| Plan | Price | Notes |",
      "| --- | --- | --- |",
      "| Basic | $10 | Starter |",
      "| Pro | $20 | Popular |",
      "| Team | $50 | Org |",
    ].join("\n");

    const droppedRow = [
      "| Plan | Price | Notes |",
      "| --- | --- | --- |",
      "| Basic | $10 | Starter |",
      "| Team | $50 | Org |",
    ].join("\n");
    const dropView = computeDocDiffView({
      before,
      after: droppedRow,
      mode: "changes",
      streaming: false,
    });
    expect(dropView.units).toHaveLength(1);
    expect(dropView.units[0]).toMatchObject({ scope: "block", kind: "removed" });
    const dropTable = dropView.sections[0]?.items[0];
    expect(dropTable?.kind).toBe("mod-table");
    if (dropTable?.kind === "mod-table") {
      const delRow = dropTable.rows.find((row) => row.kind === "del");
      expect(delRow?.kind).toBe("del");
      if (delRow?.kind === "del") {
        expect(delRow.unitId).toBe(0);
        expect(delRow.text).toContain("Pro");
      }
    }

    const addedRow = `${before}\n| Enterprise | Custom | SLA |`;
    const addView = computeDocDiffView({
      before,
      after: addedRow,
      mode: "changes",
      streaming: false,
    });
    expect(addView.units).toHaveLength(1);
    expect(addView.units[0]).toMatchObject({ scope: "block", kind: "added" });

    const droppedCol = [
      "| Plan | Price |",
      "| --- | --- |",
      "| Basic | $10 |",
      "| Pro | $20 |",
      "| Team | $50 |",
    ].join("\n");
    const colView = computeDocDiffView({
      before,
      after: droppedCol,
      mode: "redline",
      streaming: false,
    });
    expect(colView.units.length).toBeGreaterThanOrEqual(1);
    const colTable = colView.sections[0]?.items[0];
    if (colTable?.kind === "mod-table") {
      expect(colTable.header.some((cell) => cell.deleted)).toBe(true);
    }
  });

  it("handles null currentMessageId, empty/unterminated <<<before, message copy projection, code indent, large docs, repeated headings, and streaming tail", () => {
    // 1. resolveThreadDocBase returns null when currentMessageId is null (user row without context).
    const entries = extractThreadDocFences([
      { id: "m1", text: '```doc title="Spec" version=v1\nOld\n```' },
      { id: "m2", text: '```doc title="Spec" version=v2 base=v1\nNew\n```' },
    ]);
    expect(
      resolveThreadDocBase({
        entries,
        currentMessageId: null,
        currentFenceIndex: 0,
        meta: parseDocFenceMeta('title="Spec" version=v1'),
        currentBody: "Old",
      }),
    ).toBeNull();
    expect(
      resolveThreadDocBase({
        entries,
        currentMessageId: "m1",
        currentFenceIndex: 0,
        meta: parseDocFenceMeta('title="Spec" version=v1'),
        currentBody: "Old",
      }),
    ).toBeNull();

    // 2. Empty inline baseline and finished unterminated <<<before fallback.
    expect(splitDocFenceBody("<<<before\n>>>\nFirst paragraph")).toEqual({
      inlineBefore: "",
      after: "First paragraph",
      beforeComplete: true,
    });
    const unterminated = splitDocFenceBody("<<<before\nOrphan text without close");
    const unterminatedView = computeDocDiffView({
      before: unterminated.inlineBefore,
      after: unterminated.after,
      mode: "changes",
      streaming: false,
      beforeComplete: unterminated.beforeComplete,
    });
    expect(unterminatedView.hasDiff).toBe(false);
    expect(unterminatedView.sections[0]?.items[0]?.kind).toBe("pending-blocks");

    // 3. Message-level copy projection strips doc fences and <<<before while keeping prose.
    const msg = [
      "Updated the policy:",
      "",
      '```doc title="Policy"',
      "<<<before",
      "Old secret text",
      ">>>",
      "New revised text",
      "```",
      "",
      "Let me know what you think.",
    ].join("\n");
    const cleanMsg = stripDocFencesToCleanMarkdown(msg);
    expect(cleanMsg).toContain("Updated the policy:");
    expect(cleanMsg).toContain("New revised text");
    expect(cleanMsg).toContain("Let me know what you think.");
    expect(cleanMsg).not.toContain("Old secret text");
    expect(cleanMsg).not.toContain("<<<before");

    // 4. Indentation-only change inside a nested code block produces a diff unit.
    const codeBefore = "```python\ndef f():\n  return 1\n```";
    const codeAfter = "```python\ndef f():\n    return 1\n```";
    const codeView = computeDocDiffView({
      before: codeBefore,
      after: codeAfter,
      mode: "changes",
      streaming: false,
    });
    expect(codeView.units.length).toBeGreaterThanOrEqual(1);

    // 5. Large doc prefix/suffix trim + bounded similarity fallback.
    const manyA = Array.from({ length: 700 }, (_, i) => `Paragraph alpha number ${i}.`).join(
      "\n\n",
    );
    const manyB = Array.from({ length: 700 }, (_, i) =>
      i === 350 ? "Paragraph alpha number 350 edited." : `Paragraph alpha number ${i}.`,
    ).join("\n\n");
    const singleEditLarge = computeDocDiffView({
      before: manyA,
      after: manyB,
      mode: "changes",
      streaming: false,
    });
    expect(singleEditLarge.units).toHaveLength(1);

    const disjointA = Array.from({ length: 700 }, (_, i) => `Old item ${i}.`).join("\n\n");
    const disjointB = Array.from({ length: 700 }, (_, i) => `Fresh entry ${i}.`).join("\n\n");
    const disjointView = computeDocDiffView({
      before: disjointA,
      after: disjointB,
      mode: "changes",
      streaming: false,
    });
    expect(disjointView.units).toHaveLength(1400);

    // 6. Repeated headings receive distinct section keys.
    const dupHeadings = [
      "### Example",
      "",
      "First unchanged.",
      "",
      "### Example",
      "",
      "Second unchanged.",
      "",
      "### Changed",
      "",
      "Before line.",
    ].join("\n");
    const dupAfter = dupHeadings.replace("Before line.", "After line.");
    const dupView = computeDocDiffView({
      before: dupHeadings,
      after: dupAfter,
      mode: "changes",
      streaming: false,
    });
    const keys = dupView.sections.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);

    // 7. Streaming after an unmatched insert does not show the rest of the old doc as removed.
    const streamBefore = [
      "# Title",
      "",
      "Original opening sentence about alpha.",
      "",
      "## Section A",
      "",
      "Body A stays.",
      "",
      "## Section B",
      "",
      "Body B stays.",
    ].join("\n");
    const streamMid = [
      "# Title",
      "",
      "Brand new unrelated opening about zebra.",
      "",
      "## Section A",
    ].join("\n");
    const streamView = computeDocDiffView({
      before: streamBefore,
      after: streamMid,
      mode: "changes",
      streaming: true,
    });
    expect(streamView.units.filter((u) => u.kind === "removed")).toHaveLength(0);

    // 8. Longer outer fence (````doc) wraps inner ```python blocks cleanly and preserves rawMeta.
    const nestedFenceText = [
      '````doc title="Install Guide" version=v2 base=v1',
      "# Install",
      "",
      "```python",
      'print("hi")',
      "```",
      "",
      "Done.",
      "````",
    ].join("\n");
    const nestedFences = extractDocFencesFromText(nestedFenceText);
    expect(nestedFences).toHaveLength(1);
    expect(nestedFences[0]?.closed).toBe(true);
    expect(nestedFences[0]?.rawMeta).toBe('title="Install Guide" version=v2 base=v1');
    expect(nestedFences[0]?.after).toContain('print("hi")');
    expect(nestedFences[0]?.after).toContain("Done.");
  });
});
