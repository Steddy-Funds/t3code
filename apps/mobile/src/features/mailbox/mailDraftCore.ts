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
  type StoredMailDraft,
  undoneMailDraft,
} from "@t3tools/client-runtime/state/mailReply";
import {
  type MailDetail,
  type MailMessageId,
  MailReply,
  type MailSaveDraftResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { type KeptPerMail, mailKey, type MailRef, mailRefFromKey } from "./mailStorage";

export const StoredMailDraftSchema = Schema.Struct({
  reply: MailReply,
  newest: Schema.Number,
  basedOn: Schema.NullOr(Schema.String),
  base: Schema.optionalKey(MailReply),
});

export type MailDraftSaveResult =
  | { readonly _tag: "Success"; readonly value: MailSaveDraftResult | undefined }
  | { readonly _tag: "Failure"; readonly error: unknown };

export interface MailDraftStoreDeps {
  readonly kept: KeptPerMail<StoredMailDraft>;
  readonly readMail: (ref: MailRef) => MailDetail | null;
  readonly saveDraft: (
    ref: MailRef,
    input: {
      readonly newest: number;
      readonly reply: MailReply;
      readonly basedOn: string | null;
    },
  ) => Promise<MailDraftSaveResult>;
  readonly saveAfterMs?: number;
  readonly retryAfterMs?: number;
  readonly retryAtMostMs?: number;
}

const isMailGone = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "MailNotFoundError";

export function createMailDraftStore(deps: MailDraftStoreDeps) {
  const saveAfterMs = deps.saveAfterMs ?? 800;
  const retryAfterMs = deps.retryAfterMs ?? 5_000;
  const retryAtMostMs = deps.retryAtMostMs ?? 60_000;

  let drafts: Readonly<Record<string, LocalMailDraft>> = {};
  let hydrated = false;
  const awaitingHydrate = new Set<string>();
  const listeners = new Set<() => void>();
  const editors = new Map<string, Set<() => void>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const saving = new Set<string>();
  const failures = new Map<string, number>();

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const readLocal = (ref: MailRef): LocalMailDraft | undefined => drafts[mailKey(ref)];

  const writeLocal = (ref: MailRef, local: LocalMailDraft | null) => {
    const key = mailKey(ref);
    const next: Record<string, LocalMailDraft> = {};
    for (const [entryKey, entryValue] of Object.entries(drafts)) {
      if (entryKey !== key) next[entryKey] = entryValue;
    }
    if (local !== null) next[key] = local;
    drafts = next;
    deps.kept.write(
      key,
      local?.unsaved
        ? {
            reply: local.reply,
            newest: local.newest,
            basedOn: local.basedOn,
            base: local.base,
          }
        : null,
    );
    notify();
  };

  const saveIn = (ref: MailRef, wait: number) => {
    const key = mailKey(ref);
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => void saveMailDraft(ref), wait),
    );
  };

  const flushMailDraftEditors = (ref?: MailRef): void => {
    if (ref !== undefined) {
      for (const flush of Array.from(editors.get(mailKey(ref)) ?? [])) flush();
      return;
    }
    for (const group of Array.from(editors.values())) {
      for (const flush of Array.from(group)) flush();
    }
  };

  const registerMailDraftEditor = (ref: MailRef, flush: () => void): (() => void) => {
    const key = mailKey(ref);
    let group = editors.get(key);
    if (group === undefined) {
      group = new Set();
      editors.set(key, group);
    }
    group.add(flush);
    return () => {
      group.delete(flush);
      if (group.size === 0) editors.delete(key);
    };
  };

  const saveMailDraft = async (ref: MailRef): Promise<void> => {
    flushMailDraftEditors(ref);
    const key = mailKey(ref);
    clearTimeout(timers.get(key));
    timers.delete(key);
    const unsaved = readLocal(ref);
    if (!unsaved?.unsaved || saving.has(key)) return;
    const mail = deps.readMail(ref);
    if (unsaved.restored === true && mail === null) return;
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
    const result = await deps.saveDraft(ref, save);
    saving.delete(key);
    if (result._tag === "Failure" && isMailGone(result.error)) {
      writeLocal(ref, null);
      return;
    }
    if (result._tag === "Failure" || result.value?.outcome === "already_sent") {
      const failed = (failures.get(key) ?? 0) + 1;
      failures.set(key, failed);
      saveIn(ref, Math.min(retryAfterMs * 2 ** (failed - 1), retryAtMostMs));
      return;
    }
    failures.delete(key);
    const current = readLocal(ref);
    if (!current?.unsaved) return;
    const next = mailDraftAfterSave(current, save, result.value);
    writeLocal(ref, next);
    if (next.unsaved) saveIn(ref, saveAfterMs);
  };

  const changeMailDraft = (ref: MailRef, change: (reply: MailReply) => MailReply): void => {
    writeLocal(ref, editedMailDraft(readLocal(ref), deps.readMail(ref), change));
    saveIn(ref, saveAfterMs);
  };

  const resumeMailDraft = (ref: MailRef): void => {
    const key = mailKey(ref);
    if (!hydrated) {
      awaitingHydrate.add(key);
      return;
    }
    if (readLocal(ref)?.restored !== true) return;
    const savedElsewhere = deps.kept.read()[key] === undefined;
    if (savedElsewhere) writeLocal(ref, null);
    else changeMailDraft(ref, (reply) => reply);
  };

  const clearSentMailDraft = (ref: MailRef, mail: MailDetail): void => {
    const key = mailKey(ref);
    clearTimeout(timers.get(key));
    timers.delete(key);
    writeLocal(ref, sentMailDraft(mail));
  };

  const putBackUndoneMail = (
    ref: MailRef,
    undone: { readonly messageId: MailMessageId; readonly reply: MailReply },
  ): void => {
    const mail = deps.readMail(ref);
    const local = readLocal(ref);
    if (mail === null && (local === undefined || isMailReplyEmpty(local.reply))) return;
    writeLocal(ref, undoneMailDraft(local, mail, undone));
    saveIn(ref, saveAfterMs);
  };

  const hydrate = async (): Promise<void> => {
    await deps.kept.ready();
    hydrated = true;
    const stored = deps.kept.read();
    const loaded: Record<string, LocalMailDraft> = {};
    for (const [key, entry] of Object.entries(stored)) {
      if (drafts[key] === undefined) {
        loaded[key] = restoredMailDraft(entry);
      }
    }
    if (Object.keys(loaded).length > 0) {
      drafts = { ...loaded, ...drafts };
      notify();
    }
    for (const key of awaitingHydrate) {
      awaitingHydrate.delete(key);
      const ref = mailRefFromKey(key);
      if (ref !== null && drafts[key]?.restored === true && deps.readMail(ref) !== null) {
        resumeMailDraft(ref);
      }
    }
  };

  const flushAllMailDrafts = (): void => {
    flushMailDraftEditors();
    for (const [key, local] of Object.entries(drafts)) {
      if (!local.unsaved || local.restored === true) continue;
      const ref = mailRefFromKey(key);
      if (ref !== null) void saveMailDraft(ref);
    }
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = (): void => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };

  return {
    hydrate,
    subscribe,
    getLocal: readLocal,
    readMailDraft: (ref: MailRef, mail?: MailDetail | null): MailReply =>
      mailDraftReply(readLocal(ref), mail ?? deps.readMail(ref)),
    changeMailDraft,
    resumeMailDraft,
    saveMailDraft,
    clearSentMailDraft,
    putBackUndoneMail,
    registerMailDraftEditor,
    flushMailDraftEditors,
    flushAllMailDrafts,
    dispose,
  };
}
