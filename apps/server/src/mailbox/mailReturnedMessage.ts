import type { EnvironmentId, MailId, MessageId, ThreadId } from "@t3tools/contracts";

import { inert, named, onOneLine, quoted } from "./mailReplyMessage.ts";
import type { FoundUserWords } from "./userWordsIn.ts";

export interface MessageOfUser {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
}

export const wordsForSender = ({
  passage,
  threadTitle,
  at,
  inAnswerTo,
  saidIn,
  note,
}: FoundUserWords & {
  readonly threadTitle: string;
  readonly at: string;
  readonly saidIn: MessageOfUser;
  readonly note?: string;
}) =>
  [
    `On ${at} the user wrote in ${named(threadTitle)} (thread ${named(saidIn.threadId)}, environment ${named(saidIn.environmentId)})${inAnswerTo === undefined ? "" : `, answering ${named(inAnswerTo)}`}:`,
    `"${passage}"`,
    ...(note === undefined
      ? []
      : [`The policy agent's own note, not the user's words: ${onOneLine(note)}`]),
  ].join("\n\n");

export const mailReturnedMessage = ({
  mailId,
  title,
  policyAgentWords,
  sentFrom,
}: {
  readonly mailId: MailId;
  readonly title: string;
  readonly policyAgentWords: string;
  readonly sentFrom: string | null;
}) =>
  [
    `Your mail ${named(title)} (\`${mailId}\`) came back. The policy agent, which screens the user's mail, returned it because the user's own words already answer it. The user hasn't seen the mail, and this message isn't from them.${sentFrom === null ? "" : ` The mail was sent from ${named(sentFrom)}, before this thread moved here.`}`,
    `T3 Code looked these words up in the user's own message:\n${quoted(inert(policyAgentWords))}`,
    "Go on by the user's words quoted there, for what this mail asked and nothing more. They leave something open: send a new mail with `t3_mail_send` that asks only for that.",
  ].join("\n\n");
