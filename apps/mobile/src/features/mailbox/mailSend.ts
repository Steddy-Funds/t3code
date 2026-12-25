import { errorI18nMessage, type Marked } from "@t3tools/client-runtime/errors";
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
import { msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { mailboxEnvironment } from "./mailboxState";
import { clearSentMailDraft, type MailRef, putBackUndoneMail } from "./mailDraft";
import { withMobileMarkedCopies } from "./mailMarkedCopies";

export const MAIL_SURFACE: MailSurface = "mobile";

export interface HeldMail extends MailRef {
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
  readonly undoUntil: number;
}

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

export const useNewestHeldMail = (): HeldMail | null =>
  useSyncExternalStore(
    subscribe(heldListeners),
    () => heldList.at(-1) ?? null,
    () => null,
  );

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useSyncExternalStore(
    subscribe(heldListeners),
    () => heldList,
    () => heldList,
  );
  return new Set(held.map(({ mailId }) => mailId));
};

function hold(mail: Omit<HeldMail, "undoUntil">, { now, undoUntil }: MailHeldResult) {
  const left = Date.parse(undoUntil) - Date.parse(now);
  if (left <= 0) return;
  const held = { ...mail, undoUntil: Date.now() + left };
  heldList = [...heldList, held];
  notify(heldListeners);
  setTimeout(() => letGo(held), left);
}

const letGo = (gone: Pick<HeldMail, "environmentId" | "mailId" | "messageId">) => {
  heldList = heldList.filter(
    (each) =>
      each.environmentId !== gone.environmentId ||
      each.mailId !== gone.mailId ||
      each.messageId !== gone.messageId,
  );
  notify(heldListeners);
};

export const useWasSentHere = (id: string | null): boolean =>
  useSyncExternalStore(
    subscribe(sentHereListeners),
    () => id !== null && sentHereIds.has(id),
    () => false,
  );

const sendsHere = (id: string) => {
  sentHereIds = new Set([...sentHereIds, id]);
  notify(sentHereListeners);
};

type OneMail = MailReplyInput["mails"][number];

const unclear = new Map<string, { readonly typed: MailReply; readonly message: OneMail }>();

const keyOf = ({ environmentId, mailId }: MailRef) => JSON.stringify([environmentId, mailId]);

export const useIsMailSending = (ref: MailRef): boolean => {
  const key = keyOf(ref);
  return useSyncExternalStore(
    subscribe(sendingListeners),
    () => sendingMailKeys.has(key),
    () => false,
  );
};

export type MailSendResult =
  | { readonly state: "sent" }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly newest: number }
  | { readonly state: "refused"; readonly why: Marked };

async function oneAtATime(
  ref: MailRef,
  send: () => Promise<MailSendResult>,
): Promise<MailSendResult> {
  const key = keyOf(ref);
  if (sendingMailKeys.has(key)) return { state: "sending" };
  sendingMailKeys = new Set([...sendingMailKeys, key]);
  notify(sendingListeners);
  try {
    return await send();
  } finally {
    sendingMailKeys = new Set([...sendingMailKeys].filter((each) => each !== key));
    notify(sendingListeners);
  }
}

function refusal(error: unknown): MailSendResult {
  return isMovedOn(error)
    ? { state: "moved_on", newest: error.newest }
    : { state: "refused", why: mailProblem(error) };
}

export const sendMailReply = (
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  typed: MailReply,
): Promise<MailSendResult> =>
  oneAtATime(ref, async () => {
    const { environmentId, mailId } = ref;
    const key = keyOf(ref);
    const before = unclear.get(key);
    const again =
      before !== undefined &&
      before.message.lastSeen === lastSeen &&
      Equal.equals(before.typed, typed);
    const message = again
      ? before.message
      : {
          mailId,
          messageId: MailMessageId.make(uuidv4()),
          lastSeen,
          reply: await withMobileMarkedCopies({
            environmentId,
            mailId,
            messages: mail.messages,
            reply: typed,
          }),
        };
    if (!again) {
      const problem = replyProblem(mail.messages, message.reply);
      if (problem !== null) return { state: "refused", why: problem };
    }
    sendsHere(message.messageId);
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.reply,
      { environmentId, input: { mails: [message], surface: MAIL_SURFACE } },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      unclear.delete(key);
      clearSentMailDraft(ref, mail, message.messageId);
      hold({ ...ref, messageId: message.messageId, reply: typed }, result.value);
      return { state: "sent" };
    }
    if (isAtomCommandOutcomeUnknown(result)) {
      unclear.set(key, { typed, message });
      return {
        state: "refused",
        why: msg("Lost the connection while sending. Send again: it won't go twice."),
      };
    }
    unclear.delete(key);
    return refusal(squashAtomCommandFailure(result));
  });

export const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
  oneAtATime(ref, async () => {
    const { environmentId, mailId } = ref;
    sendsHere(mailId);
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.done,
      { environmentId, input: { mails: [{ mailId, lastSeen }], surface: MAIL_SURFACE } },
      { reportFailure: false },
    );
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
  const names = reply.files.map(({ name }) => name);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice !== undefined) {
    return msg`Two files are called "${{ name: twice }}". Remove one of them.`;
  }
  return msg("This is too long for one message. Send it in two.");
}
