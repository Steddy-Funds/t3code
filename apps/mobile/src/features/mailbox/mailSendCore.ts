import { errorI18nMessage, type Marked } from "@t3tools/client-runtime/errors";
import {
  type MailDetail,
  type MailHeldResult,
  MailId,
  MailMessageId,
  MailReply,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { replyProblem } from "./mailReplyProblem";
import { type KeptPerMail, mailKey, type MailRef } from "./mailStorage";

export const OneMailSchema = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  lastSeen: Schema.Number,
  reply: MailReply,
});
export type OneMail = typeof OneMailSchema.Type;

export const UnclearSendSchema = Schema.Struct({
  typed: MailReply,
  message: OneMailSchema,
});
export type UnclearSend = typeof UnclearSendSchema.Type;

export interface HeldMail extends MailRef {
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
  readonly undoUntil: number;
}

export type MailSendResult =
  | { readonly state: "sent" }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly newest: number }
  | { readonly state: "unclear"; readonly what: "reply" | "done" }
  | { readonly state: "refused"; readonly why: Marked };

export type MailCommandOutcome<Value> =
  | { readonly _tag: "Success"; readonly value: Value }
  | { readonly _tag: "Unknown" }
  | { readonly _tag: "Failure"; readonly error: unknown };

export interface MailSenderDeps {
  readonly unclearSends: KeptPerMail<UnclearSend>;
  readonly newId: () => string;
  readonly withMarkedCopies: (input: {
    readonly environmentId: MailRef["environmentId"];
    readonly mailId: MailId;
    readonly messages: MailDetail["messages"];
    readonly reply: MailReply;
  }) => Promise<MailReply>;
  readonly postReply: (
    ref: MailRef,
    message: OneMail,
  ) => Promise<MailCommandOutcome<MailHeldResult>>;
  readonly readMail: (ref: MailRef) => Promise<MailDetail | null>;
  readonly postDone: (
    ref: MailRef,
    lastSeen: number,
  ) => Promise<MailCommandOutcome<MailHeldResult>>;
  readonly postUndo: (
    ref: MailRef,
    messageId: MailMessageId | null,
  ) => Promise<MailCommandOutcome<unknown>>;
  readonly clearSentDraft: (ref: MailRef, mail: MailDetail, sentReply: MailReply) => void;
  readonly putBackUndone: (
    ref: MailRef,
    undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
  ) => void;
  readonly onSendStateChange?: (
    ref: MailRef,
    state: { readonly sending: boolean; readonly deferDiskLoad: boolean },
  ) => void;
  readonly now?: () => number;
  readonly schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
}

export const doneId = (mailId: MailId, lastSeen: number): string => `${mailId}@${lastSeen}`;

const tagOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : null;

const DECISIONS: ReadonlySet<string | null> = new Set([
  "MailNotFoundError",
  "MailAlreadyClosedError",
  "MailMovedOnError",
  "MailNotYourTurnError",
  "MailReplyRefusedError",
  "MailMessageIdReusedError",
]);

export const decidesTheReply = (error: unknown): boolean => DECISIONS.has(tagOf(error));

const isMovedOn = (error: unknown): error is { readonly newest: number } =>
  tagOf(error) === "MailMovedOnError";

const PROBLEMS: Readonly<Record<string, Marked>> = {
  MailNotFoundError: msg("This mail isn't in the mailbox any more."),
  MailAlreadyClosedError: msg("This mail is already closed."),
  MailNotYourTurnError: msg("This mail was already answered. You can still send words."),
  MailReplyRefusedError: msg("The mailbox didn't take this reply."),
  MailHasQuestionsError: msg("This mail has questions, so it closes with an answer."),
  MailUndoTooLateError: msg("It's too late to undo this."),
  MailUndoNotNewestError: msg("You wrote again after this. Undo the newer message first."),
  MailboxUnreachableError: msg("The mailbox machine can't be reached."),
};

export function mailProblem(error: unknown): Marked {
  const known = PROBLEMS[tagOf(error) ?? ""];
  return known ?? errorI18nMessage(error)?.[0] ?? msg("That didn't work. Try again.");
}

function refusal(error: unknown): Extract<MailSendResult, { state: "moved_on" | "refused" }> {
  return isMovedOn(error)
    ? { state: "moved_on", newest: error.newest }
    : { state: "refused", why: mailProblem(error) };
}

type PostResult =
  | Exclude<MailSendResult, { state: "sent" | "sending" }>
  | { readonly state: "taken"; readonly held: MailHeldResult }
  | { readonly state: "undecided"; readonly why: Marked };

export function createMailSender(deps: MailSenderDeps) {
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? setTimeout;

  let heldList: ReadonlyArray<HeldMail> = [];
  let sentHereIds: ReadonlySet<string> = new Set();
  let sendingMailKeys: ReadonlySet<string> = new Set();

  const heldListeners = new Set<() => void>();
  const sentHereListeners = new Set<() => void>();
  const sendingListeners = new Set<() => void>();

  const notify = (listeners: ReadonlySet<() => void>) => {
    for (const listener of listeners) listener();
  };

  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const letGo = (gone: Pick<HeldMail, "environmentId" | "mailId" | "messageId">) => {
    heldList = heldList.filter(
      (each) =>
        each.environmentId !== gone.environmentId ||
        each.mailId !== gone.mailId ||
        each.messageId !== gone.messageId,
    );
    notify(heldListeners);
  };

  const hold = (mail: Omit<HeldMail, "undoUntil">, result: MailHeldResult) => {
    const left = Date.parse(result.undoUntil) - Date.parse(result.now);
    if (left <= 0) return;
    const held = { ...mail, undoUntil: now() + left };
    heldList = [...heldList, held];
    notify(heldListeners);
    schedule(() => letGo(held), left);
  };

  const sendsHere = (id: string) => {
    sentHereIds = new Set([...sentHereIds, id]);
    notify(sentHereListeners);
  };

  const oneAtATime = async (
    ref: MailRef,
    send: () => Promise<MailSendResult>,
  ): Promise<MailSendResult> => {
    const key = mailKey(ref);
    if (sendingMailKeys.has(key)) return { state: "sending" };
    sendingMailKeys = new Set([...sendingMailKeys, key]);
    notify(sendingListeners);
    try {
      return await send();
    } finally {
      sendingMailKeys = new Set([...sendingMailKeys].filter((each) => each !== key));
      notify(sendingListeners);
    }
  };

  const post = async (ref: MailRef, message: OneMail): Promise<PostResult> => {
    const result = await deps.postReply(ref, message);
    if (result._tag === "Success") return { state: "taken", held: result.value };
    if (result._tag === "Unknown") return { state: "unclear", what: "reply" };
    return decidesTheReply(result.error)
      ? refusal(result.error)
      : { state: "undecided", why: mailProblem(result.error) };
  };

  const wasUndoneSince = async (ref: MailRef, { messageId }: OneMail): Promise<boolean | null> => {
    const mail = await deps.readMail(ref);
    return mail === null ? null : !mail.messages.some(({ id }) => id === messageId);
  };

  const sendMailReply = (
    ref: MailRef,
    mail: MailDetail,
    lastSeen: number,
    typed: MailReply,
  ): Promise<MailSendResult> =>
    oneAtATime(ref, async () => {
      const key = mailKey(ref);
      deps.onSendStateChange?.(ref, { sending: true, deferDiskLoad: true });
      try {
        await deps.unclearSends.ready();
        const settle = (message: OneMail, result: PostResult): MailSendResult => {
          if (result.state === "unclear") return result;
          if (result.state === "undecided") return { state: "refused", why: result.why };
          deps.unclearSends.write(key, null);
          if (result.state !== "taken") return result;
          deps.clearSentDraft(ref, mail, typed);
          hold({ ...ref, messageId: message.messageId, reply: typed }, result.held);
          return { state: "sent" };
        };

        const before = deps.unclearSends.read()[key];
        const isSameAgain =
          before !== undefined &&
          before.message.lastSeen === lastSeen &&
          Equal.equals(before.typed, typed) &&
          !mail.messages.some(({ id }) => id === before.message.messageId);
        if (isSameAgain) {
          const { message } = before;
          sendsHere(message.messageId);
          const result = await post(ref, message);
          const undone = result.state === "taken" ? await wasUndoneSince(ref, message) : false;
          if (undone === null) return { state: "unclear", what: "reply" };
          if (!undone) return settle(message, result);
          deps.unclearSends.write(key, null);
        }

        const typedProblem = replyProblem(mail.messages, typed);
        if (typedProblem !== null) return { state: "refused", why: typedProblem };
        const message: OneMail = {
          mailId: ref.mailId,
          messageId: MailMessageId.make(deps.newId()),
          lastSeen,
          reply: await deps.withMarkedCopies({
            environmentId: ref.environmentId,
            mailId: ref.mailId,
            messages: mail.messages,
            reply: typed,
          }),
        };
        const problem = replyProblem(mail.messages, message.reply);
        if (problem !== null) return { state: "refused", why: problem };
        sendsHere(message.messageId);
        deps.unclearSends.write(key, { typed, message });
        await deps.unclearSends.flush();
        const result = await post(ref, message);
        if (result.state === "undecided") deps.unclearSends.write(key, null);
        return settle(message, result);
      } finally {
        deps.onSendStateChange?.(ref, {
          sending: false,
          deferDiskLoad: deps.unclearSends.read()[key] !== undefined,
        });
      }
    });

  const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
    oneAtATime(ref, async () => {
      sendsHere(doneId(ref.mailId, lastSeen));
      const result = await deps.postDone(ref, lastSeen);
      if (result._tag === "Unknown") return { state: "unclear", what: "done" };
      if (result._tag === "Failure") return refusal(result.error);
      hold({ ...ref, messageId: null, reply: null }, result.value);
      return { state: "sent" };
    });

  const undoMail = async ({
    environmentId,
    mailId,
    messageId,
    reply,
  }: Omit<HeldMail, "undoUntil">): Promise<Marked | null> => {
    const result = await deps.postUndo({ environmentId, mailId }, messageId);
    if (result._tag === "Unknown") return mailProblem(null);
    if (result._tag === "Failure") return mailProblem(result.error);
    letGo({ environmentId, mailId, messageId });
    if (messageId !== null && reply !== null) {
      deps.putBackUndone({ environmentId, mailId }, { messageId, reply });
    }
    return null;
  };

  return {
    sendMailReply,
    finishMail,
    undoMail,
    subscribeHeld: subscribe(heldListeners),
    getHeldList: () => heldList,
    subscribeSentHere: subscribe(sentHereListeners),
    wasSentHere: (id: string | null) => id !== null && sentHereIds.has(id),
    subscribeSending: subscribe(sendingListeners),
    isSending: (ref: MailRef) => sendingMailKeys.has(mailKey(ref)),
  };
}
