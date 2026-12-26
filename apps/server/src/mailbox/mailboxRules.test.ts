import { MAIL_ICON_MAX_BYTES, type MailContent, MailKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { iconTypeOf } from "./mailIcon.ts";
import { mailLinkRefusal } from "./mailLinkHttp.ts";
import { isScreened } from "./MailScreener.ts";
import { afterAgentMessage, type MailStanding } from "./mailStanding.ts";

const at = "2026-12-27T13:00:00.000Z";

describe("which mail the policy agent screens", () => {
  const screened = (origin: "internal" | "external" | "t3") =>
    MailKind.literals.filter((kind) => isScreened({ kind }, origin));

  it("is decisions and galleries, and from outside everything but money", () => {
    expect(screened("internal")).toEqual(["decision", "gallery"]);
    expect(screened("external")).toEqual(MailKind.literals.filter((kind) => kind !== "money"));
    expect(screened("t3")).toEqual([]);
  });

  it.each<[MailContent["kind"], "internal" | "external"]>([
    ["decision", "internal"],
    ["gallery", "internal"],
    ["today", "external"],
  ])("is none that names an amount, whatever it is sent as: %s, %s", (kind, origin) => {
    expect(isScreened({ kind, amount: "$400" }, origin)).toBe(false);
  });
});

describe("a message from the agent", () => {
  it.each<MailStanding>([
    { state: "not_due", deliverAt: at },
    { state: "incoming", waitsFor: "screener" },
    { state: "delayed", until: at },
    { state: "closed", outcome: "withdrawn", closedAt: at },
    { state: "closed", outcome: "returned", closedAt: at },
  ])("doesn't bring in a mail that is $state $outcome", (standing) => {
    expect(afterAgentMessage(standing)).toEqual(standing);
  });

  it.each<MailStanding>([
    { state: "open" },
    { state: "held", outcome: "answered", undoUntil: at },
    { state: "held", outcome: "done", undoUntil: at },
    { state: "closed", outcome: "answered", closedAt: at },
    { state: "closed", outcome: "done", closedAt: at },
  ])("gives the user the turn in a mail that is $state $outcome", (standing) => {
    expect(afterAgentMessage(standing)).toEqual({ state: "open" });
  });
});

it.each([
  ["<svg/>", "image/svg+xml"],
  ['\ufeff<?xml version="1.0"?>\n<!-- a > b -->\n<svg xmlns="x">', "image/svg+xml"],
  ["<html><svg></svg></html>", null],
  ["<!-- <svg> --><script>", null],
  ["\0\0\u0001\0", "image/x-icon"],
  [`<svg>${" ".repeat(MAIL_ICON_MAX_BYTES)}`, null],
])("takes a project's icon by what it holds, not by its name: %j", (content, type) => {
  expect(iconTypeOf(new TextEncoder().encode(content))).toBe(type);
});

it("carries mail only over a link that may change things here", () => {
  expect(mailLinkRefusal({ peerLink: true, access: "read-only" })).toBe("link_read_only");
  expect(mailLinkRefusal({ peerLink: false, access: "full-access" })).toBe("not_a_link");
  expect(mailLinkRefusal({ peerLink: true, access: "approval-required" })).toBeNull();
});
