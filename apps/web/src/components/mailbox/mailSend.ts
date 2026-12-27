import type { MailReplyToSign } from "@t3tools/client-runtime/operations";
import { isMessageSigningFailedError } from "@t3tools/client-runtime/signed-message-ui";
import type { Marked } from "@t3tools/client-runtime/errors";
import { errorDisplayMessage, errorI18nMessage } from "@t3tools/client-runtime/errors";
import { isPolicyOnlyReply, picksTooFew } from "@t3tools/client-runtime/state/mailQuestions";
import type { MailboxView } from "@t3tools/client-runtime/state/mailbox";
import { bundleVoiceOwnerKey } from "@t3tools/client-runtime/state/mailBundle";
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
  MailReplyInput,
  type MailReplyKind,
  mailReplyProblem,
  type MailSurface,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { create } from "zustand";

import { isElectron } from "~/env";
import { randomUUID } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { withdrawVoiceSubmissions } from "~/speech/voiceInputSession";
import { mailboxEnvironment } from "~/state/mailbox";

import { clearMailBundleRowActions, restoreBundleRowActions } from "./bundle/bundleRowActions";
import { rememberChat } from "./mailChat";
import {
  awaitInFlightMailDraftSave,
  clearSentMailDraft,
  mailDraftBasedOn,
  pauseMailDraftSaves,
  putBackUndoneMail,
  readLoadedMail,
} from "./mailDraft";
import { keptPerMail, mailKey, type MailRef } from "./mailStorage";
import { withMarkedCopies } from "./markedMailCopies";

export const MAIL_SURFACE: MailSurface = isElectron ? "desktop" : "web";

export interface HeldMailItem {
  readonly mailId: MailId;
  readonly messageId: MailMessageId | null;
  readonly lastSeen?: number;
  readonly reply: MailReply | null;
  readonly replyKind?: MailReplyKind | undefined;
  readonly staysOpen?: boolean;
}

export type HeldMail =
  | (MailRef & {
      readonly kind: "reply";
      readonly messageId: MailMessageId;
      readonly reply: MailReply;
      readonly replyKind?: MailReplyKind | undefined;
      readonly staysOpen?: boolean;
      readonly items?: ReadonlyArray<HeldMailItem>;
      readonly label?: string | null;
      readonly bundleId?: string;
      readonly undoUntil: number;
    })
  | (MailRef & {
      readonly kind: "done";
      readonly messageId: null;
      readonly reply: null;
      readonly items?: ReadonlyArray<HeldMailItem>;
      readonly bundleId?: string;
      readonly undoUntil: number;
    })
  | (MailRef & {
      readonly kind: "delay";
      readonly mailIds?: ReadonlyArray<MailId>;
      readonly bundleId?: string;
      readonly until: string;
      readonly previousUntil: string | null;
      readonly undoUntil: number;
    });

export type UndoableMail =
  | Omit<Extract<HeldMail, { kind: "reply" }>, "undoUntil">
  | Omit<Extract<HeldMail, { kind: "done" }>, "undoUntil">
  | Omit<Extract<HeldMail, { kind: "delay" }>, "undoUntil">;

const DELAY_UNDO_MS = 10_000;

const bundleStorageKey = (environmentId: EnvironmentId, bundleId: string): string =>
  JSON.stringify(["bundle", environmentId, bundleId]);

const heldItemsOf = (
  held: Extract<UndoableMail, { kind: "reply" | "done" }>,
): ReadonlyArray<HeldMailItem> =>
  held.items ?? [
    {
      mailId: held.mailId,
      messageId: held.messageId,
      reply: held.reply,
      replyKind: held.kind === "reply" ? held.replyKind : undefined,
    },
  ];

const heldMailIdsOf = (held: UndoableMail): ReadonlyArray<MailId> =>
  held.kind === "delay"
    ? (held.mailIds ?? [held.mailId])
    : held.items !== undefined
      ? held.items.map(({ mailId }) => mailId)
      : [held.mailId];

const heldSignature = (held: UndoableMail): string =>
  held.kind === "delay"
    ? JSON.stringify([
        "delay",
        held.environmentId,
        heldMailIdsOf(held),
        held.until,
        held.previousUntil,
      ])
    : JSON.stringify([
        held.kind,
        held.environmentId,
        heldItemsOf(held).map(({ mailId, messageId }) => [mailId, messageId]),
      ]);

type HeldRecord = {
  readonly entry: HeldMail;
  readonly notice: boolean;
};

const useHeldMails = create<{ readonly held: ReadonlyArray<HeldRecord> }>(() => ({ held: [] }));
const holdTimers = new Map<HeldMail, ReturnType<typeof setTimeout>>();
const delayTracks = new WeakMap<Extract<HeldMail, { kind: "delay" }>, { seenDelayed: boolean }>();
const delayWatchers = new Map<EnvironmentId, () => void>();

const heldQueueMailIdsOf = (held: UndoableMail): ReadonlyArray<MailId> => {
  if (held.kind === "delay") return held.mailIds ?? [held.mailId];
  if (held.kind === "done") return heldMailIdsOf(held);
  if (held.items !== undefined) {
    return held.items.filter((item) => item.staysOpen !== true).map(({ mailId }) => mailId);
  }
  return held.staysOpen === true ? [] : [held.mailId];
};

const isHiddenOnOpenMail = (entry: HeldMail, openMailId: string | null) =>
  openMailId !== null &&
  ((entry.kind === "delay" &&
    entry.previousUntil === null &&
    heldMailIdsOf(entry).includes(openMailId as MailId)) ||
    (entry.kind === "reply" &&
      entry.items === undefined &&
      entry.staysOpen === true &&
      entry.mailId === openMailId));

export const useNewestHeldMail = (openMailId: string | null = null): HeldMail | null =>
  useHeldMails(
    ({ held }) =>
      held.findLast(({ entry, notice }) => notice && !isHiddenOnOpenMail(entry, openMailId))
        ?.entry ?? null,
  );

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useHeldMails((state) => state.held);
  return new Set(held.flatMap(({ entry }) => heldQueueMailIdsOf(entry)));
};

export const getHeldMailIds = (): ReadonlySet<string> =>
  new Set(useHeldMails.getState().held.flatMap(({ entry }) => heldQueueMailIdsOf(entry)));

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
  const byId = new Map(view.mails.map((mail) => [mail.id, mail] as const));
  dropHeld((entry) => {
    if (entry.kind !== "delay" || entry.environmentId !== environmentId) return false;
    const track = delayTracks.get(entry);
    let allDelayed = true;
    for (const id of heldMailIdsOf(entry)) {
      const current = byId.get(id);
      if (current === undefined) return true;
      if (current.status.state === "delayed") continue;
      allDelayed = false;
      if (current.status.state !== "open") return true;
      if (track?.seenDelayed) return true;
      const untilMs = Date.parse(entry.until);
      if (Number.isNaN(untilMs)) return true;
      if (!Number.isNaN(nowMs) && nowMs >= untilMs) return true;
      const queuedMs = current.queuedAt === undefined ? Number.NaN : Date.parse(current.queuedAt);
      if (!Number.isNaN(queuedMs) && queuedMs >= untilMs) return true;
    }
    if (allDelayed && track !== undefined) track.seenDelayed = true;
    return false;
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

function clearHeldDelay(refs: ReadonlyArray<MailRef>) {
  const byEnv = new Map<EnvironmentId, Set<MailId>>();
  for (const { environmentId, mailId } of refs) {
    let set = byEnv.get(environmentId);
    if (set === undefined) {
      set = new Set();
      byEnv.set(environmentId, set);
    }
    set.add(mailId);
  }
  dropHeld((entry) => {
    if (entry.kind !== "delay") return false;
    const targets = byEnv.get(entry.environmentId);
    return targets !== undefined && heldMailIdsOf(entry).some((id) => targets.has(id));
  });
}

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
  clearHeldDelay(
    heldMailIdsOf(mail).map((mailId) => ({ environmentId: mail.environmentId, mailId })),
  );
  dismissHeldNotices();
  const left = Date.parse(undoUntil) - Date.parse(now);
  keepHeld({ ...mail, undoUntil: Date.now() + left }, left);
}

const letGo = (gone: UndoableMail) => {
  const target = heldSignature(gone);
  dropHeld((each) => heldSignature(each) === target);
};

const useSentHere = create<{
  readonly ids: ReadonlySet<string>;
}>(() => ({ ids: new Set() }));

export const useWasSentHere = (id: string | null): boolean =>
  useSentHere(({ ids }) => id !== null && ids.has(id));

const sendsHere = (id: string) =>
  useSentHere.setState(({ ids }) => ({ ids: new Set([...ids, id]) }));

const OneMail = MailReplyInput.fields.mails.value;
type OneMail = typeof OneMail.Type;

const TypedMail = Schema.Struct({
  mailId: MailId,
  lastSeen: Schema.Number,
  reply: MailReply,
});

const UnclearBatchSend = Schema.Struct({
  typed: Schema.Array(TypedMail),
  mails: Schema.Array(OneMail),
});
type UnclearBatchSend = typeof UnclearBatchSend.Type;

const unclearSendsV2 = keptPerMail("t3code:mail-unclear-sends:v2", UnclearBatchSend);

const unclearSendsV1 = keptPerMail(
  "t3code:mail-unclear-sends:v1",
  Schema.Struct({
    typed: MailReply,
    message: OneMail,
  }),
);

function readUnclearSend(key: string, isSingleMail: boolean): UnclearBatchSend | undefined {
  const current = unclearSendsV2.read()[key];
  if (current !== undefined) return current;
  if (!isSingleMail) return undefined;
  const legacy = unclearSendsV1.read()[key];
  if (legacy === undefined) return undefined;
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

function clearUnclearSend(key: string, isSingleMail: boolean): void {
  unclearSendsV2.write(key, null);
  if (isSingleMail) unclearSendsV1.write(key, null);
}

type MailChange = "answer" | "delay" | "undo";

const useSendingMails = create<{ readonly mails: ReadonlyMap<string, MailChange> }>(() => ({
  mails: new Map(),
}));

export const useIsMailSending = (ref: MailRef): boolean =>
  useSendingMails(({ mails }) => mails.has(mailKey(ref)));

export const isMailSending = (ref: MailRef): boolean =>
  useSendingMails.getState().mails.has(mailKey(ref));

export const isMailBeingAnswered = (ref: MailRef): boolean =>
  useSendingMails.getState().mails.get(mailKey(ref)) === "answer";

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
  | { readonly state: "sent"; readonly staysOpen?: boolean }
  | { readonly state: "signing_failed"; readonly message: string }
  | { readonly state: "sending" }
  | { readonly state: "moved_on"; readonly mailId: MailId | null; readonly newest: number }
  | { readonly state: "unclear"; readonly what: "reply" | "done" }
  | { readonly state: "refused"; readonly mailId: MailId | null; readonly why: Marked };

export interface MailBatchEntry {
  readonly mail: MailDetail;
  readonly lastSeen: number;
  readonly reply: MailReply;
  readonly kind?: MailReplyKind;
  readonly basedOn?: string | null | undefined;
}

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

async function oneAtATime<T>(
  change: MailChange,
  refs: ReadonlyArray<MailRef>,
  busy: T,
  send: () => Promise<T>,
): Promise<T> {
  const keys = refs.map(mailKey);
  const { mails } = useSendingMails.getState();
  if (keys.some((key) => mails.has(key))) return busy;
  useSendingMails.setState({
    mails: new Map([...mails, ...keys.map((key) => [key, change] as const)]),
  });
  try {
    return await send();
  } finally {
    const remove = new Set(keys);
    useSendingMails.setState((state) => ({
      mails: new Map([...state.mails].filter(([key]) => !remove.has(key))),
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
  if (first.kind?.is === "chat") {
    rememberChat({ environmentId, mailId: first.mailId }, first.messageId);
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
  sendUnsigned = false,
}: {
  readonly sendUnsigned?: boolean;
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
  const isSingleMail = bundleId === undefined && entries.length === 1;
  const key =
    bundleId === undefined ? mailKey(firstRef) : bundleStorageKey(environmentId, bundleId);
  return oneAtATime<MailSendResult>("answer", refs, { state: "sending" }, async () => {
    const resumeDraftSaves = pauseMailDraftSaves(refs);
    try {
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
        clearUnclearSend(key, isSingleMail);
        if (result.state !== "taken") return result;
        const sentIds = entries.map(({ mail }) => mail.id);
        for (let index = 0; index < entries.length; index += 1) {
          const { mail } = entries[index]!;
          clearSentMailDraft({ environmentId, mailId: mail.id }, mail, mails[index]?.basedOn);
        }
        clearMailBundleRowActions(environmentId, sentIds);
        const first = mails[0]!;
        const firstReply = entries[0]?.reply ?? first.reply;
        const itemsWithStaysOpen = mails.map((each, index) => {
          const entry = entries[index]!;
          const reply = entry.reply;
          return {
            mailId: each.mailId,
            messageId: each.messageId,
            lastSeen: each.lastSeen,
            reply,
            replyKind: each.kind,
            staysOpen: each.kind?.is === "chat" || isPolicyOnlyReply(entry.mail.messages, reply),
          };
        });
        const allStayOpen = itemsWithStaysOpen.every((item) => item.staysOpen);
        hold(
          {
            environmentId,
            kind: "reply",
            mailId: first.mailId,
            messageId: first.messageId,
            reply: firstReply,
            replyKind: first.kind,
            staysOpen: allStayOpen,
            ...(mails.length > 1
              ? {
                  items: itemsWithStaysOpen,
                  ...(label === undefined ? {} : { label }),
                  ...(bundleId === undefined ? {} : { bundleId }),
                }
              : {}),
          },
          result.held,
        );
        return { state: "sent", staysOpen: allStayOpen };
      };

      const before = readUnclearSend(key, isSingleMail);
      const isSameAgain =
        before !== undefined &&
        before.mails.length === entries.length &&
        Equal.equals(before.typed, typed) &&
        entries.every(
          ({ mail, kind }, index) =>
            (kind?.by === "t3" || Equal.equals(kind, before.mails[index]?.kind)) &&
            !mail.messages.some(({ id }) => id === before.mails[index]?.messageId),
        );
      if (isSameAgain) {
        for (const { messageId } of before.mails) sendsHere(messageId);
        const result = await postBatch(environmentId, before.mails);
        if (result.state === "undecided") return { state: "unclear", what: "reply" };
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

      const initialBasedOns = entries.map(({ mail, basedOn }) =>
        basedOn === undefined
          ? mailDraftBasedOn({ environmentId, mailId: mail.id }, mail)
          : basedOn,
      );
      const settledSaves = await Promise.all(refs.map((ref) => awaitInFlightMailDraftSave(ref)));

      const prepared: Array<MailReplyToSign> = [];
      for (let index = 0; index < entries.length; index += 1) {
        const { mail, lastSeen, reply, kind } = entries[index]!;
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
        const initialBasedOn = initialBasedOns[index] ?? null;
        const settledSave = settledSaves[index];
        const resolvedBasedOn =
          settledSave?.outcome === "saved" && settledSave.basedOn === initialBasedOn
            ? settledSave.savedAt
            : initialBasedOn;
        prepared.push({
          mail,
          messageId: MailMessageId.make(randomUUID()),
          lastSeen,
          reply: withCopies,
          basedOn: resolvedBasedOn,
          ...(isSingleMail && kind !== undefined ? { kind } : {}),
        });
      }

      let mails: ReadonlyArray<OneMail>;
      if (sendUnsigned) {
        mails = prepared.map(({ mail, ...entry }) => ({ ...entry, mailId: mail.id }));
      } else {
        const signed = await runAtomCommand(
          appAtomRegistry,
          mailboxEnvironment.signReplies,
          { environmentId, input: prepared },
          { reportFailure: false },
        );
        if (signed._tag === "Failure") {
          const error = squashAtomCommandFailure(signed);
          return isMessageSigningFailedError(error)
            ? {
                state: "signing_failed",
                message: errorDisplayMessage(error, await getMessages()) ?? error.message,
              }
            : refusal(error);
        }
        mails = signed.value;
      }
      for (const { messageId } of mails) sendsHere(messageId);
      unclearSendsV2.write(key, { typed, mails });
      if (isSingleMail) unclearSendsV1.write(key, null);
      const result = await postBatch(environmentId, mails);
      if (result.state === "undecided") clearUnclearSend(key, isSingleMail);
      return settle(mails, result);
    } finally {
      resumeDraftSaves();
    }
  });
}

export const sendMailReply = (
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  typed: MailReply,
  kind?: MailReplyKind,
  sendUnsigned = false,
  basedOn?: string | null,
): Promise<MailSendResult> =>
  sendMailBatch({
    sendUnsigned,
    environmentId: ref.environmentId,
    entries: [
      {
        mail,
        lastSeen,
        reply: typed,
        ...(kind === undefined ? {} : { kind }),
        ...(basedOn === undefined ? {} : { basedOn }),
      },
    ],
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
  return oneAtATime<MailSendResult>("answer", refs, { state: "sending" }, async () => {
    for (const { mailId, lastSeen } of mails) sendsHere(doneId(mailId, lastSeen));
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.done,
      { environmentId, input: { mails: [first, ...rest], surface: MAIL_SURFACE } },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear", what: "done" };
    if (result._tag === "Failure") return refusal(squashAtomCommandFailure(result));
    const closedIds = mails.map(({ mailId }) => mailId);
    clearMailBundleRowActions(environmentId, closedIds);
    hold(
      {
        environmentId,
        kind: "done",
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

export function delayMailBatch({
  environmentId,
  mailIds,
  until,
  waitingReplyId,
  previousUntil = null,
  bundleId,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailIds: readonly [MailId, ...ReadonlyArray<MailId>];
  readonly until: string | null;
  readonly waitingReplyId?: MailMessageId | undefined;
  readonly previousUntil?: string | null;
  readonly bundleId?: string;
}): Promise<MailDelayResult> {
  const [first, ...rest] = mailIds;
  const refs = mailIds.map((mailId) => ({ environmentId, mailId }));
  return oneAtATime<MailDelayResult>("delay", refs, { state: "sending" }, async () => {
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.delay,
      {
        environmentId,
        input: {
          mailIds: [first, ...rest],
          until,
          ...(waitingReplyId === undefined ? {} : { waitingReplyId }),
        },
      },
      { reportFailure: false },
    );
    if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear" };
    if (result._tag === "Failure") {
      return { state: "refused", why: mailProblem(squashAtomCommandFailure(result)) };
    }
    if (waitingReplyId === undefined) clearHeldDelay(refs);
    if (until !== null) {
      const remainingMs = Math.min(DELAY_UNDO_MS, Date.parse(until) - Date.now());
      if (remainingMs > 0) {
        const entry: Extract<HeldMail, { kind: "delay" }> = {
          environmentId,
          mailId: first,
          ...(mailIds.length > 1 ? { mailIds } : {}),
          ...(bundleId === undefined ? {} : { bundleId }),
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
}

const TERMINAL_UNDO_ERRORS: ReadonlySet<string | null> = new Set([
  "MailNotFoundError",
  "MailAlreadyClosedError",
  "MailNotYourTurnError",
  "MailUndoTooLateError",
  "MailboxNotAvailableError",
]);

export function undoMail(held: UndoableMail): Promise<MailUndoResult> {
  const ids = heldMailIdsOf(held);
  const voiceGroups = new Set<string>();
  if (held.bundleId !== undefined) {
    voiceGroups.add(bundleVoiceOwnerKey(held.environmentId, held.bundleId));
  }
  for (const mailId of ids) {
    voiceGroups.add(JSON.stringify(["mail-reply", held.environmentId, mailId]));
    const bundleId = readLoadedMail({ environmentId: held.environmentId, mailId })?.bundle?.id;
    if (bundleId !== undefined) {
      voiceGroups.add(bundleVoiceOwnerKey(held.environmentId, bundleId));
    }
  }
  withdrawVoiceSubmissions(voiceGroups);
  const refs = ids.map((mailId) => ({ environmentId: held.environmentId, mailId }));
  return oneAtATime<MailUndoResult>(
    held.kind === "delay" ? "delay" : "undo",
    refs,
    { state: "busy" },
    async () => {
      if (held.kind === "delay") {
        const [first, ...rest] = ids;
        if (first === undefined) return { state: "undone" };
        const result = await runAtomCommand(
          appAtomRegistry,
          mailboxEnvironment.delay,
          {
            environmentId: held.environmentId,
            input: { mailIds: [first, ...rest], until: held.previousUntil },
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
      const items = heldItemsOf(held);
      const [first, ...rest] = items.map(({ mailId, messageId }) => ({ mailId, messageId }));
      if (first === undefined) return { state: "undone" };
      const result = await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.undo,
        { environmentId: held.environmentId, input: { mails: [first, ...rest] } },
        { reportFailure: false },
      );
      if (isAtomCommandOutcomeUnknown(result)) return { state: "unclear" };
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        if (TERMINAL_UNDO_ERRORS.has(tagOf(error))) letGo(held);
        return { state: "refused", why: mailProblem(error) };
      }
      letGo(held);
      for (const { mailId, messageId, reply, replyKind } of items) {
        if (messageId !== null && reply !== null) {
          putBackUndoneMail(
            { environmentId: held.environmentId, mailId },
            { messageId, reply, replyKind },
          );
        }
      }
      if (held.kind === "reply" && held.bundleId !== undefined) {
        restoreBundleRowActions(held.environmentId, held.bundleId, items);
      }
      return { state: "undone" };
    },
  );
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

function mailProblem(error: unknown): Marked {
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
