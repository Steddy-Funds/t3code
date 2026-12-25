import {
  type MailAgentMessage,
  MailboxNotAvailableError,
  type MailId,
  type MailUserMessage,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export interface MailReplyMessage {
  readonly text: string;
  readonly typedLength: number;
}

export const mailReplyMessage = Effect.fn("mailReplyMessage")(
  (_input: {
    readonly mailId: MailId;
    readonly title: string;
    readonly earlier: ReadonlyArray<MailAgentMessage | MailUserMessage>;
    readonly message: MailUserMessage;
  }): Effect.Effect<MailReplyMessage, MailboxNotAvailableError> =>
    Effect.fail(new MailboxNotAvailableError({ operation: "mailReplyMessage" })),
);
