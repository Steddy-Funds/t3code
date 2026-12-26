import type { MailId } from "@t3tools/contracts";

import { inert, named, quoted } from "./mailReplyMessage.ts";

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
    `The policy agent wrote:\n${quoted(inert(policyAgentWords))}`,
    "Go on by the user's words quoted there, for what this mail asked and nothing more. They leave something open: send a new mail with `t3_mail_send` that asks only for that.",
  ].join("\n\n");
