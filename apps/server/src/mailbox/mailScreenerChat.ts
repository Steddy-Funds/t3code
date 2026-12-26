import { MailId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const SCREENER_CHAT = "mail-screener:";
const isMailId = Schema.is(MailId);

export const screenerChatOf = (mailId: MailId) => ThreadId.make(`${SCREENER_CHAT}${mailId}`);

export const mailScreenedIn = (threadId: ThreadId): MailId | null => {
  if (!threadId.startsWith(SCREENER_CHAT)) return null;
  const mailId = threadId.slice(SCREENER_CHAT.length);
  return isMailId(mailId) ? mailId : null;
};
