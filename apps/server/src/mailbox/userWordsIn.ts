import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts";

import { ASYNC_ANSWER, fit, writtenOut } from "../threadRecords/userWords.ts";
import { isMailReply } from "./mailReplyMessage.ts";
import { mailReplyWords } from "./mailReplyWords.ts";

const CHARS_AROUND = 300;
const ANSWER_CHARS = 4_000;
const LABEL = /⟦[^⟦⟧\n]*⟧?/u;

export interface FoundUserWords {
  readonly passage: string;
  readonly inAnswerTo?: string;
}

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

const saidIn = (
  message: OrchestrationV2ConversationMessage,
): ReadonlyArray<{ readonly text: string; readonly inAnswerTo?: string }> => {
  if (message.id.startsWith(ASYNC_ANSWER)) return [];
  if (!isMailReply(message.id)) return ownPieces(writtenOut(message)).map((text) => ({ text }));
  const { answers, strayComments, typed } = mailReplyWords(
    message.text,
    message.context?.typedLength ?? 0,
  );
  return [
    ...answers.map(({ question, answer }) => ({
      text: fit(answer, ANSWER_CHARS),
      inAnswerTo: question,
    })),
    ...strayComments.map(({ text }) => ({ text: fit(text, ANSWER_CHARS) })),
    ...ownPieces(writtenOut({ ...message, text: typed })).map((text) => ({ text })),
  ];
};

export const userWordsIn = (
  message: OrchestrationV2ConversationMessage,
  words: string,
): FoundUserWords | null => {
  const wanted = alike(words);
  if (wanted === "") return null;
  for (const { text, inAnswerTo } of saidIn(message)) {
    const own = alike(text);
    const at = own.indexOf(wanted);
    if (at === -1) continue;
    const from = Math.max(at - CHARS_AROUND, 0);
    const to = Math.min(at + wanted.length + CHARS_AROUND, own.length);
    return {
      passage: `${from > 0 ? "…" : ""}${own.slice(from, to).toWellFormed()}${to < own.length ? "…" : ""}`,
      ...(inAnswerTo === undefined ? {} : { inAnswerTo }),
    };
  }
  return null;
};
