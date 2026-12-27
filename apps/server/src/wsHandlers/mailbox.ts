import {
  AuthSettingsWriteScope,
  type ClientSurface,
  type MailboxLogoInput,
  type MailDetail,
  type MailSaveDraftInput,
  type MailSurface,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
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

type Session = Pick<EnvironmentAuth.AuthenticatedSession, "sessionId" | "scopes" | "deviceType">;

const mailSurfaceOf = (surface: ClientSurface | undefined): MailSurface | undefined =>
  surface === "desktop" || surface === "web" || surface === "mobile" ? surface : undefined;

export const mailboxHandlers = Effect.fn("ws.mailboxHandlers")(function* (
  session: Session,
  socketClientSurface?: ClientSurface,
) {
  const mailbox = yield* Mailbox.Mailbox;
  const socket = Symbol();
  yield* Effect.addFinalizer(() => mailbox.devices.disconnect(socket));
  const push = yield* MailPush.MailPush;
  const logoIcons = yield* LogoIcons.LogoIcons;
  const socketSurface = mailSurfaceOf(socketClientSurface);
  const sessionSurface: MailSurface | undefined =
    session.deviceType === "mobile" || session.deviceType === "tablet" ? "mobile" : undefined;

  const logo = Effect.fn("mailbox.logo")(function* ({ mailId, domain }: MailboxLogoInput) {
    const detail = yield* mailbox
      .get({ mailId })
      .pipe(Effect.catchTags({ MailNotFoundError: () => Effect.succeed(null) }));
    if (detail === null || !mailNamesLogoDomain(detail, domain)) {
      return { icon: null };
    }
    const icon = yield* logoIcons.logoFor(domain);
    return { icon: icon ?? null };
  });

  const saveDraft = Effect.fn("mailbox.saveDraft")(function* (input: MailSaveDraftInput) {
    const result = yield* mailbox.saveDraft(input);
    const readsNoResult = input.basedOn === undefined;
    return readsNoResult ? undefined : result;
  });

  return handlerGroup<`mailbox.${string}`>()({
    [WS_METHODS.mailboxSubscribe]: () => mailbox.changes,
    [WS_METHODS.mailboxGet]: (input) => mailbox.get(input),
    [WS_METHODS.mailboxClosed]: (input) => mailbox.closed(input),
    [WS_METHODS.mailboxDone]: (input) => mailbox.done(input),
    [WS_METHODS.mailboxReply]: (input) => {
      const surface = socketSurface ?? sessionSurface;
      return mailbox.reply(surface === undefined ? input : { ...input, surface });
    },
    [WS_METHODS.mailboxSaveDraft]: saveDraft,
    [WS_METHODS.mailboxDraftVerdict]: (input) => mailbox.draftVerdict(input),
    [WS_METHODS.mailboxDelay]: (input) => mailbox.delay(input),
    [WS_METHODS.mailboxUndo]: (input) => mailbox.undo(input),
    [WS_METHODS.mailboxAddFile]: (input) => mailbox.addFile(input),
    [WS_METHODS.mailboxOpened]: (input) => mailbox.opened(input),
    [WS_METHODS.mailboxLeft]: (input) => mailbox.left(input),
    [WS_METHODS.mailboxGuidelines]: () => mailbox.guidelines,
    [WS_METHODS.mailboxPushKey]: () => push.key,
    [WS_METHODS.mailboxPushSubscribe]: (input) => push.subscribe(session.sessionId, input),
    [WS_METHODS.mailboxPushUnsubscribe]: (input) => push.unsubscribe(input),
    [WS_METHODS.mailboxRegisterDevice]: (input) =>
      mailbox.devices.register(session.sessionId, input, {
        socket,
        canManage: session.scopes.includes(AuthSettingsWriteScope),
      }),
    [WS_METHODS.mailboxDesktopPresence]: (input) =>
      mailbox.devices.presence(session.sessionId, input, socket),
    [WS_METHODS.mailboxSetDeviceEnabled]: mailbox.devices.setEnabled,
    [WS_METHODS.mailboxRemoveDevice]: mailbox.devices.remove,
    [WS_METHODS.mailboxSetApnsKey]: mailbox.devices.setApnsKey,
    [WS_METHODS.mailboxLogo]: logo,
  });
});
