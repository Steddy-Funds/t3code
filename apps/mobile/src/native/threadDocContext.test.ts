import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";
import { parseDocFenceMeta } from "@t3tools/shared/docDiff";
import { describe, expect, it } from "vite-plus/test";

import { findFirstMobileAssistantTextSelector } from "../lib/assistantCitationSelection";
import {
  collectMobileThreadDocEntries,
  formatMobileReplyQuote,
  isMobileDiffTextSelectable,
  resolveMobileDocUnitReply,
  resolveMobileWorkspaceBasePath,
} from "./threadDocContext";

describe("mobile threadDocContext helpers", () => {
  it("formats multi-line fallback quotes cleanly and respects citation max length", () => {
    expect(formatMobileReplyQuote("  ")).toBeNull();
    expect(formatMobileReplyQuote("Line one\n\n\nLine two  ")).toBe(
      "> Line one\n> \n> Line two\n\n",
    );
    const overlong = "a".repeat(ASSISTANT_CITATION_MAX_TEXT_LENGTH + 50);
    const formatted = formatMobileReplyQuote(overlong);
    expect(formatted).not.toBeNull();
    expect(formatted!.startsWith("> ")).toBe(true);
    expect(formatted!.length).toBeLessThanOrEqual(ASSISTANT_CITATION_MAX_TEXT_LENGTH + 6);
  });

  it("caches per-message doc entries and ignores ordinary mentions of docs/", () => {
    const first = collectMobileThreadDocEntries([
      { id: "m-prose", text: "See docs/README.md for details." },
      {
        id: "m-doc-1",
        text: ['```doc title="Spec" version=v1', "Hello world.", "```"].join("\n"),
      },
    ]);
    expect(first).toHaveLength(1);
    expect(first[0]?.docKey).toBe("m-doc-1:doc:0");

    const second = collectMobileThreadDocEntries([
      { id: "m-prose", text: "See docs/README.md for details." },
      {
        id: "m-doc-1",
        text: ['```doc title="Spec" version=v1', "Hello world.", "```"].join("\n"),
      },
    ]);
    expect(second).toEqual(first);
  });

  it("disables native selection on changed text in Changes and Redline, enabling it in Clean", () => {
    expect(isMobileDiffTextSelectable("changes", true)).toBe(false);
    expect(isMobileDiffTextSelectable("redline", true)).toBe(false);
    expect(isMobileDiffTextSelectable("clean", true)).toBe(true);
    expect(isMobileDiffTextSelectable("changes", false)).toBe(true);
    expect(isMobileDiffTextSelectable("redline", false)).toBe(true);
  });

  it("resolves only workspace-relative file bases when no inline or thread base applies", () => {
    expect(
      resolveMobileWorkspaceBasePath({
        meta: parseDocFenceMeta("base=file:docs/policy.md"),
        hasInlineBefore: false,
        hasThreadBase: false,
      }),
    ).toBe("docs/policy.md");

    expect(
      resolveMobileWorkspaceBasePath({
        meta: parseDocFenceMeta("base=file:~/.ssh/id_rsa"),
        hasInlineBefore: false,
        hasThreadBase: false,
      }),
    ).toBeNull();

    expect(
      resolveMobileWorkspaceBasePath({
        meta: parseDocFenceMeta("base=file:../secret.md"),
        hasInlineBefore: false,
        hasThreadBase: false,
      }),
    ).toBeNull();

    expect(
      resolveMobileWorkspaceBasePath({
        meta: parseDocFenceMeta("base=file:docs/policy.md"),
        hasInlineBefore: true,
        hasThreadBase: false,
      }),
    ).toBeNull();
  });

  it("cites formatted revised doc text and falls back cleanly to a plain quote for removed text", () => {
    const assistantMessageText = [
      '```doc title="Refund Policy.md" version=v2 base=v1',
      "Customers may request a full refund within **30 calendar days** of purchase.",
      "```",
    ].join("\n");

    const boldAdded = resolveMobileDocUnitReply({
      newText: "30 calendar days",
      oldText: "14 calendar days",
      assistantMessageText,
      findSelector: findFirstMobileAssistantTextSelector,
    });
    expect(boldAdded.kind).toBe("citation");

    const removedOnly = resolveMobileDocUnitReply({
      newText: "",
      oldText: "Wire transfer refunds incur a $25 fee.",
      assistantMessageText,
      findSelector: findFirstMobileAssistantTextSelector,
    });
    expect(removedOnly).toEqual({
      kind: "quote",
      text: "Wire transfer refunds incur a $25 fee.",
    });
  });
});
