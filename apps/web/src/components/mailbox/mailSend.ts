import type { Marked } from "@t3tools/client-runtime/errors";
import { errorI18nMessage } from "@t3tools/client-runtime/errors";
import { isPolicyOnlyReply, picksTooFew } from "@t3tools/client-runtime/state/mailQuestions";
import type { MailboxView } from "@t3tools/client-runtime/state/mailbox";
import type { MailMessages } from "@t3tools/client-runtime/state/mailReply";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  MAIL_REPLY_MAX_FILES,
  type MailDetail,
  type MailHeldResult,
  MailId,
  MailMessageId,
  mailOpenAsks,
  MailReply,
  mailReplyProblem,
  type MailSurface,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { create } from "zustand";

import { isElectron } from "~/env";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxEnvironment } from "~/state/mailbox";

import { clearSentMailDraft, putBackUndoneMail } from "./mailDraft";
import { keptPerMail, mailKey, type MailRef } from "./mailStorage";
import { withMarkedCopies } from "./markedMailCopies";

export const MAIL_SURFACE: MailSurface = isElectron ? "desktop" : "web";

export type HeldMail =
  | (MailRef & {
      readonly kind: "reply";
      readonly messageId: MailMessageId;
      readonly reply: MailReply;
      readonly staysOpen?: boolean;
      readonly undoUntil: number;
    })
  | (MailRef & {
      readonly kind: "done";
      readonly messageId: null;
      readonly reply: null;
      readonly undoUntil: number;
    })
  | (MailRef & {
      readonly kind: "delay";
      readonly until: string;
      readonly previousUntil: string | null;
      readonly undoUntil: number;
    });

export type UndoableMail =
  | Omit<Extract<HeldMail, { kind: "reply" }>, "undoUntil">
  | Omit<Extract<HeldMail, { kind: "done" }>, "undoUntil">
  | Omit<Extract<HeldMail, { kind: "delay" }>, "undoUntil">;

const DELAY_UNDO_MS = 10_000;

type HeldRecord = {
  readonly entry: HeldMail;
  readonly notice: boolean;
};

const useHeldMails = create<{ readonly held: ReadonlyArray<HeldRecord> }>(() => ({ held: [] }));
const holdTimers = new Map<HeldMail, ReturnType<typeof setTimeout>>();
const delayTracks = new WeakMap<Extract<HeldMail, { kind: "delay" }>, { seenDelayed: boolean }>();
const delayWatchers = new Map<EnvironmentId, () => void>();

const leavesQueue = (entry: HeldMail) => !(entry.kind === "reply" && entry.staysOpen === true);

const isHiddenOnOpenMail = (entry: HeldMail, openMailId: string | null) =>
  entry.mailId === openMailId &&
  ((entry.kind === "delay" && entry.previousUntil === null) ||
    (entry.kind === "reply" && entry.staysOpen === true));

export const useNewestHeldMail = (openMailId: string | null = null): HeldMail | null =>
  useHeldMails(
    ({ held }) =>
      held.findLast(({ entry, notice }) => notice && !isHiddenOnOpenMail(entry, openMailId))
        ?.entry ?? null,
  );

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useHeldMails((state) => state.held);
  return new Set(held.filter(({ entry }) => leavesQueue(entry)).map(({ entry }) => entry.mailId));
};

export const getHeldMailIds = (): ReadonlySet<string> =>
  new Set(
    useHeldMails
      .getState()
      .held.filter(({ entry }) => leavesQueue(entry))
      .map(({ entry }) => entry.mailId),
  );

function dropHeld(predicate: (entry: HeldMail) => boolean) {
  let droppedDelay = false;
  useHeldMails.setState(({ held }) => {
    const kept: Array<HeldRecord> = [];
    for (const record of held) {
      if (predicate(record.entry)) {
        if (record.entry.kind === "delay") droppedDelay = true;
        const timer = holdTimers.get(record.entry);
        if (timer !== undefined) {
          clearTimeout(timer);
          holdTimers.delete(record.entry);
        }
      } else {
        kept.push(record);
      }
    }
    return kept.length === held.length ? { held } : { held: kept };
  });
  if (droppedDelay) syncDelayWatchers();
}

export const clearHeldMails = () => dropHeld(() => true);

function dismissHeldNotices() {
  useHeldMails.setState(({ held }) =>
    held.some(({ notice }) => notice)
      ? { held: held.map((record) => (record.notice ? { ...record, notice: false } : record)) }
      : { held },
  );
}

function reconcileHeldDelays(environmentId: EnvironmentId, view: MailboxView | null) {
  if (view === null) return;
  const nowMs = Date.parse(view.now);
  dropHeld((entry) => {
    if (entry.kind !== "delay" || entry.environmentId !== environmentId) return false;
    const current = view.mails.find(({ id }) => id === entry.mailId);
    if (current === undefined) return true;
    if (current.status.state === "delayed") {
      const track = delayTracks.get(entry);
      if (track !== undefined) track.seenDelayed = true;
      return false;
    }
    if (current.status.state !== "open") return true;
    if (delayTracks.get(entry)?.seenDelayed) return true;
    const untilMs = Date.parse(entry.until);
    if (Number.isNaN(untilMs)) return true;
    if (!Number.isNaN(nowMs) && nowMs >= untilMs) return true;
    const queuedMs = current.queuedAt === undefined ? Number.NaN : Date.parse(current.queuedAt);
    return !Number.isNaN(queuedMs) && queuedMs >= untilMs;
  });
}

function syncDelayWatchers() {
  const active = new Set<EnvironmentId>();
  for (const { entry } of useHeldMails.getState().held) {
    if (entry.kind === "delay") active.add(entry.environmentId);
  }
  for (const [environmentId, unsubscribe] of delayWatchers) {
    if (!active.has(environmentId)) {
      unsubscribe();
      delayWatchers.delete(environmentId);
    }
  }
  for (const environmentId of active) {
    const atom = mailboxEnvironment.mailbox(environmentId);
    if (!delayWatchers.has(environmentId)) {
      const unsubscribe = appAtomRegistry.subscribe(atom, (result) =>
        reconcileHeldDelays(environmentId, Option.getOrNull(AsyncResult.value(result))),
      );
      delayWatchers.set(environmentId, unsubscribe);
    }
    reconcileHeldDelays(
      environmentId,
      Option.getOrNull(AsyncResult.value(appAtomRegistry.get(atom))),
    );
  }
}

const clearHeldDelay = ({ environmentId, mailId }: MailRef) =>
  dropHeld(
    (entry) =>
      entry.kind === "delay" && entry.environmentId === environmentId && entry.mailId === mailId,
  );

function keepHeld(held: HeldMail, durationMs: number) {
  if (durationMs <= 0) return;
  useHeldMails.setState(({ held: before }) => ({
    held: [...before, { entry: held, notice: true }],
  }));
  holdTimers.set(
    held,
    setTimeout(() => dropHeld((entry) => entry === held), durationMs),
  );
  if (held.kind === "delay") syncDelayWatchers();
}

function hold(
  mail:
    | Omit<Extract<HeldMail, { kind: "reply" }>, "undoUntil">
    | Omit<Extract<HeldMail, { kind: "done" }>, "undoUntil">,
  { now, undoUntil }: MailHeldResult,
) {
  clearHeldDelay(mail);
  dismissHeldNotices();
  const left = Date.parse(undoUntil) - Date.parse(now);
  keepHeld({ ...mail, undoUntil: Date.now() + left }, left);
}

const letGo = (gone: UndoableMail) =>
  dropHeld((each) => {
    if (each.environmentId !== gone.environmentId || each.mailId !== gone.mailId) return false;
    if (gone.kind === "delay") {
      return (
        each.kind === "delay" &&
        each.until === gone.until &&
        each.previousUntil === gone.previousUntil
      );
    }
    return each.kind === gone.kind && each.messageId === gone.messageId;
  });

const useSentHere = create<{ readonly ids: ReadonlySet<string> }>(() => ({ ids: new Set() }));

export const useWasSentHere = (id: string | null): boolean =>
  useSentHere(({ ids }) => id !== null && ids.has(id));

const sendsHere = (id: string) =>
  useSentHere.setState(({ ids }) => ({ ids: new Set([...ids, id]) }));

const OneMail = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  lastSeen: Schema.Number,
  reply: MailReply,
});
type OneMail = typeof OneMail.Type;

const unclearSends = keptPerMail(
  "t3code:mail-unclear-sends:v1",
  Schema.Struct({ typed: MailReply, message: OneMail }),
);

const useSendingMails = create<{ readonly mails: ReadonlySet<string> }>(() => ({
  mails: new Set(),
}));

export const useIsMailSending = (ref: MailRef): boolean =>
  useSendingMails(({ mails }) => mails.has(mailKey(ref)));

export const isMailSending = (ref: MailRef): boolean =>
  useSendingMails.getState().mails.has(mailKey(ref));

export type MailSendResult =
  | { readonly state: "sent" }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly newest: number }
  | { readonly state: "unclear"; readonly what: "reply" | "done" }
  | { readonly state: "refused"; readonly why: Marked };

export type MailDelayResult =
  | { readonly state: "delayed" }
  | { readonly state: "sending" }
  | { readonly state: "unclear" }
  | { readonly state: "refused"; readonly why: Marked };

export type MailUndoResult =
  | { readonly state: "undone" }
  | { readonly state: "busy" }
  | { readonly state: "unclear" }
  | { readonly state: "refused"; readonly why: Marked };

async function oneAtATime<T>(ref: MailRef, busy: T, send: () => Promise<T>): Promise<T> {
  const key = mailKey(ref);
  const { mails } = useSendingMails.getState();
  if (isMailSending(ref)) return busy;
  useSendingMails.setState({ mails: new Set([...mails, key]) });
  try {
    return await send();
  } finally {
    useSendingMails.setState((state) => ({
      mails: new Set([...state.mails].filter((each) => each !== key)),
    }));
  }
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

async function post(ref: MailRef, message: OneMail): Promise<PostResult> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.reply,
    { environmentId: ref.environmentId, input: { mails: [message], surface: MAIL_SURFACE } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return { state: "taken", held: result.value };
  if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear", what: "reply" };
  const error = squashAtomCommandFailure(result);
  return decidesTheReply(error) ? refusal(error) : { state: "undecided", why: mailProblem(error) };
}

async function wasUndoneSince(
  { environmentId, mailId }: MailRef,
  { messageId }: OneMail,
): Promise<boolean | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.readMail,
    { environmentId, input: { mailId } },
    { reportFailure: false },
  );
  return result._tag === "Success"
    ? !result.value.messages.some(({ id }) => id === messageId)
    : null;
}

export const sendMailReply = (
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  typed: MailReply,
): Promise<MailSendResult> =>
  oneAtATime<MailSendResult>(ref, { state: "sending" }, async () => {
    const key = mailKey(ref);
    const settle = (message: OneMail, result: PostResult): MailSendResult => {
      if (result.state === "unclear") return result;
      if (result.state === "undecided") return { state: "refused", why: result.why };
      unclearSends.write(key, null);
      if (result.state !== "taken") return result;
      clearSentMailDraft(ref, mail);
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

    const before = unclearSends.read()[key];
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
    }
    const typedProblem = replyProblem(mail.messages, typed);
    if (typedProblem !== null) return { state: "refused", why: typedProblem };
    const message: OneMail = {
      mailId: ref.mailId,
      messageId: MailMessageId.make(randomUUID()),
      lastSeen,
      reply: await withMarkedCopies({ ...ref, messages: mail.messages, reply: typed }),
    };
    const problem = replyProblem(mail.messages, message.reply);
    if (problem !== null) return { state: "refused", why: problem };
    sendsHere(message.messageId);
    unclearSends.write(key, { typed, message });
    const result = await post(ref, message);
    if (result.state === "undecided") unclearSends.write(key, null);
    return settle(message, result);
  });

export const doneId = (mailId: MailId, lastSeen: number): string => `${mailId}@${lastSeen}`;

export const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
  oneAtATime<MailSendResult>(ref, { state: "sending" }, async () => {
    const { environmentId, mailId } = ref;
    sendsHere(doneId(mailId, lastSeen));
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.done,
      { environmentId, input: { mails: [{ mailId, lastSeen }], surface: MAIL_SURFACE } },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear", what: "done" };
    if (result._tag === "Failure") return refusal(squashAtomCommandFailure(result));
    hold({ ...ref, kind: "done", messageId: null, reply: null }, result.value);
    return { state: "sent" };
  });

export const delayMail = (
  ref: MailRef,
  until: string | null,
  previousUntil: string | null = null,
): Promise<MailDelayResult> =>
  oneAtATime<MailDelayResult>(ref, { state: "sending" }, async () => {
    const { environmentId, mailId } = ref;
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.delay,
      { environmentId, input: { mailIds: [mailId], until } },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear" };
    if (result._tag === "Failure") {
      return { state: "refused", why: mailProblem(squashAtomCommandFailure(result)) };
    }
    clearHeldDelay(ref);
    if (until !== null) {
      const remainingMs = Math.min(DELAY_UNDO_MS, Date.parse(until) - Date.now());
      if (remainingMs > 0) {
        const entry: Extract<HeldMail, { kind: "delay" }> = {
          ...ref,
          kind: "delay",
          until,
          previousUntil,
          undoUntil: Date.now() + remainingMs,
        };
        delayTracks.set(entry, { seenDelayed: false });
        keepHeld(entry, remainingMs);
      }
    }
    return { state: "delayed" };
  });

const TERMINAL_UNDO_ERRORS: ReadonlySet<string | null> = new Set([
  "MailNotFoundError",
  "MailAlreadyClosedError",
  "MailNotYourTurnError",
  "MailUndoTooLateError",
  "MailboxNotAvailableError",
]);

export function undoMail(held: UndoableMail): Promise<MailUndoResult> {
  return oneAtATime<MailUndoResult>(held, { state: "busy" }, async () => {
    if (held.kind === "delay") {
      const result = await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.delay,
        {
          environmentId: held.environmentId,
          input: { mailIds: [held.mailId], until: held.previousUntil },
        },
        { reportFailure: false },
      );
      if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear" };
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        if (TERMINAL_UNDO_ERRORS.has(tagOf(error))) letGo(held);
        return { state: "refused", why: mailProblem(error) };
      }
      letGo(held);
      return { state: "undone" };
    }
    const { environmentId, mailId, messageId, reply } = held;
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.undo,
      { environmentId, input: { mails: [{ mailId, messageId }] } },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear" };
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      if (TERMINAL_UNDO_ERRORS.has(tagOf(error))) letGo(held);
      return { state: "refused", why: mailProblem(error) };
    }
    letGo(held);
    if (messageId !== null && reply !== null) {
      putBackUndoneMail({ environmentId, mailId }, { messageId, reply });
    }
    return { state: "undone" };
  });
}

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

const decidesTheReply = (error: unknown): boolean => DECISIONS.has(tagOf(error));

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
  MailboxNotAvailableError: msg("This mailbox machine needs a newer T3 Code for that."),
};

function mailProblem(error: unknown): Marked {
  const known = PROBLEMS[tagOf(error) ?? ""];
  return known ?? errorI18nMessage(error)?.[0] ?? msg("That didn't work. Try again.");
}

const isTooLong = ({ text, answers, comments }: MailReply): boolean => {
  const typed = Object.values(answers).map((answer) => ("typed" in answer ? answer.typed : ""));
  const single = [...typed, ...comments.map((comment) => comment.text)];
  return (
    comments.length > MAIL_REPLY_MAX_COMMENTS ||
    single.some(({ length }) => length > MAIL_COMMENT_MAX_CHARS) ||
    [text, ...single].join("").length > MAIL_REPLY_MAX_CHARS
  );
};

function replyProblem(messages: MailMessages, reply: MailReply): Marked | null {
  if (mailReplyProblem(messages, reply) === null) return null;
  const short = mailOpenAsks(messages).questions.find((question) =>
    picksTooFew(question, reply.answers[question.id]),
  );
  if (short !== undefined) {
    return msg`Pick at least ${{ count: short.minSelections }} for "${{ question: short.header }}", or none.`;
  }
  if (reply.files.length > MAIL_REPLY_MAX_FILES) {
    return msg`${{ count: MAIL_REPLY_MAX_FILES }} files is the most for one message. Send it in two.`;
  }
  const names = reply.files.map(({ name }) => name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) {
    return msg`Two files are called "${{ name: twice }}". Remove one of them.`;
  }
  return isTooLong(reply)
    ? msg("This is too long for one message. Send it in two.")
    : msg("The mailbox didn't take this reply.");
}
