import type { Marked } from "@t3tools/client-runtime/errors";
import { errorI18nMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MailHeldResult,
  MailId,
  MailMessageId,
  MailReply,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { create } from "zustand";

import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxEnvironment } from "~/state/mailbox";

import { clearSentMailDraft, putBackUndoneMail } from "../mailDraft";
import { MAIL_SURFACE } from "../mailSend";
import { keptPerMail } from "../mailStorage";
import { withMarkedCopies } from "../markedMailCopies";
import type { BuiltBundleReplyEntry } from "./mailBundle.logic";

export interface HeldBundleItem {
  readonly mailId: MailId;
  readonly messageId: MailMessageId | null;
  readonly reply: MailReply | null;
}

export interface HeldMailBundle {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly bundleId: string;
  readonly title: string;
  readonly leadMailId: MailId;
  readonly items: ReadonlyArray<HeldBundleItem>;
  readonly label: string | null;
  readonly undoUntil: number;
}

const useHeldBundles = create<{ readonly held: ReadonlyArray<HeldMailBundle> }>(() => ({
  held: [],
}));

const useBundleUndoRevisions = create<{ readonly byKey: Readonly<Record<string, number>> }>(() => ({
  byKey: {},
}));

export const bundleKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify([environmentId, bundleId]);

export const useNewestHeldBundle = (): HeldMailBundle | null =>
  useHeldBundles(({ held }) => held.at(-1) ?? null);

export const useHeldBundleMailIds = (): ReadonlySet<string> => {
  const held = useHeldBundles((state) => state.held);
  return new Set(held.flatMap(({ items }) => items.map(({ mailId }) => mailId)));
};

export const useBundleUndoRevision = (environmentId: EnvironmentId, bundleId: string): number =>
  useBundleUndoRevisions(({ byKey }) => byKey[bundleKey(environmentId, bundleId)] ?? 0);

function letGoBundle(id: string) {
  useHeldBundles.setState(({ held }) => ({ held: held.filter((each) => each.id !== id) }));
}

function holdBundle(
  bundle: Omit<HeldMailBundle, "id" | "undoUntil">,
  { now, undoUntil }: MailHeldResult,
) {
  const left = Date.parse(undoUntil) - Date.parse(now);
  if (left <= 0) return;
  const held: HeldMailBundle = { ...bundle, id: randomUUID(), undoUntil: Date.now() + left };
  useHeldBundles.setState(({ held: before }) => ({ held: [...before, held] }));
  setTimeout(() => letGoBundle(held.id), left);
}

const OneBundleMail = Schema.Struct({
  mailId: MailId,
  messageId: MailMessageId,
  lastSeen: Schema.Number,
  reply: MailReply,
});
type OneBundleMail = typeof OneBundleMail.Type;

const unclearBundleSends = keptPerMail(
  "t3code:mail-bundle-unclear-sends:v1",
  Schema.Struct({
    typed: Schema.Array(Schema.Struct({ mailId: MailId, lastSeen: Schema.Number, reply: MailReply })),
    mails: Schema.Array(OneBundleMail),
  }),
);

const useSendingBundles = create<{ readonly keys: ReadonlySet<string> }>(() => ({
  keys: new Set(),
}));

export const useIsBundleSending = (environmentId: EnvironmentId, bundleId: string): boolean =>
  useSendingBundles(({ keys }) => keys.has(bundleKey(environmentId, bundleId)));

export const isBundleSending = (environmentId: EnvironmentId, bundleId: string): boolean =>
  useSendingBundles.getState().keys.has(bundleKey(environmentId, bundleId));

export type BundleSendResult =
  | { readonly state: "sent" }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly mailId: MailId; readonly newest: number }
  | { readonly state: "unclear"; readonly what: "reply" | "done" }
  | { readonly state: "refused"; readonly mailId: MailId | null; readonly why: Marked };

async function oneBundleAtATime(
  key: string,
  run: () => Promise<BundleSendResult>,
): Promise<BundleSendResult> {
  const { keys } = useSendingBundles.getState();
  if (keys.has(key)) return { state: "sending" };
  useSendingBundles.setState({ keys: new Set([...keys, key]) });
  try {
    return await run();
  } finally {
    useSendingBundles.setState((state) => ({
      keys: new Set([...state.keys].filter((each) => each !== key)),
    }));
  }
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

const isMovedOn = (error: unknown): error is { readonly mailId: MailId; readonly newest: number } =>
  tagOf(error) === "MailMovedOnError" &&
  mailIdOf(error) !== null &&
  typeof (error as { newest?: unknown }).newest === "number";

const DECISIONS: ReadonlySet<string | null> = new Set([
  "MailNotFoundError",
  "MailAlreadyClosedError",
  "MailMovedOnError",
  "MailNotYourTurnError",
  "MailReplyRefusedError",
  "MailMessageIdReusedError",
  "MailHasQuestionsError",
]);

const PROBLEMS: Readonly<Record<string, Marked>> = {
  MailNotFoundError: msg("This mail isn't in the mailbox any more."),
  MailAlreadyClosedError: msg("This mail is already closed."),
  MailNotYourTurnError: msg("This mail was already answered."),
  MailReplyRefusedError: msg("The mailbox didn't take this reply."),
  MailHasQuestionsError: msg("This mail has questions, so it closes with an answer."),
  MailUndoTooLateError: msg("It's too late to undo this."),
  MailUndoNotNewestError: msg("You wrote again after this. Undo the newer message first."),
  MailboxUnreachableError: msg("The mailbox machine can't be reached."),
};

function bundleProblem(error: unknown): Marked {
  const known = PROBLEMS[tagOf(error) ?? ""];
  return known ?? errorI18nMessage(error)?.[0] ?? msg("That didn't work. Try again.");
}

function bundleRefusal(
  error: unknown,
): Extract<BundleSendResult, { state: "moved_on" | "refused" }> {
  return isMovedOn(error)
    ? { state: "moved_on", mailId: error.mailId, newest: error.newest }
    : { state: "refused", mailId: mailIdOf(error), why: bundleProblem(error) };
}

type PostBundleResult =
  | Exclude<BundleSendResult, { state: "sent" | "sending" }>
  | { readonly state: "taken"; readonly held: MailHeldResult }
  | { readonly state: "undecided"; readonly mailId: MailId | null; readonly why: Marked };

async function postBundleReply(
  environmentId: EnvironmentId,
  mails: ReadonlyArray<OneBundleMail>,
): Promise<PostBundleResult> {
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
  return DECISIONS.has(tagOf(error))
    ? bundleRefusal(error)
    : { state: "undecided", mailId: mailIdOf(error), why: bundleProblem(error) };
}

async function anyUndoneSince(
  environmentId: EnvironmentId,
  mails: ReadonlyArray<OneBundleMail>,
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

export function sendMailBundleReply({
  environmentId,
  bundleId,
  title,
  entries,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly bundleId: string;
  readonly title: string;
  readonly entries: ReadonlyArray<BuiltBundleReplyEntry>;
  readonly label: string | null;
}): Promise<BundleSendResult> {
  const key = bundleKey(environmentId, bundleId);
  return oneBundleAtATime(key, async () => {
    const typed = entries.map(({ mail, lastSeen, reply }) => ({
      mailId: mail.id,
      lastSeen,
      reply,
    }));
    const settle = (
      mails: ReadonlyArray<OneBundleMail>,
      result: PostBundleResult,
    ): BundleSendResult => {
      if (result.state === "unclear") return result;
      if (result.state === "undecided") {
        return { state: "refused", mailId: result.mailId, why: result.why };
      }
      unclearBundleSends.write(key, null);
      if (result.state !== "taken") return result;
      for (const { mail } of entries) {
        clearSentMailDraft({ environmentId, mailId: mail.id }, mail);
      }
      const leadMailId = entries[0]?.mail.id;
      if (leadMailId !== undefined) {
        holdBundle(
          {
            environmentId,
            bundleId,
            title,
            leadMailId,
            label,
            items: mails.map((each, index) => ({
              mailId: each.mailId,
              messageId: each.messageId,
              reply: entries[index]?.reply ?? each.reply,
            })),
          },
          result.held,
        );
      }
      return { state: "sent" };
    };

    const before = unclearBundleSends.read()[key];
    const isSameAgain =
      before !== undefined &&
      before.mails.length === entries.length &&
      Equal.equals(before.typed, typed) &&
      entries.every(
        ({ mail }, index) =>
          !mail.messages.some(({ id }) => id === before.mails[index]?.messageId),
      );
    if (isSameAgain) {
      const result = await postBundleReply(environmentId, before.mails);
      const undone =
        result.state === "taken" ? await anyUndoneSince(environmentId, before.mails) : false;
      if (undone === null) return { state: "unclear", what: "reply" };
      if (!undone) return settle(before.mails, result);
    }

    const mails: Array<OneBundleMail> = [];
    for (const { mail, lastSeen, reply } of entries) {
      const withCopies = await withMarkedCopies({
        environmentId,
        mailId: mail.id,
        messages: mail.messages,
        reply,
      });
      mails.push({
        mailId: mail.id,
        messageId: MailMessageId.make(randomUUID()),
        lastSeen,
        reply: withCopies,
      });
    }

    unclearBundleSends.write(key, { typed, mails });
    const result = await postBundleReply(environmentId, mails);
    if (result.state === "undecided") unclearBundleSends.write(key, null);
    return settle(mails, result);
  });
}

export function finishMailBundle({
  environmentId,
  bundleId,
  title,
  mails,
}: {
  readonly environmentId: EnvironmentId;
  readonly bundleId: string;
  readonly title: string;
  readonly mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>;
}): Promise<BundleSendResult> {
  const key = bundleKey(environmentId, bundleId);
  return oneBundleAtATime(key, async () => {
    const [first, ...rest] = mails;
    if (first === undefined) {
      return { state: "refused", mailId: null, why: msg("There is nothing to close.") };
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.done,
      { environmentId, input: { mails: [first, ...rest], surface: MAIL_SURFACE } },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear", what: "done" };
    if (result._tag === "Failure") return bundleRefusal(squashAtomCommandFailure(result));
    holdBundle(
      {
        environmentId,
        bundleId,
        title,
        leadMailId: first.mailId,
        label: null,
        items: mails.map(({ mailId }) => ({ mailId, messageId: null, reply: null })),
      },
      result.value,
    );
    return { state: "sent" };
  });
}

export async function undoMailBundle(held: HeldMailBundle): Promise<Marked | null> {
  const [first, ...rest] = held.items.map(({ mailId, messageId }) => ({ mailId, messageId }));
  if (first === undefined) return null;
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.undo,
    { environmentId: held.environmentId, input: { mails: [first, ...rest] } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") return bundleProblem(squashAtomCommandFailure(result));
  letGoBundle(held.id);
  for (const { mailId, messageId, reply } of held.items) {
    if (messageId !== null && reply !== null) {
      putBackUndoneMail({ environmentId: held.environmentId, mailId }, { messageId, reply });
    }
  }
  const key = bundleKey(held.environmentId, held.bundleId);
  useBundleUndoRevisions.setState(({ byKey }) => ({
    byKey: { ...byKey, [key]: (byKey[key] ?? 0) + 1 },
  }));
  return null;
}
