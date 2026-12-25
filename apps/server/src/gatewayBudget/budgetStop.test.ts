import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { budgetStopOf } from "./budgetStop.ts";

type Args = Parameters<typeof budgetStopOf>;

const at = (minute: number) => DateTime.makeUnsafe(minute * 60_000);
const resetAt = DateTime.formatIso(at(30));
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" };
const run = {
  id: RunId.make("run:stopped"),
  status: "failed",
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  requestedAt: at(0),
  completedAt: at(1),
} as unknown as NonNullable<Args[1]>;
const thread: Args[0] = {
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  limitRecovery: null,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
};
const failure: NonNullable<Args[2]> = {
  class: "usage_limit",
  message: "You've hit your usage limit.",
  code: null,
  retryable: false,
  resetAt,
  outage: "key_budget",
};
const { outage: _outage, ...unmarked } = failure;
const recovery = { runId: run.id, resetAt, autoResume: true };

it.each([
  ["before T3 has armed it", {}, failure, "paused"],
  ["once armed", { limitRecovery: recovery }, failure, "paused"],
  ["after a stop", { limitRecovery: { ...recovery, autoResume: false } }, failure, undefined],
  [
    "after its day is over",
    { limitRecovery: { ...recovery, autoResume: false, expired: true } },
    failure,
    "stopped",
  ],
  [
    "after a stop of an earlier turn",
    { limitRecovery: { ...recovery, runId: RunId.make("run:earlier"), autoResume: false } },
    failure,
    "paused",
  ],
  ["settled", { settledOverride: "settled" }, failure, undefined],
  ["archived", { archivedAt: at(2) }, failure, undefined],
  ["moved", { modelSelection: { ...modelSelection, model: "other" } }, failure, undefined],
  ["without a time", {}, { ...failure, resetAt: null }, "stopped"],
  ["with an unread cause", {}, { ...unmarked, causeUnread: true }, "checking"],
  [
    "stopped with an unread cause",
    { limitRecovery: { ...recovery, autoResume: false } },
    { ...unmarked, causeUnread: true },
    undefined,
  ],
  ["under a provider's own limit", {}, unmarked, undefined],
] as const)("a turn our budget stopped, %s", (_name, change, itsFailure, state) => {
  assert.equal(budgetStopOf({ ...thread, ...change }, run, itsFailure)?.state, state);
});

it("a start that waits for our budget is paused, and one that waits for a login's limit is not", () => {
  const held = { ...run, status: "starting" as const, limitedUntil: at(30) };
  assert.deepEqual(budgetStopOf(thread, { ...held, limitedByBudget: true }, null), {
    state: "paused",
    until: resetAt,
  });
  assert.isUndefined(budgetStopOf(thread, held, null));
});
