import type { MailId, MailQuestion, MailReply, MailUserMessage } from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";

import {
  dayOnTheirClock,
  EARLIER_ANSWER_DUE,
  inert,
  isMailChat,
  type MailReplyMessageInput,
  named,
  quoted,
  replyKindLine,
  waitingReplyNotice,
  whenToReply,
} from "./mailReplyMessage.ts";

const WORDS_MAX_CHARS = 2_000;
const ALL_WORDS_MAX_CHARS = 10_000;

export interface UnansweredMail {
  readonly mailId: MailId;
  readonly title: string;
  readonly waitingReply?: MailReplyMessageInput["waitingReply"];
  readonly questions: ReadonlyArray<MailQuestion>;
  readonly replies: ReadonlyArray<Pick<MailUserMessage, "reply" | "kind" | "bundle">>;
}

interface Words {
  readonly from: string;
  readonly words: string;
}

const wordsOf = (
  { text, comments, answers }: MailReply,
  questions: ReadonlyArray<MailQuestion>,
): ReadonlyArray<Words> => [
  ...Object.entries(answers).flatMap(([id, answer]) => {
    if (!("typed" in answer)) return [];
    const question = questions.find((each) => each.id === id)?.question ?? id;
    return [{ from: `To ${named(question)}:`, words: answer.typed }];
  }),
  ...comments.map((comment) => ({ from: "In a comment:", words: comment.text })),
  ...(text.trim() === "" ? [] : [{ from: "They wrote:", words: text }]),
];

export const mailReminderMessage = (
  mails: ReadonlyArray<UnansweredMail>,
  { from, timeZone }: { readonly from?: string; readonly timeZone?: string | undefined } = {},
) => {
  const told = mails.map(({ mailId, title, questions, replies, waitingReply }) => {
    const chat = replies.findLast(isMailChat);
    return {
      mail: `${named(title)} (\`${mailId}\`)`,
      chat: chat?.kind,
      earlier: chat !== undefined && chat !== replies.at(-1),
      waitingReply,
      said: replies.flatMap(({ reply }) => wordsOf(reply, questions)),
    };
  });
  const chats = told.filter(({ chat }) => chat !== undefined).length;
  const answerChat =
    from === undefined
      ? "Answer any open question or concern on this topic in this mail with `t3_mail`, action `reply`, even if you answered in this thread. Keep to this topic: a side question on another topic gets its own mail with `t3_mail_send`, and close this mail with `t3_mail`, action `done` if nothing is left for them on this topic (no receipt reply)."
      : "Answer any open question or concern in a new mail with `t3_mail_send`, even if you answered in this thread; send no receipt if nothing is left for them.";
  const maxChars = Math.min(
    WORDS_MAX_CHARS,
    Math.floor(ALL_WORDS_MAX_CHARS / Math.max(1, told.flatMap(({ said }) => said).length)),
  );
  return [
    `This is a reminder from T3 Code, not a message from the user. They ${chats === 0 ? "answered" : "wrote in"} ${mails.length === 1 ? "a mail of yours" : `${mails.length} mails of yours`}, and you haven't written there since:`,
    ...told.map(({ mail, chat, earlier, said, waitingReply }) =>
      [
        mail,
        ...waitingReplyNotice(waitingReply, timeZone),
        ...(chat === undefined
          ? []
          : [
              earlier && from === undefined
                ? EARLIER_ANSWER_DUE
                : `${replyKindLine(chat)} ${answerChat}`,
            ]),
        ...said.map(({ from, words }) => `${from}\n${quoted(inert(truncate(words, maxChars)))}`),
      ].join("\n"),
    ),
    [
      ...(from === undefined ? [] : [`The mail stayed on ${named(from)}.`]),
      ...(chats > 0 && chats < told.length ? ["For the other mails:"] : []),
      ...(chats === told.length
        ? []
        : [
            from === undefined
              ? whenToReply(timeZone)
              : `Always answer questions they need answered in a new mail with \`t3_mail_send\`, even if you answered in this thread. Otherwise mail only what they asked to see, must act on or need to know now. For later, use \`deliverAt\` and say nothing before. ${dayOnTheirClock(timeZone)} No receipt.`,
          ]),
      "T3 Code won't remind you of this again.",
    ].join(" "),
  ].join("\n\n");
};
