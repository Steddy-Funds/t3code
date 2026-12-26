import type { Marked } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MailDetail, MailReply, MailSurface } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { mailboxEnvironment } from "./mailboxState";
import { clearSentMailDraft, putBackUndoneMail } from "./mailDraft";
import { withMobileMarkedCopies } from "./mailMarkedCopies";
import { isSelectedMailKey } from "./mailRouteParams";
import {
  createMailSender,
  doneId,
  type HeldMail,
  type MailCommandOutcome,
  type UndoableMail,
  type MailSendResult,
  UnclearSendSchema,
} from "./mailSendCore";
import { createKeptPerMail, documentMailBacking, type MailRef } from "./mailStorage";

export { doneId, type HeldMail, type MailSendResult, type UndoableMail };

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
  newId: uuidv4,
  withMarkedCopies: withMobileMarkedCopies,
  postReply: async (ref, message) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.reply,
        { environmentId: ref.environmentId, input: { mails: [message], surface: MAIL_SURFACE } },
        { reportFailure: false },
      ),
    ),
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
  postDelay: async ({ environmentId, mailId }, until) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.delay,
        { environmentId, input: { mailIds: [mailId], until } },
        { reportFailure: false },
      ),
    ),
  postUndo: async (ref, messageId) =>
    toOutcome(
      await runAtomCommand(
        appAtomRegistry,
        mailboxEnvironment.undo,
        { environmentId: ref.environmentId, input: { mails: [{ mailId: ref.mailId, messageId }] } },
        { reportFailure: false },
      ),
    ),
  clearSentDraft: clearSentMailDraft,
  putBackUndone: putBackUndoneMail,
});

const leavesQueue = (entry: HeldMail) => !(entry.kind === "reply" && entry.staysOpen === true);

export const useNewestHeldMail = (openMailKey: string | null = null): HeldMail | null =>
  useSyncExternalStore(
    sender.subscribeHeld,
    () =>
      sender
        .getHeldList()
        .findLast(
          (entry) =>
            !(
              isSelectedMailKey(openMailKey, String(entry.environmentId), entry.mailId) &&
              (entry.kind === "delay" || (entry.kind === "reply" && entry.staysOpen === true))
            ),
        ) ?? null,
    () => null,
  );

export const useHeldMailIds = (): ReadonlySet<string> => {
  const held = useSyncExternalStore(
    sender.subscribeHeld,
    () => sender.getHeldList(),
    () => sender.getHeldList(),
  );
  return new Set(held.filter(leavesQueue).map(({ mailId }) => mailId));
};

export const useWasSentHere = (id: string | null): boolean =>
  useSyncExternalStore(
    sender.subscribeSentHere,
    () => sender.wasSentHere(id),
    () => false,
  );

export const isMailSending = (ref: MailRef): boolean => sender.isSending(ref);

export const useIsMailSending = (ref: MailRef): boolean =>
  useSyncExternalStore(
    sender.subscribeSending,
    () => sender.isSending(ref),
    () => false,
  );

export const sendMailReply = (
  ref: MailRef,
  mail: MailDetail,
  lastSeen: number,
  typed: MailReply,
): Promise<MailSendResult> => sender.sendMailReply(ref, mail, lastSeen, typed);

export const finishMail = (ref: MailRef, lastSeen: number): Promise<MailSendResult> =>
  sender.finishMail(ref, lastSeen);

export const delayMail = sender.delayMail;

export const undoMail = (held: UndoableMail): Promise<Marked | null> => sender.undoMail(held);
