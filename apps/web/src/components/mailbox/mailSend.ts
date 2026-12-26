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

export interface HeldMailItem {
  readonly mailId: MailId;
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
}

export interface HeldMail extends MailRef {
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
  readonly items?: ReadonlyArray<HeldMailItem>;
  readonly label?: string | null;
  readonly bundleId?: string;
  readonly undoUntil: number;
}

const bundleStorageKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify(["bundle", environmentId, bundleId]);

const heldItems = (
  held: Pick<HeldMail, "mailId" | "messageId" | "reply" | "items">,
): ReadonlyArray<HeldMailItem> =>
  held.items ?? [{ mailId: held.mailId, messageId: held.messageId, reply: held.reply }];

const heldSignature = (
  held: Pick<HeldMail, "environmentId" | "mailId" | "messageId" | "items">,
): string =>
  JSON.stringify([
    held.environmentId,
    (held.items ?? [{ mailId: held.mailId, messageId: held.messageId }]).map(
      ({ mailId, messageId }) => [mailId, messageId],
    ),
  ]);

const useHeldMails = create<{ readonly held: ReadonlyArray<HeldMail> }>(() => ({ held: [] }));

const useBundleUndoRevisions = create<{ readonly byKey: Readonly<Record<string, number>> }>(() => ({
  byKey: {},
}));

export const useNewestHeldMail = (): HeldMail | null =>
  useHeldMails(({ held }) => held.at(-1) ?? null);

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useHeldMails((state) => state.held);
  return new Set(held.flatMap((entry) => heldItems(entry).map(({ mailId }) => mailId)));
};

export const useBundleUndoRevision = (environmentId: EnvironmentId, bundleId: string): number =>
  useBundleUndoRevisions(({ byKey }) => byKey[bundleStorageKey(environmentId, bundleId)] ?? 0);

function hold(mail: Omit<HeldMail, "undoUntil">, { now, undoUntil }: MailHeldResult) {
  const left = Date.parse(undoUntil) - Date.parse(now);
  if (left <= 0) return;
  const held = { ...mail, undoUntil: Date.now() + left };
  useHeldMails.setState(({ held: before }) => ({ held: [...before, held] }));
  setTimeout(() => letGo(held), left);
}

const letGo = (gone: Pick<HeldMail, "environmentId" | "mailId" | "messageId" | "items">) => {
  const target = heldSignature(gone);
  useHeldMails.setState(({ held }) => ({
    held: held.filter((each) => heldSignature(each) !== target),
  }));
};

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

const TypedMail = Schema.Struct({
  mailId: MailId,
  lastSeen: Schema.Number,
  reply: MailReply,
});

const unclearSends = keptPerMail(
  "t3code:mail-unclear-sends:v1",
  Schema.Struct({
    typed: Schema.Array(TypedMail),
    mails: Schema.Array(OneMail),
  }),
);

const useSendingMails = create<{ readonly mails: ReadonlySet<string> }>(() => ({
  mails: new Set(),
}));

export const useIsMailSending = (ref: MailRef): boolean =>
  useSendingMails(({ mails }) => mails.has(mailKey(ref)));

export const isMailSending = (ref: MailRef): boolean =>
  useSendingMails.getState().mails.has(mailKey(ref));

export const useIsAnyMailSending = (
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): boolean =>
  useSendingMails(({ mails }) =>
    mailIds.some((mailId) => mails.has(mailKey({ environmentId, mailId }))),
  );

export const isAnyMailSending = (
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): boolean => {
  const { mails } = useSendingMails.getState();
  return mailIds.some((mailId) => mails.has(mailKey({ environmentId, mailId })));
};

export type MailSendResult =
  | { readonly state: "sent" }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly mailId: MailId | null; readonly newest: number }
  | { readonly state: "unclear"; readonly what: "reply" | "done" }
  | { readonly state: "refused"; readonly mailId: MailId | null; readonly why: Marked };

export interface MailBatchEntry {
  readonly mail: MailDetail;
  readonly lastSeen: number;
  readonly reply: MailReply;
}

async function oneAtATime(
  refs: ReadonlyArray<MailRef>,
  send: () => Promise<MailSendResult>,
): Promise<MailSendResult> {
  const keys = refs.map(mailKey);
  const { mails } = useSendingMails.getState();
  if (keys.some((key) => mails.has(key))) return { state: "sending" };
  useSendingMails.setState({ mails: new Set([...mails, ...keys]) });
  try {
    return await send();
  } finally {
    const remove = new Set(keys);
    useSendingMails.setState((state) => ({
      mails: new Set([...state.mails].filter((each) => !remove.has(each))),
    }));
  }
}

function refusal(error: unknown): Extract<MailSendResult, { state: "moved_on" | "refused" }> {
  return isMovedOn(error)
    ? { state: "moved_on", mailId: mailIdOf(error), newest: error.newest }
    : { state: "refused", mailId: mailIdOf(error), why: mailProblem(error) };
}

type PostResult =
  | Exclude<MailSendResult, { state: "sent" | "sending" }>
  | { readonly state: "taken"; readonly held: MailHeldResult }
  | { readonly state: "undecided"; readonly mailId: MailId | null; readonly why: Marked };

async function postBatch(
  environmentId: EnvironmentId,
  mails: ReadonlyArray<OneMail>,
): Promise<PostResult> {
  const [first, ...rest] = mails;
  if (first === undefined) {
    return { state: "refused", mailId: null, why: msg("There is nothing to send.") };
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.reply,
    { environmentId, input: { mails: [first, ...rest], surface: MAIL_SURFACE } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return { state: "taken", held: result.value };
  if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear", what: "reply" };
  const error = squashAtomCommandFailure(result);
  return decidesTheReply(error)
    ? refusal(error)
    : { state: "undecided", mailId: mailIdOf(error), why: mailProblem(error) };
}

async function anyUndoneSince(
  environmentId: EnvironmentId,
  mails: ReadonlyArray<OneMail>,
): Promise<boolean | null> {
  for (const { mailId, messageId } of mails) {
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.readMail,
      { environmentId, input: { mailId } },
      { reportFailure: false },
    );
    if (result._tag !== "Success") return null;
    if (!result.value.messages.some(({ id }) => id === messageId)) return true;
  }
  return false;
}

export function sendMailBatch({
  environmentId,
  entries,
  bundleId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<MailBatchEntry>;
  readonly bundleId?: string;
  readonly label?: string | null;
}): Promise<MailSendResult> {
  const refs = entries.map(({ mail }) => ({ environmentId, mailId: mail.id }));
  const firstRef = refs[0];
  if (firstRef === undefined) {
    return Promise.resolve({
      state: "refused",
      mailId: null,
      why: msg("There is nothing to send."),
    });
  }
  const key =
    bundleId === undefined ? mailKey(firstRef) : bundleStorageKey(environmentId, bundleId);
  return oneAtATime(refs, async () => {
    const typed = entries.map(({ mail, lastSeen, reply }) => ({
      mailId: mail.id,
      lastSeen,
      reply,
    }));
    const settle = (mails: ReadonlyArray<OneMail>, result: PostResult): MailSendResult => {
      if (result.state === "unclear") return result;
      if (result.state === "undecided") {
        return { state: "refused", mailId: result.mailId, why: result.why };
      }
      unclearSends.write(key, null);
      if (result.state !== "taken") return result;
      for (const { mail } of entries) {
        clearSentMailDraft({ environmentId, mailId: mail.id }, mail);
      }
      const first = mails[0]!;
      const firstReply = entries[0]?.reply ?? first.reply;
      hold(
        {
          environmentId,
          mailId: first.mailId,
          messageId: first.messageId,
          reply: firstReply,
          ...(mails.length > 1
            ? {
                items: mails.map((each, index) => ({
                  mailId: each.mailId,
                  messageId: each.messageId,
                  reply: entries[index]?.reply ?? each.reply,
                })),
                ...(label === undefined ? {} : { label }),
                ...(bundleId === undefined ? {} : { bundleId }),
              }
            : {}),
        },
        result.held,
      );
      return { state: "sent" };
    };

    const before = unclearSends.read()[key];
    const isSameAgain =
      before !== undefined &&
      before.mails.length === entries.length &&
      Equal.equals(before.typed, typed) &&
      entries.every(
        ({ mail }, index) => !mail.messages.some(({ id }) => id === before.mails[index]?.messageId),
      );
    if (isSameAgain) {
      for (const { messageId } of before.mails) sendsHere(messageId);
      const result = await postBatch(environmentId, before.mails);
      const undone =
        result.state === "taken" ? await anyUndoneSince(environmentId, before.mails) : false;
      if (undone === null) return { state: "unclear", what: "reply" };
      if (!undone) return settle(before.mails, result);
    }

    for (const { mail, reply } of entries) {
      const typedProblem = replyProblem(mail.messages, reply);
      if (typedProblem !== null) {
        return { state: "refused", mailId: mail.id, why: typedProblem };
      }
    }

    const mails: Array<OneMail> = [];
    for (const { mail, lastSeen, reply } of entries) {
      const withCopies = await withMarkedCopies({
        environmentId,
        mailId: mail.id,
        messages: mail.messages,
        reply,
      });
      const problem = replyProblem(mail.messages, withCopies);
      if (problem !== null) {
        return { state: "refused", mailId: mail.id, why: problem };
      }
      mails.push({
        mailId: mail.id,
        messageId: MailMessageId.make(randomUUID()),
        lastSeen,
        reply: withCopies,
      });
    }

    for (const { messageId } of mails) sendsHere(messageId);
    unclearSends.write(key, { typed, mails });
    const result = await postBatch(environmentId, mails);
    if (result.state === "undecided") unclearSends.write(key, null);
    return settle(mails, result);
  });
}

export const sendMailReply = (
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  typed: MailReply,
): Promise<MailSendResult> =>
  sendMailBatch({
    environmentId: ref.environmentId,
    entries: [{ mail, lastSeen, reply: typed }],
  });

export const doneId = (mailId: MailId, lastSeen: number): string => `${mailId}@${lastSeen}`;

export function finishMailBatch({
  environmentId,
  mails,
  bundleId,
}: {
  readonly environmentId: EnvironmentId;
  readonly mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>;
  readonly bundleId?: string;
}): Promise<MailSendResult> {
  const [first, ...rest] = mails;
  if (first === undefined) {
    return Promise.resolve({
      state: "refused",
      mailId: null,
      why: msg("There is nothing to close."),
    });
  }
  const refs = mails.map(({ mailId }) => ({ environmentId, mailId }));
  return oneAtATime(refs, async () => {
    for (const { mailId, lastSeen } of mails) sendsHere(doneId(mailId, lastSeen));
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.done,
      { environmentId, input: { mails: [first, ...rest], surface: MAIL_SURFACE } },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear", what: "done" };
    if (result._tag === "Failure") return refusal(squashAtomCommandFailure(result));
    hold(
      {
        environmentId,
        mailId: first.mailId,
        messageId: null,
        reply: null,
        ...(mails.length > 1
          ? {
              items: mails.map(({ mailId }) => ({ mailId, messageId: null, reply: null })),
              ...(bundleId === undefined ? {} : { bundleId }),
            }
          : {}),
      },
      result.value,
    );
    return { state: "sent" };
  });
}

export const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
  finishMailBatch({
    environmentId: ref.environmentId,
    mails: [{ mailId: ref.mailId, lastSeen }],
  });

export async function undoMail(held: Omit<HeldMail, "undoUntil">): Promise<Marked | null> {
  const items = heldItems(held);
  const [first, ...rest] = items.map(({ mailId, messageId }) => ({ mailId, messageId }));
  if (first === undefined) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.undo,
    { environmentId: held.environmentId, input: { mails: [first, ...rest] } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") return mailProblem(squashAtomCommandFailure(result));
  letGo(held);
  for (const { mailId, messageId, reply } of items) {
    if (messageId !== null && reply !== null) {
      putBackUndoneMail({ environmentId: held.environmentId, mailId }, { messageId, reply });
    }
  }
  if (held.bundleId !== undefined) {
    const key = bundleStorageKey(held.environmentId, held.bundleId);
    useBundleUndoRevisions.setState(({ byKey }) => ({
      byKey: { ...byKey, [key]: (byKey[key] ?? 0) + 1 },
    }));
  }
  return null;
}

const tagOf = (error: unknown): string | null =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : null;

const mailIdOf = (error: unknown): MailId | null =>
  typeof error === "object" &&
  error !== null &&
  "mailId" in error &&
  typeof error.mailId === "string"
    ? (error.mailId as MailId)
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
  tagOf(error) === "MailMovedOnError" &&
  typeof (error as { newest?: unknown }).newest === "number";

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
