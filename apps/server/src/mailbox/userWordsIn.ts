import {
  type IdentityRosterSnapshot,
  messageStanding,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts";

import { LEGACY_PLAN_PROMPT_PREFIX } from "../identity/BackSigning.ts";
import {
  ASYNC_ANSWER,
  fit,
  isUserMessage,
  mailReplyWrittenOut,
  writtenOut,
} from "../threadRecords/userWords.ts";
import { isMailReply } from "./mailReplyMessage.ts";
import { mailReplyWords } from "./mailReplyWords.ts";

const ANSWER_CHARS = 4_000;
const LABEL = /⟦[^⟦⟧\n]*⟧?/u;

const alike = (text: string) =>
  text
    .normalize("NFC")
    .replace(/[“”„]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .replace(/[\s\u0085]+/gu, " ")
    .trim();

const ownPieces = (text: string) => {
  const pieces: Array<string> = [""];
  for (const line of text.split("\n")) {
    if (line.startsWith(">")) {
      pieces.push("");
      continue;
    }
    const [first = "", ...later] = line.split(LABEL);
    pieces.push(`${pieces.pop() ?? ""}\n${first}`, ...later);
  }
  return pieces;
};

export const isTheUsersOwn = (
  message: OrchestrationV2ConversationMessage,
  roster: IdentityRosterSnapshot,
) => {
  const standing = messageStanding(message, roster);
  return (
    isUserMessage(message) &&
    (standing === "person" || standing === "unsigned") &&
    message.context?.editedByAgent !== true &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    !message.text.startsWith(LEGACY_PLAN_PROMPT_PREFIX)
  );
};

const typedOut = (message: OrchestrationV2ConversationMessage) => {
  const { text, context } = message;
  return writtenOut({
    ...message,
    text: text.slice(Math.max(0, text.length - (context?.typedLength ?? text.length))),
  });
};

const saidIn = (message: OrchestrationV2ConversationMessage): ReadonlyArray<string> => {
  if (message.id.startsWith(ASYNC_ANSWER)) return [];
  if (!isMailReply(message.id)) return ownPieces(typedOut(message));
  const { answers, strayComments, typed } = mailReplyWords(
    message.text,
    message.context?.typedLength ?? 0,
  );
  return [
    ...answers.flatMap(({ answer, isNoneOfThese }) =>
      isNoneOfThese ? [] : [fit(answer, ANSWER_CHARS)],
    ),
    ...strayComments.map(({ text }) => fit(text, ANSWER_CHARS)),
    ...ownPieces(writtenOut({ ...message, text: typed })),
  ];
};

const oneHas = (pieces: ReadonlyArray<string>, words: string) => {
  const wanted = alike(words);
  return wanted !== "" && pieces.some((piece) => alike(piece).includes(wanted));
};

export const userWroteWordsIn = (message: OrchestrationV2ConversationMessage, words: string) =>
  oneHas(saidIn(message), words);

export const wholeMessage = (message: OrchestrationV2ConversationMessage) =>
  isMailReply(message.id) ? mailReplyWrittenOut(message).text : typedOut(message);

export const hasWordsOutsideQuotes = (whole: string, words: string) =>
  oneHas(ownPieces(whole), words);
