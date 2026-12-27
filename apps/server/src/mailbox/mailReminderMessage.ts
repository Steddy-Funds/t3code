import type { MailId, MailQuestion, MailReply } from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";

import {
  dayOnTheirClock,
  inert,
  type MailReplyMessageInput,
  named,
  quoted,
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
  readonly replies: ReadonlyArray<MailReply>;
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
  const told = mails.map(({ mailId, title, questions, replies, waitingReply }) => ({
    waitingReply,
    mail: `${named(title)} (\`${mailId}\`)`,
    said: replies.flatMap((reply) => wordsOf(reply, questions)),
  }));
  const maxChars = Math.min(
    WORDS_MAX_CHARS,
    Math.floor(ALL_WORDS_MAX_CHARS / Math.max(1, told.flatMap(({ said }) => said).length)),
  );
  return [
    `This is a reminder from T3 Code, not a message from the user. They answered ${mails.length === 1 ? "a mail of yours" : `${mails.length} mails of yours`}, and you haven't written there since:`,
    ...told.map(({ mail, said, waitingReply }) =>
      [
        mail,
        ...waitingReplyNotice(waitingReply, timeZone),
        ...said.map(({ from, words }) => `${from}\n${quoted(inert(truncate(words, maxChars)))}`),
      ].join("\n"),
    ),
    from === undefined
      ? `${whenToReply(timeZone)} T3 Code won't remind you of this again.`
      : `The mail stayed on ${named(from)}. Always answer questions they need answered in a new mail with \`t3_mail_send\`, even if you answered in this thread. Otherwise mail only what they asked to see, must act on or need to know now. For later, use \`deliverAt\` and say nothing before. ${dayOnTheirClock(timeZone)} No receipt. T3 Code won't remind you of this again.`,
  ].join("\n\n");
};
