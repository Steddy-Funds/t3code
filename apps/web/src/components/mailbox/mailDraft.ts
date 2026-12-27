import {
  editedMailDraft,
  isMailReplyEmpty,
  localMailDraftStands,
  type LocalMailDraft,
  mailDraftAfterSave,
  mailDraftReply,
  newestMailSeq,
  restoredMailDraft,
  savingMailDraft,
  sentMailDraft,
  undoneMailDraft,
} from "@t3tools/client-runtime/state/mailReply";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { type MailDetail, type MailMessageId, MailReply } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { create } from "zustand";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxEnvironment } from "~/state/mailbox";

import { keptPerMail, mailKey, type MailRef } from "./mailStorage";

export type { MailRef };

type LocalDrafts = Readonly<Record<string, LocalMailDraft>>;

const SAVE_AFTER_MS = 800;
const RETRY_AFTER_MS = 5_000;
const RETRY_AT_MOST_MS = 60_000;

const keptDrafts = keptPerMail(
  "t3code:mail-drafts:v1",
  Schema.Struct({
    reply: MailReply,
    newest: Schema.Number,
    basedOn: Schema.NullOr(Schema.String),
    base: Schema.optionalKey(MailReply),
  }),
);

const useLocalDrafts = create<{ readonly drafts: LocalDrafts }>(() => ({
  drafts: Object.fromEntries(
    Object.entries(keptDrafts.read()).map(([key, stored]) => [key, restoredMailDraft(stored)]),
  ),
}));

const readLocal = (ref: MailRef): LocalMailDraft | undefined =>
  useLocalDrafts.getState().drafts[mailKey(ref)];

export const readLoadedMail = ({ environmentId, mailId }: MailRef): MailDetail | null =>
  Option.getOrNull(
    AsyncResult.value(
      appAtomRegistry.get(mailboxEnvironment.mail({ environmentId, input: { mailId } })),
    ),
  );

function keptOf({ unsaved, reply, newest, basedOn, base }: LocalMailDraft) {
  return unsaved ? { reply, newest, basedOn, base } : null;
}

function writeLocal(ref: MailRef, local: LocalMailDraft | null) {
  const key = mailKey(ref);
  const { [key]: _, ...others } = useLocalDrafts.getState().drafts;
  useLocalDrafts.setState({ drafts: local === null ? others : { ...others, [key]: local } });
  keptDrafts.write(key, local === null ? null : keptOf(local));
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Set<string>();
const failures = new Map<string, number>();

function saveIn(ref: MailRef, wait: number) {
  const key = mailKey(ref);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => void saveMailDraft(ref), wait),
  );
}

async function saveMailDraft(ref: MailRef): Promise<void> {
  const key = mailKey(ref);
  clearTimeout(timers.get(key));
  timers.delete(key);
  const unsaved = readLocal(ref);
  if (!unsaved?.unsaved || saving.has(key)) return;
  const mail = readLoadedMail(ref);
  if (mail !== null && !localMailDraftStands(unsaved, mail)) {
    writeLocal(ref, null);
    return;
  }
  const local = savingMailDraft(unsaved);
  writeLocal(ref, local);
  saving.add(key);
  const save = {
    newest: Math.max(local.newest, newestMailSeq(mail?.messages ?? [])),
    reply: local.reply,
    basedOn: local.basedOn,
  };
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.saveDraft,
    {
      environmentId: ref.environmentId,
      input: { mailId: ref.mailId, ...save },
    },
    { reportFailure: false, reportDefect: false },
  );
  saving.delete(key);
  if (result._tag === "Failure" && isMailGone(squashAtomCommandFailure(result))) {
    return writeLocal(ref, null);
  }
  if (result._tag === "Failure" || result.value?.outcome === "already_sent") {
    const failed = (failures.get(key) ?? 0) + 1;
    failures.set(key, failed);
    saveIn(ref, Math.min(RETRY_AFTER_MS * 2 ** (failed - 1), RETRY_AT_MOST_MS));
    return;
  }
  failures.delete(key);
  const current = readLocal(ref);
  if (!current?.unsaved) return;
  const next = mailDraftAfterSave(current, save, result.value);
  writeLocal(ref, next);
  if (next.unsaved) saveIn(ref, SAVE_AFTER_MS);
}

const isMailGone = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "MailNotFoundError";

export function changeMailDraft(ref: MailRef, change: (reply: MailReply) => MailReply): void {
  writeLocal(ref, editedMailDraft(readLocal(ref), readLoadedMail(ref), change));
  saveIn(ref, SAVE_AFTER_MS);
}

export function resumeMailDraft(ref: MailRef): void {
  if (readLocal(ref)?.restored !== true) return;
  const savedByAnotherTab = keptDrafts.read()[mailKey(ref)] === undefined;
  if (savedByAnotherTab) writeLocal(ref, null);
  else changeMailDraft(ref, (reply) => reply);
}

export const readMailDraft = (
  ref: MailRef,
  mail: MailDetail | null = readLoadedMail(ref),
): MailReply => mailDraftReply(readLocal(ref), mail);

export function clearSentMailDraft(ref: MailRef, mail: MailDetail): void {
  clearTimeout(timers.get(mailKey(ref)));
  writeLocal(ref, sentMailDraft(mail));
}

export function putBackUndoneMail(
  ref: MailRef,
  undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
): void {
  const mail = readLoadedMail(ref);
  const local = readLocal(ref);
  if (mail === null && (local === undefined || isMailReplyEmpty(local.reply))) return;
  writeLocal(ref, undoneMailDraft(local, mail, undone));
  saveIn(ref, SAVE_AFTER_MS);
}

export const useMailDraft = (ref: MailRef, mail: MailDetail): MailReply =>
  mailDraftReply(
    useLocalDrafts(({ drafts }) => drafts[mailKey(ref)]),
    mail,
  );

export const useLocalMailDrafts = (): LocalDrafts => useLocalDrafts(({ drafts }) => drafts);
