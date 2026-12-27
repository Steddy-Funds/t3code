import { errorDisplayMessage, type Marked } from "@t3tools/client-runtime/errors";
import { isMessageSigningFailedError } from "@t3tools/client-runtime/signed-message-ui";
import { bundleVoiceOwnerKey } from "@t3tools/client-runtime/state/mailBundle";
import { mailReplyVoiceOwnerKey } from "@t3tools/client-runtime/state/mailDictation";
import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MailDetail, MailId, MailReply, MailSurface } from "@t3tools/contracts";
import { getMessages } from "gt-react-native";
import { useSyncExternalStore } from "react";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { withdrawVoiceSendForGroup } from "../voice-input/VoiceInputProvider";
import { clearMailBundleRowActions, restoreBundleRowActions } from "./bundle/bundleRowActions";
import { mailboxEnvironment } from "./mailboxState";
import {
  awaitInFlightMailDraftSave,
  clearSentMailDraft,
  mailDraftBasedOn,
  putBackUndoneMail,
  readLoadedMail,
  setMailDraftSendState,
} from "./mailDraft";
import { withMobileMarkedCopies } from "./mailMarkedCopies";
import {
  createMailSender,
  doneId,
  type HeldMail,
  heldItemsOf,
  heldMailIdsOf,
  type MailBatchEntry,
  type MailCommandOutcome,
  type MailDelayResult,
  type MailSendResult,
  newestHeldMailNotice,
  UnclearBatchSendSchema,
  UnclearSendSchema,
  type UndoableMail,
} from "./mailSendCore";
import { createKeptPerMail, documentMailBacking, type MailRef } from "./mailStorage";

export {
  doneId,
  heldItemsOf,
  heldMailIdsOf,
  type HeldMail,
  type MailBatchEntry,
  type MailDelayResult,
  type MailSendResult,
  type UndoableMail,
};

export const MAIL_SURFACE: MailSurface = "mobile";

function toOutcome<Value>(result: AtomCommandResult<Value, unknown>): MailCommandOutcome<Value> {
  if (result._tag === "Success") return { _tag: "Success", value: result.value };
  if (isAtomCommandOutcomeUnknown(result)) return { _tag: "Unknown" };
  return { _tag: "Failure", error: squashAtomCommandFailure(result) };
}

const sender = createMailSender({
  unclearSends: createKeptPerMail(
    documentMailBacking("mailbox-unclear-sends-v1.json"),
    UnclearSendSchema,
  ),
  unclearBatchSends: createKeptPerMail(
    documentMailBacking("mailbox-unclear-sends-v2.json"),
    UnclearBatchSendSchema,
  ),
  newId: uuidv4,
  withMarkedCopies: withMobileMarkedCopies,
  signReplies: async (environmentId, entries) => {
    const signed = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.signReplies,
      { environmentId, input: entries },
      { reportFailure: false },
    );
    if (signed._tag === "Success") return { _tag: "Success", value: signed.value };
    const error = squashAtomCommandFailure(signed);
    if (isMessageSigningFailedError(error)) {
      return {
        _tag: "SigningFailed",
        message: errorDisplayMessage(error, await getMessages()) ?? error.message,
      };
    }
    return { _tag: "Failure", error };
  },
  postReply: async (ref, message) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.reply,
        { environmentId: ref.environmentId, input: { mails: [message], surface: MAIL_SURFACE } },
        { reportFailure: false },
      ),
    ),
  postReplyBatch: async (environmentId, mails) => {
    const [first, ...rest] = mails;
    if (first === undefined) return { _tag: "Failure", error: null };
    return toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.reply,
        { environmentId, input: { mails: [first, ...rest], surface: MAIL_SURFACE } },
        { reportFailure: false },
      ),
    );
  },
  readMail: async (ref) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      mailboxEnvironment.readMail,
      { environmentId: ref.environmentId, input: { mailId: ref.mailId } },
      { reportFailure: false },
    );
    return result._tag === "Success" ? result.value : null;
  },
  postDone: async (ref, lastSeen) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.done,
        {
          environmentId: ref.environmentId,
          input: { mails: [{ mailId: ref.mailId, lastSeen }], surface: MAIL_SURFACE },
        },
        { reportFailure: false },
      ),
    ),
  postDoneBatch: async (environmentId, mails) => {
    const [first, ...rest] = mails;
    if (first === undefined) return { _tag: "Failure", error: null };
    return toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.done,
        { environmentId, input: { mails: [first, ...rest], surface: MAIL_SURFACE } },
        { reportFailure: false },
      ),
    );
  },
  postDelay: async ({ environmentId, mailId }, until, waitingReplyId) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.delay,
        {
          environmentId,
          input: {
            mailIds: [mailId],
            until,
            ...(waitingReplyId === undefined ? {} : { waitingReplyId }),
          },
        },
        { reportFailure: false },
      ),
    ),
  postDelayBatch: async (environmentId, mailIds, until, waitingReplyId) => {
    const [first, ...rest] = mailIds;
    if (first === undefined) return { _tag: "Failure", error: null };
    return toOutcome(
      await runAtomCommand(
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
      ),
    );
  },
  postUndo: async (ref, messageId) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.undo,
        { environmentId: ref.environmentId, input: { mails: [{ mailId: ref.mailId, messageId }] } },
        { reportFailure: false },
      ),
    ),
  postUndoBatch: async (environmentId, mails) => {
    const [first, ...rest] = mails;
    if (first === undefined) return { _tag: "Failure", error: null };
    return toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.undo,
        { environmentId, input: { mails: [first, ...rest] } },
        { reportFailure: false },
      ),
    );
  },
  clearSentDraft: clearSentMailDraft,
  draftBasedOn: mailDraftBasedOn,
  awaitInFlightDraftSave: awaitInFlightMailDraftSave,
  putBackUndone: putBackUndoneMail,
  onClearBundleRowActions: clearMailBundleRowActions,
  onRestoreBundleRowActions: restoreBundleRowActions,
  onSendStateChange: setMailDraftSendState,
  onWithdrawPendingSend: (environmentId, mailIds, bundleId) => {
    if (bundleId !== undefined) {
      withdrawVoiceSendForGroup(bundleVoiceOwnerKey(environmentId, bundleId));
    }
    for (const mailId of mailIds) {
      withdrawVoiceSendForGroup(
        mailReplyVoiceOwnerKey(environmentId, {
          id: mailId,
          status: { state: "open" },
          bundle: undefined,
        }),
      );
      const loaded = readLoadedMail({ environmentId, mailId });
      if (loaded?.bundle !== undefined) {
        withdrawVoiceSendForGroup(bundleVoiceOwnerKey(environmentId, loaded.bundle.id));
      }
    }
  },
});

function heldMailIdsFrom(held: ReadonlyArray<HeldMail>): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of held) {
    if (entry.kind === "delay") {
      for (const mailId of heldMailIdsOf(entry)) ids.add(mailId);
      continue;
    }
    for (const item of heldItemsOf(entry)) {
      if (!(entry.kind === "reply" && item.staysOpen === true)) ids.add(item.mailId);
    }
  }
  return ids;
}

export const getHeldMailIds = (): ReadonlySet<string> => heldMailIdsFrom(sender.getHeldList());

export const useNewestHeldMail = (openMailKey: string | null = null): HeldMail | null =>
  useSyncExternalStore(
    sender.subscribeHeld,
    () => newestHeldMailNotice(sender.getHeldRecords(), openMailKey),
    () => null,
  );

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useSyncExternalStore(
    sender.subscribeHeld,
    () => sender.getHeldList(),
    () => sender.getHeldList(),
  );
  return heldMailIdsFrom(held);
};

export const useWasSentHere = (id: string | null): boolean =>
  useSyncExternalStore(
    sender.subscribeSentHere,
    () => sender.wasSentHere(id),
    () => false,
  );

export const isMailSending = (ref: MailRef): boolean => sender.isSending(ref);

export const isMailBeingAnswered = (ref: MailRef): boolean => sender.isBeingAnswered(ref);

export const isAnyMailSending = (
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): boolean => sender.isAnySending(environmentId, mailIds);

export const useIsMailSending = (ref: MailRef): boolean =>
  useSyncExternalStore(
    sender.subscribeSending,
    () => sender.isSending(ref),
    () => false,
  );

export const useIsAnyMailSending = (
  environmentId: EnvironmentId,
  mailIds: ReadonlyArray<MailId>,
): boolean =>
  useSyncExternalStore(
    sender.subscribeSending,
    () => sender.isAnySending(environmentId, mailIds),
    () => false,
  );

export const sendMailReply = (
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  typed: MailReply,
  sendUnsigned = false,
  requireSigned = false,
  basedOn?: string | null,
): Promise<MailSendResult> =>
  sender.sendMailReply(ref, mail, lastSeen, typed, sendUnsigned, requireSigned, basedOn);

export const sendMailBatch = sender.sendMailBatch;

export const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
  sender.finishMail(ref, lastSeen);

export const finishMailBatch = sender.finishMailBatch;

export const delayMail = sender.delayMail;

export const delayMailBatch = sender.delayMailBatch;

export const undoMail = (held: UndoableMail): Promise<Marked | null> => sender.undoMail(held);

export const unclearMessageIdsFor = sender.unclearMessageIdsFor;
