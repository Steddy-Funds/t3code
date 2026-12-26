import { errorI18nMessage, type Marked } from "@t3tools/client-runtime/errors";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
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
import { isSelectedMailKey } from "./mailRouteParams";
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

const DELAY_UNDO_MS = 10_000;

export type UndoableMail = MailRef &
  (
    | {
        readonly kind: "reply";
        readonly messageId: MailMessageId;
        readonly reply: MailReply;
        readonly staysOpen?: boolean;
      }
    | { readonly kind: "done" }
    | { readonly kind: "delay"; readonly until: string }
  );

export type HeldMail = UndoableMail & { readonly undoUntil: number };

export interface HeldMailRecord {
  readonly entry: HeldMail;
  readonly notice: boolean;
}

export const isHeldHiddenOnOpenMail = (entry: HeldMail, openMailKey: string | null): boolean =>
  isSelectedMailKey(openMailKey, String(entry.environmentId), entry.mailId) &&
  (entry.kind === "delay" || (entry.kind === "reply" && entry.staysOpen === true));

export const newestHeldMailNotice = (
  records: ReadonlyArray<HeldMailRecord>,
  openMailKey: string | null = null,
): HeldMail | null =>
  records.findLast(({ entry, notice }) => notice && !isHeldHiddenOnOpenMail(entry, openMailKey))
    ?.entry ?? null;

export type MailDelayResult =
  | { readonly state: "delayed" }
  | { readonly state: "sending" }
  | { readonly state: "refused"; readonly why: Marked };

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
  readonly postDelay: (ref: MailRef, until: string | null) => Promise<MailCommandOutcome<unknown>>;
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
  readonly schedule?: (fn: () => void, ms: number) => void;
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

  let heldRecords: ReadonlyArray<HeldMailRecord> = [];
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

  const setHeld = (next: ReadonlyArray<HeldMailRecord>) => {
    heldRecords = next;
    heldList = next.map(({ entry }) => entry);
    notify(heldListeners);
  };

  const release = (matches: (held: HeldMail) => boolean) => {
    const remaining = heldRecords.filter(({ entry }) => !matches(entry));
    if (remaining.length === heldRecords.length) return;
    setHeld(remaining);
  };

  const clearDelay = (ref: MailRef) =>
    release((held) => held.kind === "delay" && mailKey(held) === mailKey(ref));

  const hold = (mail: UndoableMail, result: MailHeldResult | number) => {
    const key = mailKey(mail);
    const left =
      typeof result === "number" ? result : Date.parse(result.undoUntil) - Date.parse(result.now);
    const dismissed = heldRecords
      .filter(({ entry }) => !(entry.kind === "delay" && mailKey(entry) === key))
      .map((record) => (record.notice ? { ...record, notice: false } : record));
    if (left <= 0) {
      if (dismissed.length !== heldRecords.length || heldRecords.some(({ notice }) => notice)) {
        setHeld(dismissed);
      }
      return;
    }
    const held = { ...mail, undoUntil: now() + left };
    setHeld([...dismissed, { entry: held, notice: true }]);
    schedule(() => release((entry) => entry === held), left);
  };

  const sendsHere = (id: string) => {
    sentHereIds = new Set([...sentHereIds, id]);
    notify(sentHereListeners);
  };

  const oneAtATime = async <T extends MailSendResult | MailDelayResult>(
    ref: MailRef,
    send: () => Promise<T>,
  ): Promise<T | { readonly state: "sending" }> => {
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
    oneAtATime<MailSendResult>(ref, async () => {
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
          hold(
            {
              ...ref,
              kind: "reply",
              messageId: message.messageId,
              reply: typed,
              staysOpen: isPolicyOnlyReply(mail.messages, typed),
            },
            result.held,
          );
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
    oneAtATime<MailSendResult>(ref, async () => {
      sendsHere(doneId(ref.mailId, lastSeen));
      const result = await deps.postDone(ref, lastSeen);
      if (result._tag === "Unknown") return { state: "unclear", what: "done" };
      if (result._tag === "Failure") return refusal(result.error);
      hold({ ...ref, kind: "done" }, result.value);
      return { state: "sent" };
    });

  const delayMail = (ref: MailRef, until: string | null) =>
    oneAtATime<MailDelayResult>(ref, async () => {
      const result = await deps.postDelay(ref, until);
      if (result._tag !== "Success") {
        return {
          state: "refused",
          why: mailProblem(result._tag === "Failure" ? result.error : null),
        };
      }
      if (until === null) clearDelay(ref);
      else hold({ ...ref, kind: "delay", until }, DELAY_UNDO_MS);
      return { state: "delayed" };
    });

  const undoMail = async (held: UndoableMail): Promise<Marked | null> => {
    const { environmentId, mailId } = held;
    const ref = { environmentId, mailId };
    if (held.kind === "delay") {
      if (!heldList.some((entry) => entry === held && now() < entry.undoUntil)) {
        return mailProblem({ _tag: "MailUndoTooLateError" });
      }
      const result = await delayMail(ref, null);
      if (result.state === "refused") return result.why;
      return result.state === "delayed" ? null : mailProblem(null);
    }
    const messageId = held.kind === "reply" ? held.messageId : null;
    const result = await deps.postUndo(ref, messageId);
    if (result._tag === "Unknown") return mailProblem(null);
    if (result._tag === "Failure") return mailProblem(result.error);
    release(
      (entry) =>
        mailKey(entry) === mailKey(ref) &&
        entry.kind === held.kind &&
        (entry.kind !== "reply" || entry.messageId === messageId),
    );
    if (held.kind === "reply") deps.putBackUndone(ref, held);
    return null;
  };

  return {
    sendMailReply,
    finishMail,
    delayMail,
    undoMail,
    subscribeHeld: subscribe(heldListeners),
    getHeldRecords: () => heldRecords,
    getHeldList: () => heldList,
    subscribeSentHere: subscribe(sentHereListeners),
    wasSentHere: (id: string | null) => id !== null && sentHereIds.has(id),
    subscribeSending: subscribe(sendingListeners),
    isSending: (ref: MailRef) => sendingMailKeys.has(mailKey(ref)),
  };
}
