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
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { writeFileAtomically } from "../../lib/atomic-file";
import { appAtomRegistry } from "../../state/atom-registry";
import { mailboxEnvironment } from "./mailboxState";

export interface MailRef {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
}

type LocalDrafts = Readonly<Record<string, LocalMailDraft>>;

const DRAFTS_FILE_NAME = "mailbox-drafts-v1.json";
const SAVE_AFTER_MS = 800;
const RETRY_AFTER_MS = 5_000;
const RETRY_AT_MOST_MS = 60_000;

const StoredDrafts = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Struct({ reply: MailReply, newest: Schema.Number })),
);
type StoredDrafts = typeof StoredDrafts.Type;
const decodeStored = Schema.decodeUnknownOption(StoredDrafts);
const encodeStored = Schema.encodeSync(StoredDrafts);

let drafts: LocalDrafts = {};
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Set<string>();
const failures = new Map<string, number>();
let hydrated = false;
let persisting: Promise<void> = Promise.resolve();

const notify = () => {
  for (const listener of listeners) listener();
};

const subscribeDrafts = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const keyOf = ({ environmentId, mailId }: MailRef) => JSON.stringify([environmentId, mailId]);

const refFromKey = (key: string): MailRef | null => {
  try {
    const parsed = JSON.parse(key) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return { environmentId: parsed[0] as EnvironmentId, mailId: parsed[1] as MailId };
    }
    return null;
  } catch {
    return null;
  }
};

const readLocal = (ref: MailRef): LocalMailDraft | undefined => drafts[keyOf(ref)];

const readMail = ({ environmentId, mailId }: MailRef): MailDetail | null =>
  Option.getOrNull(
    AsyncResult.value(
      appAtomRegistry.get(mailboxEnvironment.mail({ environmentId, input: { mailId } })),
    ),
  );

async function draftsFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, DRAFTS_FILE_NAME);
}

function persistUnsavedDrafts(snapshot: LocalDrafts): void {
  const toStore: Record<string, { readonly reply: MailReply; readonly newest: number }> = {};
  for (const [key, local] of Object.entries(snapshot)) {
    if (local.unsaved) {
      toStore[key] = { reply: local.reply, newest: local.newest };
    }
  }
  const encoded = encodeStored(toStore);
  persisting = persisting
    .catch(() => undefined)
    .then(async () => {
      const file = await draftsFile();
      if (Object.keys(toStore).length === 0) {
        if (file.exists) file.delete();
        return;
      }
      await writeFileAtomically(file, encoded);
    })
    .catch(() => undefined);
}

function writeLocal(ref: MailRef, local: LocalMailDraft | null) {
  const key = keyOf(ref);
  const { [key]: _, ...others } = drafts;
  drafts = local === null ? others : { ...others, [key]: local };
  notify();
  persistUnsavedDrafts(drafts);
}

function saveIn(ref: MailRef, wait: number) {
  const key = keyOf(ref);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => void saveMailDraft(ref), wait),
  );
}

const isMailGone = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "MailNotFoundError";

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

export function flushAllMailDrafts(): void {
  for (const [key, local] of Object.entries(drafts)) {
    if (!local.unsaved) continue;
    const ref = refFromKey(key);
    if (ref !== null) void saveMailDraft(ref);
  }
}

export function installMailDraftPersistence(): () => void {
  if (!hydrated) {
    hydrated = true;
    void draftsFile()
      .then(async (file) => {
        if (!file.exists) return;
        const stored = Option.getOrElse(decodeStored(await file.text()), () => ({}));
        const loaded: Record<string, LocalMailDraft> = {};
        for (const [key, { reply, newest }] of Object.entries(stored)) {
          if (drafts[key] === undefined) {
            loaded[key] = { reply, newest, unsaved: true, saved: [] };
          }
        }
        if (Object.keys(loaded).length > 0) {
          drafts = { ...loaded, ...drafts };
          notify();
          flushAllMailDrafts();
        }
      })
      .catch(() => undefined);
  }
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") flushAllMailDrafts();
  });
  return () => {
    subscription.remove();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
}

export function changeMailDraft(ref: MailRef, change: (reply: MailReply) => MailReply): void {
  writeLocal(ref, editedMailDraft(readLocal(ref), readMail(ref), change));
  saveIn(ref, SAVE_AFTER_MS);
}

export const readMailDraft = (ref: MailRef): MailReply =>
  mailDraftReply(readLocal(ref), readMail(ref));

export function clearSentMailDraft(ref: MailRef, mail: MailDetail, messageId: MailMessageId): void {
  clearTimeout(timers.get(keyOf(ref)));
  timers.delete(keyOf(ref));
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

export function useMailDraft(ref: MailRef, mail: MailDetail): MailReply {
  const key = keyOf(ref);
  const local = useSyncExternalStore(
    subscribeDrafts,
    () => drafts[key],
    () => drafts[key],
  );
  return mailDraftReply(local, mail);
}
