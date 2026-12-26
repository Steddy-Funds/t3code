import * as Schema from "effect/Schema";
import {
  MessageId,
  RuntimeRequestId,
  TrimmedNonEmptyString,
  type MessageSignature,
  type OrchestrationV2UserInputQuestion,
  type ProviderApprovalDecision,
  type ProviderApprovalFullAccessOverride,
  type ProviderApprovalOption,
  type ProviderApprovalPushHooks,
  type ProviderRequestKind,
  type ProviderUserInputAnswers,
  type Sha256Hex,
  type UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import { composerContextProviderTextForDisplay } from "./composerContextReferences.ts";
import { canonicalAnswerSha256 } from "./signedText.ts";

const APPROVAL_MESSAGE_PREFIX = "approval:";
const APPROVAL_FEEDBACK_MESSAGE_PREFIX = "approval-feedback:";
const ASYNC_ANSWER_MESSAGE_PREFIX = "async-answer:";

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

export function isOverridableMessageId(messageId: string): boolean {
  return (
    !messageId.startsWith(ASYNC_ANSWER_MESSAGE_PREFIX) &&
    !messageId.startsWith(APPROVAL_MESSAGE_PREFIX) &&
    !messageId.startsWith(APPROVAL_FEEDBACK_MESSAGE_PREFIX)
  );
}

const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

function formatQuestionReplyText(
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

function unwrapUserInputAnswers(answers: ProviderUserInputAnswers): ProviderUserInputAnswers {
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

function approvalOptionScope(
  decision: ProviderApprovalDecision,
  options?: ReadonlyArray<ProviderApprovalOption> | undefined,
): "project" | undefined {
  if (decision !== "acceptAlways") return undefined;
  return options?.some((option) => option.decision === "acceptAlways" && option.scope === "project")
    ? "project"
    : undefined;
}

function formatApprovalDecisionLine(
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
    const opts = question.options.map((option) =>
      option.preview !== undefined
        ? `- ${option.label}: ${option.description}\n${option.preview}`
        : `- ${option.label}: ${option.description}`,
    );
    return [question.header, question.question, ...opts].filter(Boolean).join("\n");
  });
  const hashValue = questions.map((question) => ({
    id: question.id,
    header: question.header,
    question: question.question,
    multiSelect: question.multiSelect === true,
    ...(question.minSelections !== undefined ? { minSelections: question.minSelections } : {}),
    required: question.required !== false,
    allowCustomAnswer: question.allowCustomAnswer !== false,
    ...(question.initialAnswer !== undefined ? { initialAnswer: question.initialAnswer } : {}),
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
      ...(option.value !== undefined ? { value: option.value } : {}),
      ...(option.preview !== undefined ? { preview: option.preview } : {}),
    })),
  }));
  return {
    text: lines.join("\n\n"),
    hashValue,
    sha256: canonicalAnswerSha256(hashValue),
  };
}

export function computeUserInputAnswerContextSha256(input: {
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly answers?: ProviderUserInputAnswers | undefined;
  readonly attachmentsByQuestionId?:
    | Readonly<Record<string, ReadonlyArray<{ readonly id: string; readonly name: string }>>>
    | undefined;
  readonly attachmentHashes?:
    | ReadonlyMap<string, Sha256Hex>
    | Readonly<Record<string, Sha256Hex>>
    | undefined;
}): Sha256Hex | undefined {
  const unwrapped = input.answers === undefined ? undefined : unwrapUserInputAnswers(input.answers);
  const hashMap = input.attachmentHashes instanceof Map ? input.attachmentHashes : null;
  const hashRecord =
    hashMap === null && input.attachmentHashes !== undefined
      ? (input.attachmentHashes as Readonly<Record<string, Sha256Hex>>)
      : null;
  const getHash = (id: string): Sha256Hex | undefined =>
    hashMap !== null
      ? hashMap.get(id)
      : hashRecord !== null && Object.hasOwn(hashRecord, id)
        ? hashRecord[id]
        : undefined;

  const questionOrder = input.questions.map((question) => question.id);
  const seen = new Set(questionOrder);
  const extraIds = [
    ...new Set([
      ...Object.keys(unwrapped ?? {}),
      ...Object.keys(input.attachmentsByQuestionId ?? {}),
    ]),
  ]
    .filter((id) => !seen.has(id))
    .sort();

  const normalizedAnswers: Array<readonly [string, unknown]> = [];
  const normalizedFiles: Array<
    readonly [string, ReadonlyArray<{ readonly sha256: Sha256Hex; readonly name: string }>]
  > = [];

  for (const questionId of [...questionOrder, ...extraIds]) {
    if (unwrapped !== undefined && Object.hasOwn(unwrapped, questionId)) {
      const value = unwrapped[questionId];
      if (value !== undefined) {
        normalizedAnswers.push([questionId, value]);
      }
    }
    const questionAttachments = input.attachmentsByQuestionId?.[questionId];
    if (questionAttachments !== undefined && questionAttachments.length > 0) {
      const refs: Array<{ readonly sha256: Sha256Hex; readonly name: string }> = [];
      for (const attachment of questionAttachments) {
        const sha256 = getHash(attachment.id);
        if (sha256 === undefined) return undefined;
        refs.push({ sha256, name: attachment.name });
      }
      refs.sort((left, right) =>
        left.sha256 !== right.sha256
          ? left.sha256 < right.sha256
            ? -1
            : 1
          : left.name < right.name
            ? -1
            : left.name > right.name
              ? 1
              : 0,
      );
      normalizedFiles.push([questionId, refs]);
    }
  }

  return canonicalAnswerSha256({
    answers: normalizedAnswers,
    filesByQuestion: normalizedFiles,
  });
}

export function approvalRequestAnswerValue(input: {
  readonly requestKind: ProviderRequestKind;
  readonly prompt?: string | undefined;
  readonly title?: string | null | undefined;
  readonly reason?: string | undefined;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride | undefined;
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
    ...(input.title ? { title: input.title } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.fullAccessOverride ? { fullAccessOverride: input.fullAccessOverride } : {}),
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
