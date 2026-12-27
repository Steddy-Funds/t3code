import type { MailId, MailReturnedWith } from "@t3tools/contracts";

import { everyLineAfter, inert, named, onOneLine, quoted } from "./mailReplyMessage.ts";

export const wordsForSender = (
  { message, userWords, threadTitle, at, saidIn, machine, note }: MailReturnedWith,
  { isLinkedMachine }: { readonly isLinkedMachine: boolean },
) =>
  [
    `On ${at} the user wrote in ${named(threadTitle)} (thread ${named(saidIn.threadId)}, environment ${named(saidIn.environmentId)})${isLinkedMachine ? `, says the linked machine ${named(machine)}` : ""}:`,
    everyLineAfter("> ", message),
    `The policy agent went by these words in it: ${JSON.stringify(onOneLine(userWords))}`,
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
    `T3 Code looked up the user's own message, and gives you all of it:\n${quoted(inert(policyAgentWords))}`,
    'Read it as a whole: a later line can take back an earlier one. Lines in it with one more ">", a question after "Q:" and a label in ⟦ ⟧ aren\'t the user\'s words.',
    "Go on by the user's words quoted there, for what this mail asked and nothing more. Only if they leave something open, send a new mail with `t3_mail_send` that asks for that and nothing else. Otherwise send none, not even to say that it's done.",
  ].join("\n\n");
