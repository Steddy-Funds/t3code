import { type MailboxLogoInput, type MailDetail, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as LogoIcons from "../LogoIcons.ts";
import * as Mailbox from "../mailbox/Mailbox.ts";
import * as MailPush from "../mailbox/MailPush.ts";
import { handlerGroup } from "./handlerGroup.ts";

const mailNamesLogoDomain = (detail: MailDetail, domain: string): boolean => {
  const wanted = domain.toLowerCase();
  const hasLogo = (question: {
    readonly icon?: { readonly logo: string } | { readonly picture: string };
  }) =>
    question.icon !== undefined &&
    "logo" in question.icon &&
    question.icon.logo.toLowerCase() === wanted;
  return (
    detail.questions.some(hasLogo) ||
    detail.messages.some(
      (message) => message.by === "agent" && (message.questions?.some(hasLogo) ?? false),
    )
  );
};

export const mailboxHandlers = Effect.gen(function* () {
  const mailbox = yield* Mailbox.Mailbox;
  const push = yield* MailPush.MailPush;
  const logoIcons = yield* Effect.serviceOption(LogoIcons.LogoIcons);

  const logo = Effect.fn("mailbox.logo")(function* ({ mailId, domain }: MailboxLogoInput) {
    if (Option.isNone(logoIcons)) return { icon: null };
    const detail = yield* mailbox
      .get({ mailId })
      .pipe(Effect.catchTags({ MailNotFoundError: () => Effect.succeed(null) }));
    if (detail === null || !mailNamesLogoDomain(detail, domain)) {
      return { icon: null };
    }
    const icon = yield* logoIcons.value.logoFor(domain);
    return { icon: icon ?? null };
  });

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
    [WS_METHODS.mailboxPushSubscribe]: (input) => push.subscribe(input),
    [WS_METHODS.mailboxPushUnsubscribe]: (input) => push.unsubscribe(input),
    [WS_METHODS.mailboxLogo]: logo,
  });
});
