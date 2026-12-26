import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

import { ASYNC_ANSWER, fit, mailReplyWrittenOut, writtenOut } from "../threadRecords/userWords.ts";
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

const saidIn = (message: OrchestrationV2ConversationMessage): ReadonlyArray<string> => {
  if (message.id.startsWith(ASYNC_ANSWER)) return [];
  if (!isMailReply(message.id)) return ownPieces(writtenOut(message));
  const { answers, strayComments, typed } = mailReplyWords(
    message.text,
    message.context?.typedLength ?? 0,
  );
  return [
    ...answers.map(({ answer }) => fit(answer, ANSWER_CHARS)),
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
  isMailReply(message.id) ? mailReplyWrittenOut(message).text : writtenOut(message);

export const hasWordsOutsideQuotes = (whole: string, words: string) =>
  oneHas(ownPieces(whole), words);
