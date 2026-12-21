import { ComputeBinding, ComputeFailure } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  computeActions,
  computeCostMicros,
  computeErrorCopy,
  createComputeRequestIds,
  formatMicros,
} from "./compute.ts";

const failed = (code: ComputeFailure["code"], reason?: ComputeFailure["reason"]) =>
  Exit.fail(new ComputeFailure({ code, ...(reason ? { reason } : {}) }));

describe("createComputeRequestIds", () => {
  it.each([
    ["the server does not know the outcome", failed("outcome_unknown"), "id-1"],
    ["the first attempt still runs", failed("busy", "idempotency"), "id-1"],
    ["the attempt died without an answer", Exit.failCause(Cause.interrupt()), "id-1"],
    ["the server refused it", failed("no_capacity"), "id-2"],
    ["it worked", Exit.void, "id-2"],
  ])("sends the same input again with the right id when %s", (_name, exit, expected) => {
    let next = 0;
    const ids = createComputeRequestIds(() => `id-${++next}`);
    ids.settled("lease a", (ids.idFor("lease a"), exit));
    expect(ids.idFor("lease a")).toBe(expected);
    expect(ids.idFor("lease b")).not.toBe(expected);
  });
});

const binding = Schema.decodeSync(ComputeBinding)({
  threadId: "thread",
  revision: 1,
  state: "bound",
  target: { targetId: "sandbox", generation: 1 },
  provider: "sbx",
  environmentId: "env",
  workspaceId: "workspace",
  roots: ["/work"],
  policyRevision: 1,
  snapshotDigest: null,
  skillDigest: null,
});
const snapshotDigest = "a".repeat(64);

it.each([
  ["bound without a snapshot", {}, ["unbind", "capture"]],
  ["bound with a snapshot", { snapshotDigest }, ["unbind", "capture", "replace"]],
  ["blocked with a snapshot", { state: "blocked", snapshotDigest }, ["unbind", "replace"]],
  ["still moving", { state: "replacing", snapshotDigest }, ["unbind"]],
] as const)("offers what the server accepts for a binding %s", (_name, patch, actions) => {
  expect([...computeActions({ ...binding, ...patch })]).toEqual(actions);
});

it("never shows a small price as free, and rounds a stay up as the server charges it", () => {
  expect(formatMicros(400)).toContain("0.0004");
  expect(formatMicros(0)).toContain("0.00");
  expect(computeCostMicros(1_000_000, 1)).toBe(278);
});

it("explains a sandbox reason under a service's own error, and leaves other errors alone", () => {
  class TerminalComputeError extends Schema.TaggedError<TerminalComputeError>()(
    "TerminalComputeError",
    { threadId: Schema.String, code: Schema.String, reason: Schema.optionalKey(Schema.String) },
  ) {}
  expect(
    computeErrorCopy(
      new TerminalComputeError({ threadId: "t", code: "denied", reason: "generation" }),
      mFallback,
    ),
  ).toBe("That sandbox no longer exists.");
  expect(computeErrorCopy(new ComputeFailure({ code: "not_found" }), mFallback)).toBe(
    "That no longer exists.",
  );
  expect(computeErrorCopy({ _tag: "ProjectError", code: "not_found" }, mFallback)).toBeNull();
});
