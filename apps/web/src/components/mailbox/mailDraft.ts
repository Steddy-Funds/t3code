import {
  editedMailDraft,
  isMailReplyEmpty,
  localMailDraftStands,
  type LocalMailDraft,
  mailDraftReply,
  newestMailSeq,
  savedMailDraft,
  sentMailDraft,
  undoneMailDraft,
} from "@t3tools/client-runtime/state/mailReply";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type MailDetail,
  type MailId,
  type MailMessageId,
  MailReply,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { create } from "zustand";

import { resolveStorage } from "~/lib/storage";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxEnvironment } from "~/state/mailbox";

export interface MailRef {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
}

type LocalDrafts = Readonly<Record<string, LocalMailDraft>>;

const STORAGE_KEY = "t3code:mail-drafts:v1";
const SAVE_AFTER_MS = 800;
const RETRY_AFTER_MS = 5_000;
const RETRY_AT_MOST_MS = 60_000;

const StoredDrafts = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Struct({ reply: MailReply, newest: Schema.Number })),
);
type StoredDrafts = typeof StoredDrafts.Type;
const decodeStored = Schema.decodeUnknownOption(StoredDrafts);
const encodeStored = Schema.encodeSync(StoredDrafts);

const storage = resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined);

const readStored = (): StoredDrafts =>
  Option.getOrElse(decodeStored(storage.getItem(STORAGE_KEY)), () => ({}));

const useLocalDrafts = create<{ readonly drafts: LocalDrafts }>(() => ({
  drafts: Object.fromEntries(
    Object.entries(readStored()).map(([key, { reply, newest }]) => [
      key,
      { reply, newest, unsaved: true, saved: [] },
    ]),
  ),
}));

const keyOf = ({ environmentId, mailId }: MailRef) => JSON.stringify([environmentId, mailId]);

const readLocal = (ref: MailRef): LocalMailDraft | undefined =>
  useLocalDrafts.getState().drafts[keyOf(ref)];

const readMail = ({ environmentId, mailId }: MailRef): MailDetail | null =>
  Option.getOrNull(
    AsyncResult.value(
      appAtomRegistry.get(mailboxEnvironment.mail({ environmentId, input: { mailId } })),
    ),
  );

function writeLocal(ref: MailRef, local: LocalMailDraft | null) {
  const key = keyOf(ref);
  const { [key]: _, ...others } = useLocalDrafts.getState().drafts;
  useLocalDrafts.setState({ drafts: local === null ? others : { ...others, [key]: local } });
  const { [key]: stored, ...othersStored } = readStored();
  if (local?.unsaved) {
    const { reply, newest } = local;
    storage.setItem(STORAGE_KEY, encodeStored({ ...othersStored, [key]: { reply, newest } }));
  } else if (stored !== undefined) {
    storage.setItem(STORAGE_KEY, encodeStored(othersStored));
  }
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Set<string>();
const failures = new Map<string, number>();

function saveIn(ref: MailRef, wait: number) {
  const key = keyOf(ref);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => void saveMailDraft(ref), wait),
  );
}

export async function saveMailDraft(ref: MailRef): Promise<void> {
  const key = keyOf(ref);
  clearTimeout(timers.get(key));
  timers.delete(key);
  const local = readLocal(ref);
  if (!local?.unsaved || saving.has(key)) return;
  const mail = readMail(ref);
  if (mail !== null && !localMailDraftStands(local, mail)) {
    writeLocal(ref, null);
    return;
  }
  saving.add(key);
  const save = {
    newest: Math.max(local.newest, newestMailSeq(mail?.messages ?? [])),
    reply: local.reply,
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
  if (result._tag === "Failure") {
    if (isMailGone(squashAtomCommandFailure(result))) return;
    const failed = (failures.get(key) ?? 0) + 1;
    failures.set(key, failed);
    saveIn(ref, Math.min(RETRY_AFTER_MS * 2 ** (failed - 1), RETRY_AT_MOST_MS));
    return;
  }
  failures.delete(key);
  const current = readLocal(ref);
  if (!current?.unsaved) return;
  const next = savedMailDraft(current, save);
  writeLocal(ref, next);
  if (next.unsaved) saveIn(ref, SAVE_AFTER_MS);
}

const isMailGone = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "MailNotFoundError";

export function changeMailDraft(ref: MailRef, change: (reply: MailReply) => MailReply): void {
  writeLocal(ref, editedMailDraft(readLocal(ref), readMail(ref), change));
  saveIn(ref, SAVE_AFTER_MS);
}

export const readMailDraft = (ref: MailRef): MailReply =>
  mailDraftReply(readLocal(ref), readMail(ref));

export function clearSentMailDraft(ref: MailRef, mail: MailDetail, messageId: MailMessageId): void {
  clearTimeout(timers.get(keyOf(ref)));
  writeLocal(ref, sentMailDraft(mail, messageId));
}

export function putBackUndoneMail(
  ref: MailRef,
  undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
): void {
  const mail = readMail(ref);
  const local = readLocal(ref);
  if (mail === null && (local === undefined || isMailReplyEmpty(local.reply))) return;
  writeLocal(ref, undoneMailDraft(local, mail, undone));
  saveIn(ref, SAVE_AFTER_MS);
}

export const useMailDraft = (ref: MailRef, mail: MailDetail): MailReply =>
  mailDraftReply(
    useLocalDrafts(({ drafts }) => drafts[keyOf(ref)]),
    mail,
  );
