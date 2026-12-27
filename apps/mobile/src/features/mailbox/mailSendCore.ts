import { errorI18nMessage, type Marked } from "@t3tools/client-runtime/errors";
import type { MailReplyToSign } from "@t3tools/client-runtime/operations";
import { isPolicyOnlyReply } from "@t3tools/client-runtime/state/mailQuestions";
import {
  type EnvironmentId,
  type MailDetail,
  type MailHeldResult,
  MailId,
  MailMessageId,
  MailReply,
  MailReplyInput,
} from "@t3tools/contracts";
import { replyForPolicyAgent, replyForSender } from "@t3tools/shared/mailReplySignedText";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import type { MailDraftSaveOutcome } from "./mailDraftCore";
import { replyProblem } from "./mailReplyProblem";
import { isSelectedMailKey } from "./mailRouteParams";
import { type KeptPerMail, mailKey, type MailRef } from "./mailStorage";

export const OneMailSchema = MailReplyInput.fields.mails.value;
export type OneMail = typeof OneMailSchema.Type;

export const UnclearSendSchema = Schema.Struct({
  typed: MailReply,
  message: OneMailSchema,
});
export type UnclearSend = typeof UnclearSendSchema.Type;

export const TypedMailSchema = Schema.Struct({
  mailId: MailId,
  lastSeen: Schema.Number,
  reply: MailReply,
});
export type TypedMail = typeof TypedMailSchema.Type;

export const UnclearBatchSendSchema = Schema.Struct({
  typed: Schema.Array(TypedMailSchema),
  mails: Schema.Array(OneMailSchema),
});
export type UnclearBatchSend = typeof UnclearBatchSendSchema.Type;

const DELAY_UNDO_MS = 10_000;

export const bundleStorageKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify([environmentId, "bundle", bundleId]);

export interface HeldMailItem {
  readonly mailId: MailId;
  readonly messageId: MailMessageId | null;
  readonly lastSeen?: number;
  readonly reply: MailReply | null;
  readonly staysOpen?: boolean;
}

export type UndoableMail = MailRef &
  (
    | {
        readonly kind: "reply";
        readonly messageId: MailMessageId;
        readonly reply: MailReply;
        readonly staysOpen?: boolean;
        readonly items?: ReadonlyArray<HeldMailItem>;
        readonly label?: string | null;
        readonly bundleId?: string;
      }
    | {
        readonly kind: "done";
        readonly items?: ReadonlyArray<HeldMailItem>;
        readonly bundleId?: string;
      }
    | {
        readonly kind: "delay";
        readonly until: string;
        readonly previousUntil?: string | null;
        readonly mailIds?: ReadonlyArray<MailId>;
        readonly bundleId?: string;
      }
  );

export type HeldMail = UndoableMail & { readonly undoUntil: number };

export interface HeldMailRecord {
  readonly entry: HeldMail;
  readonly notice: boolean;
}

export interface MailBatchEntry {
  readonly mail: MailDetail;
  readonly lastSeen: number;
  readonly reply: MailReply;
  readonly basedOn?: string | null | undefined;
}

export function heldItemsOf(held: UndoableMail): ReadonlyArray<HeldMailItem> {
  if (held.kind === "delay") return [];
  if (held.items !== undefined) return held.items;
  return held.kind === "reply"
    ? [
        {
          mailId: held.mailId,
          messageId: held.messageId,
          reply: held.reply,
          ...(held.staysOpen !== undefined ? { staysOpen: held.staysOpen } : {}),
        },
      ]
    : [{ mailId: held.mailId, messageId: null, reply: null }];
}

export function heldMailIdsOf(held: UndoableMail): ReadonlyArray<MailId> {
  if (held.kind === "delay") return held.mailIds ?? [held.mailId];
  return heldItemsOf(held).map(({ mailId }) => mailId);
}

export const isHeldHiddenOnOpenMail = (entry: HeldMail, openMailKey: string | null): boolean => {
  if (entry.kind === "delay") {
    return (
      (entry.previousUntil ?? null) === null &&
      heldMailIdsOf(entry).some((mailId) =>
        isSelectedMailKey(openMailKey, String(entry.environmentId), mailId),
      )
    );
  }
  if (entry.kind === "reply") {
    const items = heldItemsOf(entry);
    if (items.length === 1 && items[0]?.staysOpen === true) {
      return isSelectedMailKey(openMailKey, String(entry.environmentId), items[0].mailId);
    }
  }
  return false;
};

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
  | { readonly state: "signing_failed"; readonly message: Marked }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly newest: number; readonly mailId?: MailId | null }
  | { readonly state: "unclear"; readonly what: "reply" | "done" }
  | { readonly state: "refused"; readonly why: Marked; readonly mailId?: MailId | null };

export type MailSignOutcome =
  | { readonly _tag: "Success"; readonly value: ReadonlyArray<OneMail> }
  | { readonly _tag: "SigningFailed"; readonly message: string }
  | { readonly _tag: "Failure"; readonly error: unknown };

export type MailCommandOutcome<Value> =
  | { readonly _tag: "Success"; readonly value: Value }
  | { readonly _tag: "Unknown" }
  | { readonly _tag: "Failure"; readonly error: unknown };

export interface MailSenderDeps {
  readonly unclearSends: KeptPerMail<UnclearSend>;
  readonly unclearBatchSends?: KeptPerMail<UnclearBatchSend>;
  readonly newId: () => string;
  readonly withMarkedCopies: (input: {
    readonly environmentId: MailRef["environmentId"];
    readonly mailId: MailId;
    readonly messages: MailDetail["messages"];
    readonly reply: MailReply;
  }) => Promise<MailReply>;
  readonly signReplies?: (
    environmentId: EnvironmentId,
    entries: ReadonlyArray<MailReplyToSign>,
  ) => Promise<MailSignOutcome>;
  readonly postReply: (
    ref: MailRef,
    message: OneMail,
  ) => Promise<MailCommandOutcome<MailHeldResult>>;
  readonly postReplyBatch?: (
    environmentId: EnvironmentId,
    mails: ReadonlyArray<OneMail>,
  ) => Promise<MailCommandOutcome<MailHeldResult>>;
  readonly readMail: (ref: MailRef) => Promise<MailDetail | null>;
  readonly postDone: (
    ref: MailRef,
    lastSeen: number,
  ) => Promise<MailCommandOutcome<MailHeldResult>>;
  readonly postDoneBatch?: (
    environmentId: EnvironmentId,
    mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>,
  ) => Promise<MailCommandOutcome<MailHeldResult>>;
  readonly postDelay: (
    ref: MailRef,
    until: string | null,
    waitingReplyId?: MailMessageId,
  ) => Promise<MailCommandOutcome<unknown>>;
  readonly postDelayBatch?: (
    environmentId: EnvironmentId,
    mailIds: ReadonlyArray<MailId>,
    until: string | null,
    waitingReplyId?: MailMessageId,
  ) => Promise<MailCommandOutcome<unknown>>;
  readonly postUndo: (
    ref: MailRef,
    messageId: MailMessageId | null,
  ) => Promise<MailCommandOutcome<unknown>>;
  readonly postUndoBatch?: (
    environmentId: EnvironmentId,
    mails: ReadonlyArray<{ readonly mailId: MailId; readonly messageId: MailMessageId | null }>,
  ) => Promise<MailCommandOutcome<unknown>>;
  readonly clearSentDraft: (
    ref: MailRef,
    mail: MailDetail,
    sentReply: MailReply,
    basedOn?: string | null,
  ) => void;
  readonly draftBasedOn?: (ref: MailRef, mail: MailDetail) => string | null;
  readonly awaitInFlightDraftSave?: (ref: MailRef) => Promise<MailDraftSaveOutcome | null>;
  readonly putBackUndone: (
    ref: MailRef,
    undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
  ) => void;
  readonly onClearBundleRowActions?: (
    environmentId: EnvironmentId,
    mailIds: ReadonlyArray<MailId>,
  ) => void;
  readonly onRestoreBundleRowActions?: (
    environmentId: EnvironmentId,
    bundleId: string,
    items: ReadonlyArray<HeldMailItem>,
  ) => void;
  readonly onSendStateChange?: (
    ref: MailRef,
    state: { readonly sending: boolean; readonly deferDiskLoad: boolean },
  ) => void;
  readonly onWithdrawPendingSend?: (
    environmentId: EnvironmentId,
    mailIds: ReadonlyArray<MailId>,
    bundleId?: string,
  ) => void;
  readonly now?: () => number;
  readonly schedule?: (fn: () => void, ms: number) => void;
}

export const doneId = (mailId: MailId, lastSeen: number): string => `${mailId}@${lastSeen}`;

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

const TERMINAL_UNDO_ERRORS: ReadonlySet<string | null> = new Set([
  "MailUndoTooLateError",
  "MailUndoNotNewestError",
  "MailNotFoundError",
]);

export const decidesTheReply = (error: unknown): boolean => DECISIONS.has(tagOf(error));

const isMovedOn = (error: unknown): error is { readonly newest: number } =>
  tagOf(error) === "MailMovedOnError" && typeof (error as { newest?: unknown }).newest === "number";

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

const REFUSED_PROBLEMS: Readonly<Record<string, Marked>> = {
  "one reply goes to several mails only when they are in one bundle": msg(
    "These mails are no longer in the same bundle.",
  ),
  "a money mail, or one of T3's own, is answered alone": msg(
    "This mail can only be answered on its own.",
  ),
  "one reply goes to several mails only while each of them is open": msg(
    "One of these mails is no longer open.",
  ),
};

export function mailProblem(error: unknown): Marked {
  const tag = tagOf(error);
  if (
    tag === "MailReplyRefusedError" &&
    typeof error === "object" &&
    error !== null &&
    "problem" in error &&
    typeof error.problem === "string"
  ) {
    const specific = REFUSED_PROBLEMS[error.problem];
    if (specific !== undefined) return specific;
  }
  const known = PROBLEMS[tag ?? ""];
  return known ?? errorI18nMessage(error)?.[0] ?? msg("That didn't work. Try again.");
}

function refusal(error: unknown): Extract<MailSendResult, { state: "moved_on" | "refused" }> {
  const mailId = mailIdOf(error);
  return isMovedOn(error)
    ? mailId === null
      ? { state: "moved_on", newest: error.newest }
      : { state: "moved_on", mailId, newest: error.newest }
    : mailId === null
      ? { state: "refused", why: mailProblem(error) }
      : { state: "refused", mailId, why: mailProblem(error) };
}

type PostResult =
  | Exclude<MailSendResult, { state: "sent" | "sending" | "signing_failed" }>
  | { readonly state: "taken"; readonly held: MailHeldResult }
  | { readonly state: "undecided"; readonly mailId: MailId | null; readonly why: Marked };

function parseStorageEnv(key: string): EnvironmentId | null {
  try {
    const parsed = JSON.parse(key) as unknown;
    return Array.isArray(parsed) && typeof parsed[0] === "string"
      ? (parsed[0] as EnvironmentId)
      : null;
  } catch {
    return null;
  }
}

export function createMailSender(deps: MailSenderDeps) {
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? setTimeout;

  let heldRecords: ReadonlyArray<HeldMailRecord> = [];
  let heldList: ReadonlyArray<HeldMail> = [];
  let sentHereIds: ReadonlySet<string> = new Set();
  let sendingMails: ReadonlyMap<string, "answer" | "delay"> = new Map();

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

  const clearDelays = (environmentId: EnvironmentId, mailIds: ReadonlyArray<MailId>) => {
    const targets = new Set<MailId>(mailIds);
    release(
      (held) =>
        held.kind === "delay" &&
        held.environmentId === environmentId &&
        heldMailIdsOf(held).some((id) => targets.has(id)),
    );
  };

  const hold = (mail: UndoableMail, result: MailHeldResult | number) => {
    const targets = new Set<MailId>(heldMailIdsOf(mail));
    const left =
      typeof result === "number" ? result : Date.parse(result.undoUntil) - Date.parse(result.now);
    const dismissed = heldRecords
      .filter(
        ({ entry }) =>
          !(
            entry.kind === "delay" &&
            entry.environmentId === mail.environmentId &&
            heldMailIdsOf(entry).some((id) => targets.has(id))
          ),
      )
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

  const sendsHere = (ids: ReadonlyArray<string>) => {
    sentHereIds = new Set([...sentHereIds, ...ids]);
    notify(sentHereListeners);
  };

  const allAtATime = async <T extends MailSendResult | MailDelayResult>(
    refs: ReadonlyArray<MailRef>,
    kind: "answer" | "delay",
    send: () => Promise<T>,
  ): Promise<T | { readonly state: "sending" }> => {
    const keys = [...new Set(refs.map(mailKey))];
    if (keys.some((key) => sendingMails.has(key))) return { state: "sending" };
    const next = new Map(sendingMails);
    for (const key of keys) next.set(key, kind);
    sendingMails = next;
    notify(sendingListeners);
    try {
      return await send();
    } finally {
      const remaining = new Map(sendingMails);
      for (const key of keys) remaining.delete(key);
      sendingMails = remaining;
      notify(sendingListeners);
    }
  };

  const postBatch = async (
    environmentId: EnvironmentId,
    mails: ReadonlyArray<OneMail>,
  ): Promise<PostResult> => {
    const result =
      deps.postReplyBatch !== undefined
        ? await deps.postReplyBatch(environmentId, mails)
        : mails.length === 1
          ? await deps.postReply({ environmentId, mailId: mails[0]!.mailId }, mails[0]!)
          : ({
              _tag: "Failure",
              error: { _tag: "MailboxNotAvailableError" },
            } satisfies MailCommandOutcome<MailHeldResult>);
    if (result._tag === "Success") return { state: "taken", held: result.value };
    if (result._tag === "Unknown") return { state: "unclear", what: "reply" };
    return decidesTheReply(result.error)
      ? refusal(result.error)
      : { state: "undecided", mailId: mailIdOf(result.error), why: mailProblem(result.error) };
  };

  const wasUndoneSince = async (ref: MailRef, { messageId }: OneMail): Promise<boolean | null> => {
    const mail = await deps.readMail(ref);
    return mail === null ? null : !mail.messages.some(({ id }) => id === messageId);
  };

  const anyUndoneSince = async (
    environmentId: EnvironmentId,
    mails: ReadonlyArray<OneMail>,
  ): Promise<boolean | null> => {
    const checks = await Promise.all(
      mails.map((mail) => wasUndoneSince({ environmentId, mailId: mail.mailId }, mail)),
    );
    if (checks.some((value) => value === null)) return null;
    return checks.some((value) => value === true);
  };

  const hasUnclearForMail = (ref: MailRef): boolean => {
    if (deps.unclearSends.read()[mailKey(ref)] !== undefined) return true;
    if (deps.unclearBatchSends === undefined) return false;
    for (const [key, record] of Object.entries(deps.unclearBatchSends.read())) {
      if (
        parseStorageEnv(key) === ref.environmentId &&
        record.mails.some((entry) => entry.mailId === ref.mailId)
      ) {
        return true;
      }
    }
    return false;
  };

  const hasExpectedSignatures = (
    prepared: ReadonlyArray<MailReplyToSign>,
    mails: ReadonlyArray<OneMail>,
  ): boolean => {
    if (mails.length !== prepared.length) return false;
    return prepared.every((entry, index) => {
      const signed = mails[index];
      if (signed === undefined) return false;
      const { claimed } = entry.mail.origin;
      const policy = entry.mail.policyTarget;
      const expectsSender =
        claimed.origin !== "external" &&
        claimed.thread !== undefined &&
        replyForSender(entry.reply, policy?.questionId ?? null) !== null;
      const expectsPolicy =
        policy !== undefined && replyForPolicyAgent(entry.reply, policy.questionId) !== null;
      return (
        (!expectsSender || signed.signature !== undefined) &&
        (!expectsPolicy || signed.policySignature !== undefined)
      );
    });
  };

  const signPrepared = async (
    environmentId: EnvironmentId,
    prepared: ReadonlyArray<MailReplyToSign>,
    options: { readonly sendUnsigned: boolean; readonly requireSigned: boolean },
  ): Promise<
    | { readonly ok: true; readonly mails: ReadonlyArray<OneMail> }
    | { readonly ok: false; readonly result: MailSendResult }
  > => {
    if (options.sendUnsigned) {
      return {
        ok: true,
        mails: prepared.map(({ mail, ...entry }) => ({ ...entry, mailId: mail.id })),
      };
    }
    if (deps.signReplies === undefined) {
      if (options.requireSigned) {
        return {
          ok: false,
          result: {
            state: "signing_failed",
            message: msg("Could not sign this message."),
          },
        };
      }
      return {
        ok: true,
        mails: prepared.map(({ mail, ...entry }) => ({ ...entry, mailId: mail.id })),
      };
    }
    const signed = await deps.signReplies(environmentId, prepared);
    if (signed._tag === "Success") {
      if (options.requireSigned && !hasExpectedSignatures(prepared, signed.value)) {
        return {
          ok: false,
          result: {
            state: "signing_failed",
            message: msg("Could not sign this message."),
          },
        };
      }
      return { ok: true, mails: signed.value };
    }
    if (signed._tag === "SigningFailed") {
      return { ok: false, result: { state: "signing_failed", message: signed.message } };
    }
    return { ok: false, result: refusal(signed.error) };
  };

  const sendMailReply = (
    ref: MailRef,
    mail: MailDetail,
    lastSeen: number,
    typed: MailReply,
    sendUnsigned = false,
    requireSigned = false,
    basedOn?: string | null,
  ): Promise<MailSendResult> => {
    if (deps.unclearBatchSends !== undefined) {
      return sendMailBatch({
        environmentId: ref.environmentId,
        entries: [{ mail, lastSeen, reply: typed, ...(basedOn === undefined ? {} : { basedOn }) }],
        sendUnsigned,
        requireSigned,
      });
    }
    return allAtATime<MailSendResult>([ref], "answer", async () => {
      const key = mailKey(ref);
      deps.onSendStateChange?.(ref, { sending: true, deferDiskLoad: true });
      try {
        await deps.unclearSends.ready();
        const settle = (message: OneMail, result: PostResult): MailSendResult => {
          if (result.state === "unclear") return result;
          if (result.state === "undecided") {
            return result.mailId === null
              ? { state: "refused", why: result.why }
              : { state: "refused", mailId: result.mailId, why: result.why };
          }
          deps.unclearSends.write(key, null);
          if (result.state !== "taken") return result;
          deps.clearSentDraft(ref, mail, typed, message.basedOn);
          deps.onClearBundleRowActions?.(ref.environmentId, [ref.mailId]);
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
          sendsHere([message.messageId]);
          const result = await postBatch(ref.environmentId, [message]);
          if (result.state === "undecided") return { state: "unclear", what: "reply" };
          const undone = result.state === "taken" ? await wasUndoneSince(ref, message) : false;
          if (undone === null) return { state: "unclear", what: "reply" };
          if (!undone) return settle(message, result);
          deps.unclearSends.write(key, null);
        }

        const typedProblem = replyProblem(mail.messages, typed);
        if (typedProblem !== null) return { state: "refused", why: typedProblem };
        const initialBasedOn =
          basedOn !== undefined
            ? basedOn
            : deps.draftBasedOn !== undefined
              ? deps.draftBasedOn(ref, mail)
              : (mail.draft?.savedAt ?? null);
        const settledSave =
          deps.awaitInFlightDraftSave !== undefined ? await deps.awaitInFlightDraftSave(ref) : null;
        const resolvedBasedOn =
          settledSave?.outcome === "saved" && settledSave.basedOn === initialBasedOn
            ? settledSave.savedAt
            : initialBasedOn;
        let withCopies: MailReply;
        try {
          withCopies = await deps.withMarkedCopies({
            environmentId: ref.environmentId,
            mailId: ref.mailId,
            messages: mail.messages,
            reply: typed,
          });
        } catch (error) {
          return { state: "refused", mailId: ref.mailId, why: mailProblem(error) };
        }
        const problem = replyProblem(mail.messages, withCopies);
        if (problem !== null) return { state: "refused", why: problem };
        const signed = await signPrepared(
          ref.environmentId,
          [
            {
              mail,
              messageId: MailMessageId.make(deps.newId()),
              lastSeen,
              reply: withCopies,
              basedOn: resolvedBasedOn,
            },
          ],
          { sendUnsigned, requireSigned },
        );
        if (!signed.ok) return signed.result;
        const [message] = signed.mails;
        if (message === undefined) return { state: "refused", why: mailProblem(null) };
        sendsHere([message.messageId]);
        deps.unclearSends.write(key, { typed, message });
        await deps.unclearSends.flush();
        const result = await postBatch(ref.environmentId, [message]);
        if (result.state === "undecided") deps.unclearSends.write(key, null);
        return settle(message, result);
      } finally {
        deps.onSendStateChange?.(ref, {
          sending: false,
          deferDiskLoad: hasUnclearForMail(ref),
        });
      }
    });
  };

  const sendMailBatch = ({
    environmentId,
    bundleId,
    entries,
    label = null,
    sendUnsigned = false,
    requireSigned = false,
  }: {
    readonly environmentId: EnvironmentId;
    readonly bundleId?: string;
    readonly entries: ReadonlyArray<MailBatchEntry>;
    readonly label?: string | null;
    readonly sendUnsigned?: boolean;
    readonly requireSigned?: boolean;
  }): Promise<MailSendResult> => {
    const first = entries[0];
    if (first === undefined) return Promise.resolve({ state: "sent" });
    const refs = entries.map(({ mail }) => ({ environmentId, mailId: mail.id }));
    const storageKey =
      bundleId !== undefined
        ? bundleStorageKey(environmentId, bundleId)
        : mailKey({ environmentId, mailId: first.mail.id });
    const batchStore = deps.unclearBatchSends;

    return allAtATime<MailSendResult>(refs, "answer", async () => {
      for (const ref of refs) deps.onSendStateChange?.(ref, { sending: true, deferDiskLoad: true });
      try {
        await Promise.all([deps.unclearSends.ready(), batchStore?.ready()]);
        const readUnclear = (): UnclearBatchSend | undefined => {
          const fromV2 = batchStore?.read()[storageKey];
          if (fromV2 !== undefined) return fromV2;
          if (entries.length === 1 && bundleId === undefined) {
            const legacy = deps.unclearSends.read()[storageKey];
            if (legacy !== undefined) {
              return {
                typed: [
                  {
                    mailId: legacy.message.mailId,
                    lastSeen: legacy.message.lastSeen,
                    reply: legacy.typed,
                  },
                ],
                mails: [legacy.message],
              };
            }
          }
          return undefined;
        };
        const writeUnclear = (value: UnclearBatchSend | null) => {
          batchStore?.write(storageKey, value);
          if (value === null && entries.length === 1 && bundleId === undefined) {
            deps.unclearSends.write(storageKey, null);
          }
        };

        const settle = (mails: ReadonlyArray<OneMail>, result: PostResult): MailSendResult => {
          if (result.state === "unclear") return result;
          if (result.state === "undecided") {
            return { state: "refused", mailId: result.mailId, why: result.why };
          }
          writeUnclear(null);
          if (result.state !== "taken") return result;
          for (let index = 0; index < entries.length; index += 1) {
            const entry = entries[index]!;
            deps.clearSentDraft(
              { environmentId, mailId: entry.mail.id },
              entry.mail,
              entry.reply,
              mails[index]?.basedOn,
            );
          }
          deps.onClearBundleRowActions?.(
            environmentId,
            entries.map(({ mail }) => mail.id),
          );
          const items: ReadonlyArray<HeldMailItem> = mails.map((message, index) => {
            const entry = entries[index]!;
            return {
              mailId: message.mailId,
              messageId: message.messageId,
              lastSeen: entry.lastSeen,
              reply: entry.reply,
              staysOpen: isPolicyOnlyReply(entry.mail.messages, entry.reply),
            };
          });
          const primary = mails[0]!;
          const singleStayOpen = items.length === 1 ? items[0]?.staysOpen : undefined;
          hold(
            {
              environmentId,
              mailId: primary.mailId,
              kind: "reply",
              messageId: primary.messageId,
              reply: first.reply,
              ...(singleStayOpen !== undefined ? { staysOpen: singleStayOpen } : {}),
              ...(items.length > 1 || bundleId !== undefined ? { items } : {}),
              ...(label !== null ? { label } : {}),
              ...(bundleId !== undefined ? { bundleId } : {}),
            },
            result.held,
          );
          return { state: "sent" };
        };

        const typedBatch: ReadonlyArray<TypedMail> = entries.map(({ mail, lastSeen, reply }) => ({
          mailId: mail.id,
          lastSeen,
          reply,
        }));
        const before = readUnclear();
        const isSameAgain =
          before !== undefined &&
          before.mails.length === entries.length &&
          Equal.equals(before.typed, typedBatch) &&
          before.mails.every(
            (message, index) =>
              message.mailId === entries[index]!.mail.id &&
              !entries[index]!.mail.messages.some(({ id }) => id === message.messageId),
          );
        if (isSameAgain) {
          sendsHere(before.mails.map(({ messageId }) => messageId));
          const result = await postBatch(environmentId, before.mails);
          if (result.state === "undecided") return { state: "unclear", what: "reply" };
          const undone =
            result.state === "taken" ? await anyUndoneSince(environmentId, before.mails) : false;
          if (undone === null) return { state: "unclear", what: "reply" };
          if (!undone) return settle(before.mails, result);
          writeUnclear(null);
        }

        for (const entry of entries) {
          const problem = replyProblem(entry.mail.messages, entry.reply);
          if (problem !== null) {
            return { state: "refused", mailId: entry.mail.id, why: problem };
          }
        }
        const initialBasedOns = entries.map((entry) =>
          entry.basedOn !== undefined
            ? entry.basedOn
            : deps.draftBasedOn !== undefined
              ? deps.draftBasedOn({ environmentId, mailId: entry.mail.id }, entry.mail)
              : (entry.mail.draft?.savedAt ?? null),
        );
        const settledSaves =
          deps.awaitInFlightDraftSave !== undefined
            ? await Promise.all(refs.map((ref) => deps.awaitInFlightDraftSave!(ref)))
            : [];
        const prepared: Array<MailReplyToSign> = [];
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]!;
          const initialBasedOn = initialBasedOns[index] ?? null;
          const settledSave = settledSaves[index];
          const resolvedBasedOn =
            settledSave?.outcome === "saved" && settledSave.basedOn === initialBasedOn
              ? settledSave.savedAt
              : initialBasedOn;
          let withCopies: MailReply;
          try {
            withCopies = await deps.withMarkedCopies({
              environmentId,
              mailId: entry.mail.id,
              messages: entry.mail.messages,
              reply: entry.reply,
            });
          } catch (error) {
            return { state: "refused", mailId: entry.mail.id, why: mailProblem(error) };
          }
          const problem = replyProblem(entry.mail.messages, withCopies);
          if (problem !== null) {
            return { state: "refused", mailId: entry.mail.id, why: problem };
          }
          prepared.push({
            mail: entry.mail,
            messageId: MailMessageId.make(deps.newId()),
            lastSeen: entry.lastSeen,
            reply: withCopies,
            basedOn: resolvedBasedOn,
          });
        }
        const signed = await signPrepared(environmentId, prepared, {
          sendUnsigned,
          requireSigned,
        });
        if (!signed.ok) return signed.result;
        const { mails } = signed;
        sendsHere(mails.map(({ messageId }) => messageId));
        writeUnclear({ typed: typedBatch, mails });
        await batchStore?.flush();
        const result = await postBatch(environmentId, mails);
        if (result.state === "undecided") writeUnclear(null);
        return settle(mails, result);
      } finally {
        for (const ref of refs) {
          deps.onSendStateChange?.(ref, {
            sending: false,
            deferDiskLoad: hasUnclearForMail(ref),
          });
        }
      }
    });
  };

  const finishMailBatch = ({
    environmentId,
    bundleId,
    mails,
  }: {
    readonly environmentId: EnvironmentId;
    readonly bundleId?: string;
    readonly mails: ReadonlyArray<{ readonly mailId: MailId; readonly lastSeen: number }>;
  }): Promise<MailSendResult> => {
    const first = mails[0];
    if (first === undefined) return Promise.resolve({ state: "sent" });
    const refs = mails.map(({ mailId }) => ({ environmentId, mailId }));
    return allAtATime<MailSendResult>(refs, "answer", async () => {
      sendsHere(mails.map(({ mailId, lastSeen }) => doneId(mailId, lastSeen)));
      const result =
        deps.postDoneBatch !== undefined
          ? await deps.postDoneBatch(environmentId, mails)
          : mails.length === 1
            ? await deps.postDone({ environmentId, mailId: first.mailId }, first.lastSeen)
            : ({
                _tag: "Failure",
                error: { _tag: "MailboxNotAvailableError" },
              } satisfies MailCommandOutcome<MailHeldResult>);
      if (result._tag === "Unknown") return { state: "unclear", what: "done" };
      if (result._tag === "Failure") return refusal(result.error);
      deps.onClearBundleRowActions?.(
        environmentId,
        mails.map(({ mailId }) => mailId),
      );
      hold(
        {
          environmentId,
          mailId: first.mailId,
          kind: "done",
          ...(mails.length > 1 || bundleId !== undefined
            ? {
                items: mails.map(({ mailId }) => ({
                  mailId,
                  messageId: null,
                  reply: null,
                })),
              }
            : {}),
          ...(bundleId !== undefined ? { bundleId } : {}),
        },
        result.value,
      );
      return { state: "sent" };
    });
  };

  const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
    finishMailBatch({
      environmentId: ref.environmentId,
      mails: [{ mailId: ref.mailId, lastSeen }],
    });

  const delayMailBatch = ({
    environmentId,
    bundleId,
    mailIds,
    until,
    waitingReplyId,
    previousUntil = null,
  }: {
    readonly environmentId: EnvironmentId;
    readonly bundleId?: string;
    readonly mailIds: ReadonlyArray<MailId>;
    readonly until: string | null;
    readonly waitingReplyId?: MailMessageId | undefined;
    readonly previousUntil?: string | null;
  }): Promise<MailDelayResult> => {
    const first = mailIds[0];
    if (first === undefined) return Promise.resolve({ state: "delayed" });
    const refs = mailIds.map((mailId) => ({ environmentId, mailId }));
    return allAtATime<MailDelayResult>(refs, "delay", async () => {
      const result =
        deps.postDelayBatch !== undefined
          ? await deps.postDelayBatch(environmentId, mailIds, until, waitingReplyId)
          : mailIds.length === 1
            ? await deps.postDelay({ environmentId, mailId: first }, until, waitingReplyId)
            : ({
                _tag: "Failure",
                error: { _tag: "MailboxNotAvailableError" },
              } satisfies MailCommandOutcome<unknown>);
      if (result._tag !== "Success") {
        return {
          state: "refused",
          why: mailProblem(result._tag === "Failure" ? result.error : null),
        };
      }
      if (until === null) {
        if (waitingReplyId === undefined) clearDelays(environmentId, mailIds);
      } else {
        hold(
          {
            environmentId,
            mailId: first,
            kind: "delay",
            until,
            ...(previousUntil !== null ? { previousUntil } : {}),
            ...(mailIds.length > 1 || bundleId !== undefined ? { mailIds } : {}),
            ...(bundleId !== undefined ? { bundleId } : {}),
          },
          DELAY_UNDO_MS,
        );
      }
      return { state: "delayed" };
    });
  };

  const delayMail = (
    ref: MailRef,
    until: string | null,
    waitingReplyId?: MailMessageId,
  ): Promise<MailDelayResult> =>
    delayMailBatch({
      environmentId: ref.environmentId,
      mailIds: [ref.mailId],
      until,
      waitingReplyId,
    });

  const undoMail = async (held: UndoableMail): Promise<Marked | null> => {
    const { environmentId } = held;
    if (held.kind === "delay") {
      if (!heldList.some((entry) => entry === held && now() < entry.undoUntil)) {
        return mailProblem({ _tag: "MailUndoTooLateError" });
      }
      const mailIds = heldMailIdsOf(held);
      deps.onWithdrawPendingSend?.(environmentId, mailIds);
      const restoreUntil = held.previousUntil ?? null;
      const result = await delayMailBatch({
        environmentId,
        mailIds,
        until: restoreUntil,
      });
      if (result.state === "refused") return result.why;
      return result.state === "delayed" ? null : mailProblem(null);
    }
    const items = heldItemsOf(held);
    if (items.length === 0) return null;
    const mailIds = items.map(({ mailId }) => mailId);
    const bundleId = held.kind === "reply" ? held.bundleId : undefined;
    deps.onWithdrawPendingSend?.(environmentId, mailIds, bundleId);
    const undoPayload = items.map(({ mailId, messageId }) => ({ mailId, messageId }));
    const result =
      deps.postUndoBatch !== undefined
        ? await deps.postUndoBatch(environmentId, undoPayload)
        : items.length === 1
          ? await deps.postUndo({ environmentId, mailId: items[0]!.mailId }, items[0]!.messageId)
          : ({
              _tag: "Failure",
              error: { _tag: "MailboxNotAvailableError" },
            } satisfies MailCommandOutcome<unknown>);
    if (result._tag === "Unknown") return mailProblem(null);
    if (result._tag === "Failure") {
      if (TERMINAL_UNDO_ERRORS.has(tagOf(result.error))) {
        release((entry) => entry === held);
      }
      return mailProblem(result.error);
    }
    deps.onWithdrawPendingSend?.(environmentId, mailIds, bundleId);
    const undoneMessageId = held.kind === "reply" ? held.messageId : null;
    release(
      (entry) =>
        entry === held ||
        (mailKey(entry) === mailKey(held) &&
          entry.kind === held.kind &&
          (entry.kind !== "reply" || entry.messageId === undoneMessageId)),
    );
    for (const item of items) {
      if (item.messageId !== null && item.reply !== null) {
        deps.putBackUndone(
          { environmentId, mailId: item.mailId },
          { messageId: item.messageId, reply: item.reply },
        );
      }
    }
    if (held.kind === "reply" && held.bundleId !== undefined) {
      deps.onRestoreBundleRowActions?.(environmentId, held.bundleId, items);
    }
    return null;
  };

  const isAnySending = (environmentId: EnvironmentId, mailIds: ReadonlyArray<MailId>): boolean =>
    mailIds.some((mailId) => sendingMails.has(mailKey({ environmentId, mailId })));

  const unclearMessageIdsFor = (
    environmentId: EnvironmentId,
    mailIds: ReadonlyArray<MailId>,
    bundleId?: string,
  ): Readonly<Record<string, MailMessageId>> => {
    const wanted = new Set<MailId>(mailIds);
    const found: Record<string, MailMessageId> = {};
    if (deps.unclearBatchSends !== undefined) {
      const batchKey =
        bundleId !== undefined
          ? bundleStorageKey(environmentId, bundleId)
          : mailIds.length === 1
            ? mailKey({ environmentId, mailId: mailIds[0]! })
            : null;
      const batch = batchKey === null ? undefined : deps.unclearBatchSends.read()[batchKey];
      if (batch !== undefined) {
        for (const entry of batch.mails) {
          if (wanted.has(entry.mailId)) found[entry.mailId] = entry.messageId;
        }
      }
    }
    for (const mailId of mailIds) {
      if (found[mailId] !== undefined) continue;
      const legacy = deps.unclearSends.read()[mailKey({ environmentId, mailId })];
      if (legacy !== undefined) found[mailId] = legacy.message.messageId;
    }
    return found;
  };

  return {
    sendMailReply,
    sendMailBatch,
    finishMail,
    finishMailBatch,
    delayMail,
    delayMailBatch,
    undoMail,
    subscribeHeld: subscribe(heldListeners),
    getHeldRecords: () => heldRecords,
    getHeldList: () => heldList,
    subscribeSentHere: subscribe(sentHereListeners),
    wasSentHere: (id: string | null) => id !== null && sentHereIds.has(id),
    subscribeSending: subscribe(sendingListeners),
    isSending: (ref: MailRef) => sendingMails.has(mailKey(ref)),
    isBeingAnswered: (ref: MailRef) => sendingMails.get(mailKey(ref)) === "answer",
    isAnySending,
    unclearMessageIdsFor,
  };
}
