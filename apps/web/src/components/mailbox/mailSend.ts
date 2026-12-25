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
  MAIL_REPLY_MAX_FILES,
  type MailDetail,
  type MailHeldResult,
  MailMessageId,
  mailOpenAsks,
  type MailReply,
  mailReplyProblem,
  type MailReplyInput,
  type MailSurface,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { msg } from "gt-react";
import { create } from "zustand";

import { isElectron } from "~/env";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxEnvironment } from "~/state/mailbox";

import { clearSentMailDraft, type MailRef, putBackUndoneMail } from "./mailDraft";

export const MAIL_SURFACE: MailSurface = isElectron ? "desktop" : "web";

export interface HeldMail extends MailRef {
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
  readonly undoUntil: number;
}

const useHeldMails = create<{ readonly held: ReadonlyArray<HeldMail> }>(() => ({ held: [] }));

export const useNewestHeldMail = (): HeldMail | null =>
  useHeldMails(({ held }) => held.at(-1) ?? null);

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

type OneMail = MailReplyInput["mails"][number];

const unclear = new Map<string, OneMail>();

const keyOf = ({ environmentId, mailId }: MailRef) => JSON.stringify([environmentId, mailId]);

function messageToSend({ mailId, ...ref }: MailRef, lastSeen: number, reply: MailReply): OneMail {
  const before = unclear.get(keyOf({ mailId, ...ref }));
  return before !== undefined && before.lastSeen === lastSeen && Equal.equals(before.reply, reply)
    ? before
    : { mailId, messageId: MailMessageId.make(randomUUID()), lastSeen, reply };
}

export type MailSendResult =
  | { readonly state: "sent" }
  | { readonly state: "moved_on" }
  | { readonly state: "refused"; readonly why: Marked };

export async function sendMailReply(
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  reply: MailReply,
): Promise<MailSendResult> {
  const { environmentId } = ref;
  const message = messageToSend(ref, lastSeen, reply);
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.reply,
    { environmentId, input: { mails: [message], surface: MAIL_SURFACE } },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    unclear.delete(keyOf(ref));
    clearSentMailDraft(ref, mail, message.messageId);
    hold({ ...ref, messageId: message.messageId, reply }, result.value);
    return { state: "sent" };
  }
  if (isAtomCommandOutcomeUnknown(result)) {
    unclear.set(keyOf(ref), message);
    return {
      state: "refused",
      why: msg("Lost the connection while sending. Send again: it won't go twice."),
    };
  }
  unclear.delete(keyOf(ref));
  const error = squashAtomCommandFailure(result);
  return tagOf(error) === "MailMovedOnError"
    ? { state: "moved_on" }
    : { state: "refused", why: mailProblem(error) };
}

export async function finishMail(ref: MailRef, lastSeen: number): Promise<MailSendResult> {
  const { environmentId, mailId } = ref;
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.done,
    { environmentId, input: { mails: [{ mailId, lastSeen }], surface: MAIL_SURFACE } },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    hold({ ...ref, messageId: null, reply: null }, result.value);
    return { state: "sent" };
  }
  const error = squashAtomCommandFailure(result);
  return tagOf(error) === "MailMovedOnError"
    ? { state: "moved_on" }
    : { state: "refused", why: mailProblem(error) };
}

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

export function replyProblem(messages: MailMessages, reply: MailReply): Marked | null {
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
  return msg("This is too long for one message. Send it in two.");
}
