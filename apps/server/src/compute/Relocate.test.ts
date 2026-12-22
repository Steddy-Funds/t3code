import { assert, describe, it } from "@effect/vitest";

import { noticesDue, relocation, type Situation } from "./Relocate.ts";

const minutes = (count: number) => count * 60_000;
const now = minutes(1_000_000);
const situation: Situation = {
  now,
  madeByT3: true,
  mayMove: true,
  inParentsFiles: false,
  heldByWork: false,
  endsAtMs: now + minutes(25),
  getsMoreTime: false,
  emptying: false,
  failedAtMs: null,
};
const join = { why: "ends", makesNew: false };
const anywhere = { why: "ends", makesNew: true };
const emptied = { why: "emptying", makesNew: true };

describe("relocation", () => {
  const cases: ReadonlyArray<readonly [string, Partial<Situation>, object | null]> = [
    ["25 minutes left", {}, anywhere],
    ["30 minutes left", { endsAtMs: now + minutes(30) }, anywhere],
    ["45 minutes left", { endsAtMs: now + minutes(45) }, join],
    ["60 minutes left", { endsAtMs: now + minutes(60) }, join],
    ["61 minutes left", { endsAtMs: now + minutes(61) }, null],
    ["no end", { endsAtMs: null }, null],
    ["more time to come", { getsMoreTime: true }, null],
    ["over already", { endsAtMs: now }, null],
    ["emptied", { emptying: true, endsAtMs: null }, emptied],
    ["emptied, with more time to come", { emptying: true, getsMoreTime: true }, emptied],
    ["emptied, 45 minutes left", { emptying: true, endsAtMs: now + minutes(45) }, anywhere],
    ["emptied and over", { emptying: true, endsAtMs: now - 1 }, null],
    ["a person's sandbox", { madeByT3: false }, null],
    ["a person's, emptied", { madeByT3: false, emptying: true }, null],
    ["told to stay", { mayMove: false }, null],
    ["told to stay, emptied", { mayMove: false, emptying: true }, null],
    ["a task in its parent's files", { inParentsFiles: true }, null],
    ["work in its files", { heldByWork: true }, null],
    ["work in its files, emptied", { heldByWork: true, emptying: true }, null],
    ["failed 9 minutes ago", { failedAtMs: now - minutes(9) }, null],
    ["failed 10 minutes ago", { failedAtMs: now - minutes(10) }, anywhere],
  ];
  it.each(cases)("%s", (_name, change, expected) => {
    assert.deepEqual(relocation({ ...situation, ...change }), expected as never);
  });
});

it("tells an agent of the end 30 and 10 minutes before", () => {
  assert.deepEqual([31, 30, 11, 10, 1].map((left) => noticesDue(minutes(left))), [0, 1, 1, 2, 2]);
});
