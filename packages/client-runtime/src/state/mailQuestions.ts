import type { MailAnswer, OpenMailQuestion } from "@t3tools/contracts";

import type { AgentMailMessage, MailMessages } from "./mailReply.ts";

type MailOption = OpenMailQuestion["options"][number];

export const mailOptionValue = ({ value, label }: MailOption): string => value ?? label;

export const mailOptionDescription = ({ label, description }: MailOption): string | undefined =>
  description === label ? undefined : description;

const ROW_OPTION_MAX_CHARS = 14;

export const mailQuestionsAreRows = (questions: ReadonlyArray<OpenMailQuestion>): boolean =>
  questions.length > 1 &&
  questions.every(
    ({ options, multiSelect, allowCustomAnswer }) =>
      options.length === 2 &&
      multiSelect !== true &&
      allowCustomAnswer !== true &&
      options.every(
        (option) =>
          option.label.length <= ROW_OPTION_MAX_CHARS &&
          mailOptionDescription(option) === undefined &&
          !option.preview,
      ),
  );

export const isNoneOfThese = (answer: MailAnswer | undefined): boolean =>
  answer !== undefined && "picked" in answer && answer.picked.length === 0;

export const isPicked = (answer: MailAnswer | undefined, value: string): boolean =>
  answer !== undefined && "picked" in answer && answer.picked.includes(value);

export function togglePicked(
  { options, multiSelect }: OpenMailQuestion,
  answer: MailAnswer | undefined,
  value: string,
): MailAnswer | null {
  const wasPicked = isPicked(answer, value);
  if (multiSelect !== true) return wasPicked ? null : { picked: [value] };
  const picked = options
    .map(mailOptionValue)
    .filter((each) => (each === value ? !wasPicked : isPicked(answer, each)));
  return picked.length === 0 ? null : { picked };
}

export const toggleNoneOfThese = (answer: MailAnswer | undefined): MailAnswer | null =>
  isNoneOfThese(answer) ? null : { picked: [] };

export const picksTooFew = (
  { minSelections = 1 }: OpenMailQuestion,
  answer: MailAnswer | undefined,
): boolean =>
  answer !== undefined &&
  "picked" in answer &&
  answer.picked.length > 0 &&
  answer.picked.length < minSelections;

export type SaidAnswer =
  | { readonly said: "typed"; readonly words: string }
  | { readonly said: "picked"; readonly labels: ReadonlyArray<string> };

export function saidAnswer(question: OpenMailQuestion | undefined, answer: MailAnswer): SaidAnswer {
  if ("typed" in answer) return { said: "typed", words: answer.typed };
  const labelOf = (value: string) =>
    question?.options.find((option) => mailOptionValue(option) === value)?.label ?? value;
  return { said: "picked", labels: answer.picked.map(labelOf) };
}

export interface AnsweredMailQuestion {
  readonly question: OpenMailQuestion;
  readonly answer: MailAnswer;
}

export function answeredMailQuestions(
  { seq, questions = [] }: Pick<AgentMailMessage, "seq" | "questions">,
  messages: MailMessages,
): ReadonlyArray<AnsweredMailQuestion> {
  const replies = messages.flatMap((message) =>
    message.by === "user" && message.seq > seq ? [message.reply] : [],
  );
  return questions.flatMap((question) => {
    const answer = replies.find(({ answers }) => Object.hasOwn(answers, question.id))?.answers[
      question.id
    ];
    return answer === undefined ? [] : [{ question, answer }];
  });
}

export const askedMailQuestion = (
  messages: MailMessages,
  questionId: string,
): OpenMailQuestion | undefined =>
  messages
    .flatMap((message) => (message.by === "agent" ? (message.questions ?? []) : []))
    .findLast(({ id }) => id === questionId);
