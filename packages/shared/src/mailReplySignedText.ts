import {
  mailAsks,
  type MailAgentMessage,
  type MailComment,
  type MailDetail,
  type MailId,
  type MailMessageId,
  type MailQuestion,
  type MailReply,
  type MailUserMessage,
  MessageId,
  type OpenMailQuestion,
  type SignedStatement,
} from "@t3tools/contracts";

import { canonicalAnswerSha256 } from "./signedText.ts";

export const saysNothing = ({ text, answers, comments, files }: MailReply) =>
  text.trim() === "" &&
  Object.keys(answers).length === 0 &&
  comments.length === 0 &&
  files.length === 0;

const isOn =
  (questionId: string) =>
  ({ on }: MailComment) =>
    on.what === "question" && on.question === questionId;

export const replyForSender = (reply: MailReply, questionId: string | null): MailReply | null => {
  if (questionId === null) return reply;
  const { [questionId]: _, ...answers } = reply.answers;
  const isOnQuestion = isOn(questionId);
  const rest: MailReply = {
    ...reply,
    answers,
    comments: reply.comments.filter((comment) => !isOnQuestion(comment)),
  };
  return saysNothing(rest) && rest.action === undefined ? null : rest;
};

export const replyForPolicyAgent = (reply: MailReply, questionId: string): MailReply | null => {
  const answer = reply.answers[questionId];
  const mine: MailReply = {
    text: "",
    answers: answer === undefined ? {} : { [questionId]: answer },
    comments: reply.comments.filter(isOn(questionId)),
    files: [],
  };
  return saysNothing(mine) ? null : mine;
};

type ReplyData = {
  readonly mailId: MailId;
  readonly lastSeen: number;
  readonly reply: MailReply;
  readonly kind?: { readonly is: "answer" | "chat"; readonly by: "user" | "t3" } | undefined;
};

type MailReplyInput = ReplyData & {
  readonly title: string;
} & (
    | {
        readonly scope: "sender";
        readonly messages: ReadonlyArray<
          MailDetail["messages"][number] | MailAgentMessage | MailUserMessage
        >;
      }
    | { readonly scope: "policy_agent"; readonly question: OpenMailQuestion }
  );

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const sortedAnswers = (reply: MailReply) =>
  Object.entries(reply.answers).sort(([left], [right]) => compareText(left, right));

const plainQuestion = ({
  predicted: _,
  askedBy: _by,
  ...question
}: MailQuestion & Pick<OpenMailQuestion, "askedBy">) => question;

function askOf(input: MailReplyInput) {
  const { mailId, lastSeen, title, scope } = input;
  const base = { v: 1, scope, mailId, lastSeen, title };
  if (scope === "policy_agent") return { ...base, question: plainQuestion(input.question) };
  const agents = input.messages
    .filter((message) => message.by === "agent")
    .filter((message) => message.seq <= lastSeen);
  const { questions, actions } = mailAsks<MailQuestion & Pick<OpenMailQuestion, "askedBy">>(agents);
  const clicked = input.reply.action;
  return {
    ...base,
    inReplyTo: agents.find((message) => message.seq === lastSeen)?.id ?? null,
    questions: questions.filter((q) => q.askedBy !== "policy_agent").map(plainQuestion),
    action: clicked
      ? (actions.find(({ id, label }) => id === clicked.id && label === clicked.label) ?? null)
      : null,
  };
}

export const computeMailReplyAskSha256 = (input: MailReplyInput) =>
  canonicalAnswerSha256(askOf(input));

export function computeMailReplyContextSha256({
  scope,
  mailId,
  lastSeen,
  reply,
  kind,
}: ReplyData & Pick<MailReplyInput, "scope">) {
  return canonicalAnswerSha256({
    v: 1,
    scope,
    mailId,
    lastSeen,
    ...(kind?.by === "user" ? { kind: kind.is } : {}),
    text: reply.text,
    ...(reply.action ? { action: { id: reply.action.id, label: reply.action.label } } : {}),
    answers: sortedAnswers(reply),
    comments: reply.comments,
    files: [...reply.files].sort(
      (a, b) => compareText(a.name, b.name) || compareText(a.sha256, b.sha256),
    ),
  });
}

const commentTarget = (on: MailComment["on"]) => {
  switch (on.what) {
    case "picture":
      return `pin ${on.pin} on ${on.file}`;
    case "text":
      return `${on.file ?? "text"}: ${on.quote}`;
    case "result":
      return `result ${on.card}/${on.row}`;
    case "html":
      return `HTML ${on.card}${on.part ? " " + on.part : ""}`;
    case "question":
      return `question ${on.question}`;
  }
};

function wrapLines(text: string): string {
  const lines: string[] = [];
  for (const line of text.replace(/\r\n?/gu, "\n").split("\n")) {
    let start = 0;
    let end = 0;
    let bytes = 0;
    for (const char of line) {
      const point = char.codePointAt(0)!;
      const size = point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
      if (bytes + size > 4096) {
        lines.push(line.slice(start, end));
        start = end;
        bytes = 0;
      }
      bytes += size;
      end += char.length;
    }
    lines.push(line.slice(start));
  }
  return lines.join("\n");
}

export function formatMailReplySignedText(input: MailReplyInput) {
  const { reply, kind } = input;
  const ask = askOf(input);
  const questions = "question" in ask ? [ask.question] : ask.questions;
  const lines: string[] = [];
  if (kind?.by === "user") lines.push(`Kind: ${kind.is}`);
  if (reply.action) lines.push(`Action: ${reply.action.label}`);
  for (const [id, answer] of sortedAnswers(reply)) {
    const question = questions.find((q) => q.id === id);
    const value =
      "typed" in answer
        ? answer.typed
        : answer.picked.length === 0
          ? "none"
          : answer.picked
              .map(
                (pick) =>
                  question?.options.find(({ value, label }) => (value ?? label) === pick)?.label ??
                  pick,
              )
              .join(", ");
    lines.push(`Answer (${question?.question ?? id}): ${value}`);
  }
  for (const { seq, on, text } of reply.comments) {
    lines.push(`Comment (msg ${seq}, ${commentTarget(on)}): ${text}`);
  }
  if (reply.text) lines.push(reply.text);
  return wrapLines(lines.join("\n"));
}

export function composeSignedMailReply(input: MailReplyInput) {
  return {
    text: formatMailReplySignedText(input),
    answers: [
      { id: `mail:${input.mailId}:${input.lastSeen}`, sha256: computeMailReplyAskSha256(input) },
    ],
    files: input.reply.files.map(({ sha256, name }) => ({ sha256, name })),
    contextSha256: computeMailReplyContextSha256(input),
  };
}

export function buildMailReplyStatement(
  input: MailReplyInput &
    Pick<SignedStatement, "signers" | "to" | "date"> & { readonly messageId: MailMessageId },
) {
  const { text, ...headers } = composeSignedMailReply(input);
  const statement: SignedStatement = {
    version: 1,
    kind: "mail-reply",
    signers: input.signers,
    to: input.to,
    id: MessageId.make(
      `mail-reply:${input.scope === "policy_agent" ? "policy-agent:" : ""}${input.messageId}`,
    ),
    date: input.date,
    ...headers,
  };
  return { statement, text };
}
