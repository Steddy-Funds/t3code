import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  MailboxSnapshot,
  MailDetail,
  MailDraft,
  type MailQuestion,
  mailAsks,
  MailSaidDraft,
  mailWriteBackProblem,
  withoutPrediction,
} from "./mailbox.ts";

const option = (label: string) => ({ label });
const question = (fields: Partial<MailQuestion> = {}): MailQuestion => ({
  id: "q",
  header: "Ship",
  question: "Which ones?",
  options: [option("A"), option("B"), option("C")],
  ...fields,
});
describe("a mail draft", () => {
  const decode = Schema.decodeUnknownSync(MailDraft);
  const draft = { title: "Ship it?", body: "", kind: "decision", questions: [question()] };

  it.each([
    [
      "a question nobody can answer",
      { questions: [question({ options: [] })] },
      "allowCustomAnswer: true",
    ],
    ["an update the user didn't ask for", { kind: "update", questions: [] }, "userAskedIn"],
    ["two questions with one id", { questions: [question(), question()] }, "share the id"],
    [
      "a combined answer to a question it doesn't ask",
      { combined: [{ label: "Yes", answers: { other: "A" } }] },
      "doesn't ask",
    ],
    ["a time without its offset", { deliverAt: "2026-12-27T08:00:00" }, "offset"],
    ["a day that doesn't exist", { deliverAt: "2026-02-30T08:00:00Z" }, "offset"],
    [
      "a file name with a folder",
      { files: [{ path: "/work/q1.png", name: "charts/q1.png" }] },
      "without a folder",
    ],
  ])("is refused with %s", (_name, fields, message) => {
    expect(() => decode({ ...draft, ...fields })).toThrow(message);
  });

  it.each([
    ["no question", {}, {}, "answers no question"],
    ["a value no option has", {}, { q: "Z" }, "isn't one of its options"],
    [
      "a label where the option has a value",
      { options: [{ label: "Yes", value: "yes" }] },
      { q: "Yes" },
      "isn't one of its options",
    ],
    ["two options of a question that takes one", {}, { q: ["A", "B"] }, "exactly one"],
    ["one option twice", { multiSelect: true }, { q: ["A", "A"] }, "twice"],
    ["too few options", { multiSelect: true, minSelections: 2 }, { q: ["A"] }, "at least 2"],
  ])("is refused with a combined answer that picks %s", (_name, fields, answers, message) => {
    const combined = [{ label: "All", answers }];
    expect(() => decode({ ...draft, questions: [question(fields)], combined })).toThrow(message);
  });

  it("may combine several options, or none of them", () => {
    const several = question({ multiSelect: true, minSelections: 2 });
    for (const picked of [["A", "C"], []]) {
      const combined = [{ label: "All", answers: { q: picked } }];
      expect(decode({ ...draft, questions: [several], combined }).combined).toEqual(combined);
    }
  });

  it("carries its time so that sorting it as text sorts it as an instant", () => {
    expect(decode({ ...draft, deliverAt: "2026-12-27T08:00:00-05:00" }).deliverAt).toBe(
      "2026-12-27T13:00:00.000Z",
    );
  });

  it("may leave the answer to the user's own words", () => {
    const open = question({ options: [], allowCustomAnswer: true });
    expect(decode({ ...draft, questions: [open] }).questions).toEqual([open]);
  });
});

it("holds what the agent writes back to the same rules for questions", () => {
  const decode = Schema.decodeUnknownSync(MailSaidDraft);
  expect(decode({ body: "As you said." })).toEqual({ body: "As you said." });
  expect(() => decode({ body: "", questions: [question({ options: [] })] })).toThrow(
    "allowCustomAnswer: true",
  );
});

describe("what the agent writes back", () => {
  const both = { label: "Yes to both", answers: { q: "A", r: "A" } };
  const first = { questions: [question(), question({ id: "r" })], combined: [both] };

  it("may not ask under an id the mail has used, even two messages ago", () => {
    const reused = { questions: [question({ question: "Which region?" })] };
    const other = { questions: [question({ id: "s" })] };
    expect(mailWriteBackProblem([first], reused)).toContain('already has a question "q"');
    expect(mailWriteBackProblem([first, other], reused)).toContain('already has a question "q"');
    expect(mailWriteBackProblem([first], other)).toBeNull();
  });

  it("takes the old combined answers away with the questions it replaces", () => {
    const next = question({ id: "s" });
    expect(mailAsks([first, {}])).toEqual(first);
    expect(mailAsks([first, { questions: [next] }])).toEqual({ questions: [next], combined: [] });
    expect(mailAsks([first, { questions: [] }])).toEqual({ questions: [], combined: [] });
  });

  it("may only combine answers to questions still asked", () => {
    const next = { questions: [question({ id: "s" })] };
    expect(mailWriteBackProblem([first], { combined: [both] })).toBeNull();
    expect(mailWriteBackProblem([first, next], { combined: [both] })).toContain("doesn't ask");
  });
});

const snapshot = Schema.decodeUnknownSync(MailboxSnapshot);

it("keeps the queue readable when one icon is of a kind this client doesn't know", () => {
  const known = { kind: "emoji", emoji: "📬" };
  const queue: unknown = {
    now: "2026-12-25T00:00:00.000Z",
    mails: [],
    newIcons: { a: known, b: { kind: "hologram" } },
    counts: { open: 0, incoming: 0 },
    closedRevision: 0,
    stuck: [],
  };
  expect(snapshot(queue).newIcons).toEqual({ a: known, b: null });
});

it("never sends a client the agent's prediction with an open question", () => {
  const questions = Schema.encodeUnknownSync(MailDetail.fields.questions);
  const guessed = question({ predicted: "A" });
  expect(() => questions([guessed])).toThrow();
  expect(questions([withoutPrediction(guessed)])).toEqual([question()]);
});
