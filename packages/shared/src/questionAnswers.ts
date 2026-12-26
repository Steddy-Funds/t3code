import * as Schema from "effect/Schema";
import {
  MessageId,
  RuntimeRequestId,
  TrimmedNonEmptyString,
  type MessageSignature,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderApprovalPushHooks,
  type ProviderRequestKind,
  type ProviderUserInputAnswers,
  type Sha256Hex,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";
import { canonicalAnswerSha256 } from "./signedText.ts";

export const APPROVAL_MESSAGE_PREFIX = "approval:";
export const APPROVAL_FEEDBACK_MESSAGE_PREFIX = "approval-feedback:";
export const ASYNC_ANSWER_MESSAGE_PREFIX = "async-answer:";

export function approvalMessageId(requestId: RuntimeRequestId): MessageId {
  return MessageId.make(`${APPROVAL_MESSAGE_PREFIX}${requestId}`);
}

export function approvalFeedbackMessageId(requestId: RuntimeRequestId): MessageId {
  return MessageId.make(`${APPROVAL_FEEDBACK_MESSAGE_PREFIX}${requestId}`);
}

export function asyncAnswerMessageId(requestId: RuntimeRequestId): MessageId {
  return MessageId.make(`${ASYNC_ANSWER_MESSAGE_PREFIX}${requestId}`);
}

export function approvalRequestIdFromMessageId(messageId: string): RuntimeRequestId | undefined {
  if (messageId.startsWith(APPROVAL_MESSAGE_PREFIX)) {
    const rest = messageId.slice(APPROVAL_MESSAGE_PREFIX.length);
    return rest.length > 0 ? RuntimeRequestId.make(rest) : undefined;
  }
  return undefined;
}

export function approvalFeedbackRequestId(messageId: string): RuntimeRequestId | undefined {
  if (messageId.startsWith(APPROVAL_FEEDBACK_MESSAGE_PREFIX)) {
    const rest = messageId.slice(APPROVAL_FEEDBACK_MESSAGE_PREFIX.length);
    return rest.length > 0 ? RuntimeRequestId.make(rest) : undefined;
  }
  return undefined;
}

export function asyncAnswerRequestId(messageId: string): RuntimeRequestId | undefined {
  if (messageId.startsWith(ASYNC_ANSWER_MESSAGE_PREFIX)) {
    const rest = messageId.slice(ASYNC_ANSWER_MESSAGE_PREFIX.length);
    return rest.length > 0 ? RuntimeRequestId.make(rest) : undefined;
  }
  return undefined;
}

export function isOverridableMessageId(messageId: string): boolean {
  return (
    !messageId.startsWith(ASYNC_ANSWER_MESSAGE_PREFIX) &&
    !messageId.startsWith(APPROVAL_MESSAGE_PREFIX) &&
    !messageId.startsWith(APPROVAL_FEEDBACK_MESSAGE_PREFIX)
  );
}

export const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

export function formatQuestionReplyText(
  question: {
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly value?: string | undefined;
    }>;
  },
  answer: string | ReadonlyArray<string>,
): string {
  const resolve = (entry: string) =>
    question.options.find((option) => option.value === entry)?.label ?? entry;
  return (typeof answer === "string" ? resolve(answer) : answer.map(resolve).join(", ")).trim();
}

export function unwrapUserInputAnswers(
  answers: ProviderUserInputAnswers,
): ProviderUserInputAnswers {
  return Object.fromEntries(
    Object.entries(answers).map(([questionId, value]) => {
      const nested = record(value);
      return [questionId, nested && "answers" in nested ? nested.answers : value];
    }),
  );
}

export type ComposedUserInputAnswerResult =
  | {
      readonly ok: true;
      readonly replies: ReadonlyArray<string>;
      readonly text: string;
      readonly typedLength: number;
    }
  | {
      readonly ok: false;
      readonly reason: "missing_required" | "empty";
    };

export function composeUserInputAnswerText(input: {
  readonly mode: "live" | "message";
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly answers?: ProviderUserInputAnswers | undefined;
  readonly attachmentsByQuestionId?: Readonly<Record<string, ReadonlyArray<unknown>>> | undefined;
}): ComposedUserInputAnswerResult {
  const answers = input.answers === undefined ? undefined : unwrapUserInputAnswers(input.answers);
  const replies: string[] = [];
  let typedLength = 0;

  if (input.mode === "message") {
    const questionIds = new Set(input.questions.map((question) => question.id));
    if (
      !Object.entries(answers ?? {}).every(
        ([questionId, answer]) => questionIds.has(questionId) || isMessageQuestionAnswer(answer),
      )
    ) {
      return { ok: false, reason: "missing_required" };
    }
    for (const question of input.questions) {
      const answer = answers?.[question.id];
      if (
        question.multiSelect === true &&
        question.required !== true &&
        Array.isArray(answer) &&
        answer.length === 0
      ) {
        replies.push(`${question.question}\nNone selected`);
        typedLength = 0;
        continue;
      }
      const answered = isMessageQuestionAnswer(answer);
      if (!answered && !input.attachmentsByQuestionId?.[question.id]?.length) {
        if (question.required === false) continue;
        return { ok: false, reason: "missing_required" };
      }
      if (!answered) {
        replies.push(question.question);
        typedLength = 0;
        continue;
      }
      const reply = formatQuestionReplyText(question, answer);
      replies.push(`${question.question}\n${reply}`);
      const entries = [answer].flat();
      const lastPicked = entries.findLastIndex((entry) =>
        question.options.some(({ label, value }) => entry === label || entry === value),
      );
      typedLength = entries
        .slice(lastPicked + 1)
        .join(", ")
        .trim().length;
    }
    if (replies.length === 0) {
      return { ok: false, reason: "empty" };
    }
    return { ok: true, replies, text: replies.join("\n\n"), typedLength };
  }

  for (const question of input.questions) {
    const answer = answers?.[question.id];
    if (!isMessageQuestionAnswer(answer)) continue;
    replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
  }
  return { ok: true, replies, text: replies.join("\n\n"), typedLength: 0 };
}

export function approvalOptionScope(
  decision: ProviderApprovalDecision,
  options?: ReadonlyArray<ProviderApprovalOption> | undefined,
): "project" | undefined {
  if (decision !== "acceptAlways") return undefined;
  return options?.some((option) => option.decision === "acceptAlways" && option.scope === "project")
    ? "project"
    : undefined;
}

export function formatApprovalDecisionLine(
  decision: ProviderApprovalDecision,
  scope?: "project" | undefined,
): string {
  switch (decision) {
    case "accept":
      return "Approve once";
    case "acceptForSession":
      return "Approve for this session";
    case "acceptAlways":
      return scope === "project" ? "Approve for this project" : "Approve always";
    case "decline":
      return "Decline";
    case "cancel":
      return "Cancel";
  }
}

export function formatApprovalSignedText(input: {
  readonly decision: ProviderApprovalDecision;
  readonly scope?: "project" | undefined;
  readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  readonly feedback?: string | undefined;
}): string {
  const scope = input.scope ?? approvalOptionScope(input.decision, input.options);
  const line = formatApprovalDecisionLine(input.decision, scope);
  return input.feedback !== undefined && input.feedback.length > 0
    ? `${line}\n\n${input.feedback}`
    : line;
}

export interface RequestAnswerValue {
  readonly text: string;
  readonly hashValue: unknown;
  readonly sha256: Sha256Hex;
}

export function userInputRequestAnswerValue(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
): RequestAnswerValue {
  const lines = questions.map((question) => {
    const opts = question.options.map((option) => `- ${option.label}: ${option.description}`);
    return [question.header, question.question, ...opts].filter(Boolean).join("\n");
  });
  const hashValue = questions.map((question) => ({
    id: question.id,
    header: question.header,
    question: question.question,
    multiSelect: question.multiSelect === true,
    required: question.required !== false,
    allowCustomAnswer: question.allowCustomAnswer !== false,
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
      ...(option.value !== undefined ? { value: option.value } : {}),
    })),
  }));
  return {
    text: lines.join("\n\n"),
    hashValue,
    sha256: canonicalAnswerSha256(hashValue),
  };
}

export function approvalRequestAnswerValue(input: {
  readonly requestKind: ProviderRequestKind;
  readonly prompt?: string | undefined;
  readonly title?: string | null | undefined;
  readonly reason?: string | undefined;
  readonly appName?: string | undefined;
  readonly pushHooks?: ProviderApprovalPushHooks | undefined;
  readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
}): RequestAnswerValue {
  const text = [input.requestKind, input.prompt ?? input.title ?? "", input.reason ?? ""]
    .filter(Boolean)
    .join("\n");
  const hashValue = {
    requestKind: input.requestKind,
    prompt: input.prompt ?? "",
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.appName ? { appName: input.appName } : {}),
    ...(input.pushHooks ? { pushHooks: input.pushHooks } : {}),
    ...(input.options !== undefined
      ? {
          options: input.options.map((option) => ({
            decision: option.decision,
            label: option.label,
            ...(option.warning !== undefined ? { warning: option.warning } : {}),
            ...(option.scope !== undefined ? { scope: option.scope } : {}),
          })),
        }
      : {}),
  };
  return {
    text,
    hashValue,
    sha256: canonicalAnswerSha256(hashValue),
  };
}

export function checkRequestAnswerHash(
  signature: MessageSignature | undefined,
  requestId: RuntimeRequestId,
  expectedSha256: Sha256Hex,
): "match" | "mismatch" | "uncovered" {
  const entry = signature?.statement.answers?.find((candidate) => candidate.id === requestId);
  if (entry === undefined || entry.sha256 === undefined) return "uncovered";
  return entry.sha256 === expectedSha256 ? "match" : "mismatch";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

type AnsweredQuestion = Pick<OrchestrationV2UserInputQuestion, "id" | "options">;

export function getQuestionAnswerText(
  value: unknown,
  question?: Pick<AnsweredQuestion, "options">,
): string {
  if (typeof value === "string") {
    // Options with an explicit value were submitted as that value, not their label.
    const option = question?.options.find((candidate) => candidate.value === value);
    // Answers holding context chips are stored in provider form.
    return option ? option.label : composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => getQuestionAnswerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  const nested = record(value);
  return nested ? getQuestionAnswerText(nested.answers, question) : "";
}

/** Each answered question as an answered question card shows it. */
export function questionAnswerEntries(
  answer: UserInputAttachmentAnswerPayload,
  questions: readonly OrchestrationV2UserInputQuestion[] | undefined,
) {
  const ids = new Set([
    ...Object.keys(answer.questionTextById ?? {}),
    ...Object.keys(answer.answers),
    ...Object.keys(answer.attachmentsByQuestionId),
  ]);
  return Array.from(ids, (id) => {
    const question = questions?.find((candidate) => candidate.id === id);
    const value = answer.answers[id];
    return {
      id,
      question: answer.questionTextById?.[id] || question?.question,
      text: getQuestionAnswerText(value, question),
      // Shown as translated copy, not as the answer's own text.
      noneSelected: Boolean(
        question?.multiSelect && !question.required && Array.isArray(value) && value.length === 0,
      ),
      attachments: answer.attachmentsByQuestionId[id] ?? [],
    };
  });
}
