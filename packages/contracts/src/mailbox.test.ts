import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  MailDetail,
  MailDraft,
  type MailQuestion,
  MailSaidDraft,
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
  ])("is refused with %s", (_name, fields, message) => {
    expect(() => decode({ ...draft, ...fields })).toThrow(message);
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

it("never sends a client the agent's prediction with an open question", () => {
  const questions = Schema.encodeUnknownSync(MailDetail.fields.questions);
  const guessed = question({ predicted: "A" });
  expect(() => questions([guessed])).toThrow();
  expect(questions([withoutPrediction(guessed)])).toEqual([question()]);
});
