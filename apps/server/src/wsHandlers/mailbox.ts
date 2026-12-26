import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as Mailbox from "../mailbox/Mailbox.ts";
import * as MailPush from "../mailbox/MailPush.ts";
import { handlerGroup } from "./handlerGroup.ts";

type Session = Pick<EnvironmentAuth.AuthenticatedSession, "sessionId">;

export const mailboxHandlers = Effect.fn("ws.mailboxHandlers")(function* (session: Session) {
  const mailbox = yield* Mailbox.Mailbox;
  const push = yield* MailPush.MailPush;

  return handlerGroup<`mailbox.${string}`>()({
    [WS_METHODS.mailboxSubscribe]: () => mailbox.changes,
    [WS_METHODS.mailboxGet]: (input) => mailbox.get(input),
    [WS_METHODS.mailboxClosed]: (input) => mailbox.closed(input),
    [WS_METHODS.mailboxDone]: (input) => mailbox.done(input),
    [WS_METHODS.mailboxReply]: (input) => mailbox.reply(input),
    [WS_METHODS.mailboxSaveDraft]: (input) => mailbox.saveDraft(input),
    [WS_METHODS.mailboxDelay]: (input) => mailbox.delay(input),
    [WS_METHODS.mailboxUndo]: (input) => mailbox.undo(input),
    [WS_METHODS.mailboxAddFile]: (input) => mailbox.addFile(input),
    [WS_METHODS.mailboxOpened]: (input) => mailbox.opened(input),
    [WS_METHODS.mailboxLeft]: (input) => mailbox.left(input),
    [WS_METHODS.mailboxGuidelines]: () => mailbox.guidelines,
    [WS_METHODS.mailboxPushKey]: () => push.key,
    [WS_METHODS.mailboxPushSubscribe]: (input) => push.subscribe(session.sessionId, input),
    [WS_METHODS.mailboxPushUnsubscribe]: (input) => push.unsubscribe(input),
  });
});
