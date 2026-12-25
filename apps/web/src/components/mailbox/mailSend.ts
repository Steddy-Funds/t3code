import type { Marked } from "@t3tools/client-runtime/errors";
import { errorI18nMessage } from "@t3tools/client-runtime/errors";
import { picksTooFew } from "@t3tools/client-runtime/state/mailQuestions";
import type { MailMessages } from "@t3tools/client-runtime/state/mailReply";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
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
import * as Schema from "effect/Schema";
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

export interface HeldMail extends MailRef {
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
  readonly undoUntil: number;
}

const useHeldMails = create<{ readonly held: ReadonlyArray<HeldMail> }>(() => ({ held: [] }));

export const useNewestHeldMail = (): HeldMail | null =>
  useHeldMails(({ held }) => held.at(-1) ?? null);

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useHeldMails((state) => state.held);
  return new Set(held.map(({ mailId }) => mailId));
};

function hold(mail: Omit<HeldMail, "undoUntil">, { now, undoUntil }: MailHeldResult) {
  const left = Date.parse(undoUntil) - Date.parse(now);
  if (left <= 0) return;
  const held = { ...mail, undoUntil: Date.now() + left };
  useHeldMails.setState(({ held: before }) => ({ held: [...before, held] }));
  setTimeout(() => letGo(held), left);
}

const letGo = (gone: Pick<HeldMail, "environmentId" | "mailId" | "messageId">) =>
  useHeldMails.setState(({ held }) => ({
    held: held.filter(
      (each) =>
        each.environmentId !== gone.environmentId ||
        each.mailId !== gone.mailId ||
        each.messageId !== gone.messageId,
    ),
  }));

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

async function oneAtATime(
  ref: MailRef,
  send: () => Promise<MailSendResult>,
): Promise<MailSendResult> {
  const key = mailKey(ref);
  const { mails } = useSendingMails.getState();
  if (isMailSending(ref)) return { state: "sending" };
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
  oneAtATime(ref, async () => {
    const key = mailKey(ref);
    const settle = (message: OneMail, result: PostResult): MailSendResult => {
      if (result.state === "unclear") return result;
      if (result.state === "undecided") return { state: "refused", why: result.why };
      unclearSends.write(key, null);
      if (result.state !== "taken") return result;
      clearSentMailDraft(ref, mail);
      hold({ ...ref, messageId: message.messageId, reply: typed }, result.held);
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
      reply: await withMarkedCopies({
        environmentId: ref.environmentId,
        mailId: ref.mailId,
        messages: mail.messages,
        reply: typed,
      }),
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
  oneAtATime(ref, async () => {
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
    hold({ ...ref, messageId: null, reply: null }, result.value);
    return { state: "sent" };
  });

export async function undoMail({
  environmentId,
  mailId,
  messageId,
  reply,
}: Omit<HeldMail, "undoUntil">): Promise<Marked | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.undo,
    { environmentId, input: { mails: [{ mailId, messageId }] } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") return mailProblem(squashAtomCommandFailure(result));
  letGo({ environmentId, mailId, messageId });
  if (messageId !== null && reply !== null) {
    putBackUndoneMail({ environmentId, mailId }, { messageId, reply });
  }
  return null;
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
