import type { MailAnswer, MailDetail, MailReply, OpenMailQuestion } from "@t3tools/contracts";

import {
  type AgentMailMessage,
  isUsersTurn,
  type MailMessages,
  newestMailSeq,
} from "./mailReply.ts";

export const isPolicyAgentQuestion = (
  question: Pick<OpenMailQuestion, "askedBy"> | undefined,
): boolean => question?.askedBy === "policy_agent";

export function canAnswerMailQuestion(
  mail: Pick<MailDetail, "status">,
  question: Pick<OpenMailQuestion, "id" | "askedBy">,
): boolean {
  if (isUsersTurn(mail)) return true;
  if (!isPolicyAgentQuestion(question)) return false;
  return (
    (mail.status.state === "held" || mail.status.state === "closed") &&
    mail.status.outcome === "answered"
  );
}

export const answerableMailQuestions = <Question extends Pick<OpenMailQuestion, "id" | "askedBy">>(
  mail: Pick<MailDetail, "status">,
  questions: ReadonlyArray<Question>,
): ReadonlyArray<Question> => questions.filter((question) => canAnswerMailQuestion(mail, question));

type MailOption = OpenMailQuestion["options"][number];

export const mailOptionValue = ({ value, label }: MailOption): string => value ?? label;

export const mailOptionDescription = ({ label, description }: MailOption): string | undefined =>
  description === label ? undefined : description;

const ROW_OPTION_MAX_CHARS = 14;

export const mailQuestionsAreRows = (questions: ReadonlyArray<OpenMailQuestion>): boolean =>
  questions.length > 1 &&
  questions.every(
    ({ askedBy, options, multiSelect, allowCustomAnswer }) =>
      askedBy !== "policy_agent" &&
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
  const userReplies = messages.flatMap((message) =>
    message.by === "user" && message.seq > seq ? [message] : [],
  );
  return questions.flatMap((question) => {
    const answeredBy = userReplies.find(({ reply }) => Object.hasOwn(reply.answers, question.id));
    if (answeredBy === undefined) return [];
    const askedAgainBeforeAnswer = messages.some(
      (later) =>
        later.by === "agent" &&
        later.seq > seq &&
        later.seq < answeredBy.seq &&
        later.questions?.some(({ id }) => id === question.id) === true,
    );
    if (askedAgainBeforeAnswer) return [];
    const answer = answeredBy.reply.answers[question.id];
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

export function isPolicyOnlyReply(messages: MailMessages, reply: MailReply): boolean {
  if (reply.action !== undefined || reply.text.trim() !== "" || reply.files.length > 0) {
    return false;
  }
  const answerIds = Object.keys(reply.answers);
  const isPolicyAnswer = (id: string) => isPolicyAgentQuestion(askedMailQuestion(messages, id));
  const isPolicyComment = ({ on }: MailReply["comments"][number]) =>
    on.what === "question" && isPolicyAgentQuestion(askedMailQuestion(messages, on.question));
  const hasPolicyContent = answerIds.some(isPolicyAnswer) || reply.comments.some(isPolicyComment);
  return (
    hasPolicyContent && answerIds.every(isPolicyAnswer) && reply.comments.every(isPolicyComment)
  );
}

export const newestReplySeq = (messages: MailMessages): number =>
  newestMailSeq(
    messages.filter(
      (message) => message.by === "user" && !isPolicyOnlyReply(messages, message.reply),
    ),
  );
