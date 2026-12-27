import {
  editedMailDraft,
  EMPTY_MAIL_REPLY,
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
  IsoDateTime,
  type MailDetail,
  type MailMessageId,
  MailReply,
  type MailSaveDraftResult,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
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

export interface MailDraftSendState {
  readonly sending: boolean;
  readonly deferDiskLoad: boolean;
}

export type MailDraftSaveOutcome =
  | {
      readonly outcome: "saved";
      readonly basedOn: string | null;
      readonly savedAt: string | null;
    }
  | { readonly outcome: "other" };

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
  readonly sendSaveWaitMs?: number;
  readonly saveTimeoutMs?: number;
  readonly retryAfterMs?: number;
  readonly retryAtMostMs?: number;
}

const isMailGone = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "MailNotFoundError";

const MERGE_SENTINEL_AT = IsoDateTime.make("2026-01-01T00:00:00.000Z");

function mergeStoredIntoLocal(
  current: LocalMailDraft,
  stored: LocalMailDraft,
  mail: MailDetail | null,
): LocalMailDraft {
  const mergeBase = mailDraftReply(undefined, mail);
  const storedOnMail = mailDraftReply(stored, mail);
  const currentOnMail = mailDraftReply(current, mail);
  const reply = mailDraftReply(
    {
      ...current,
      reply: currentOnMail,
      base: mergeBase,
      basedOn: null,
      unsaved: true,
      saved: [],
    },
    { messages: [], draft: { reply: storedOnMail, savedAt: MERGE_SENTINEL_AT } },
  );
  const mailIsNewer =
    mail?.draft != null && (current.basedOn === null || mail.draft.savedAt > current.basedOn);
  return {
    ...current,
    reply,
    newest: Math.max(current.newest, stored.newest),
    basedOn: mailIsNewer ? mail.draft.savedAt : (current.basedOn ?? stored.basedOn),
    base: mailIsNewer ? mergeBase : current.basedOn !== null ? current.base : stored.base,
    unsaved: true,
  };
}

function unseenBeforeSend(draft: MailReply, sentReplies: ReadonlyArray<MailReply>): MailReply {
  const text = sentReplies.some((sent) => sent.text.trim() === draft.text.trim()) ? "" : draft.text;
  const answers = Object.fromEntries(
    Object.entries(draft.answers).filter(([id]) => !sentReplies.some((sent) => id in sent.answers)),
  );
  const comments = draft.comments.filter(
    ({ id }) => !sentReplies.some((sent) => sent.comments.some((comment) => comment.id === id)),
  );
  const files = draft.files.filter(
    ({ name }) => !sentReplies.some((sent) => sent.files.some((file) => file.name === name)),
  );
  return { text, answers, comments, files };
}

export function createMailDraftStore(deps: MailDraftStoreDeps) {
  const saveAfterMs = deps.saveAfterMs ?? 800;
  const sendSaveWaitMs = deps.sendSaveWaitMs ?? 2_000;
  const saveTimeoutMs = deps.saveTimeoutMs ?? 30_000;
  const retryAfterMs = deps.retryAfterMs ?? 5_000;
  const retryAtMostMs = deps.retryAtMostMs ?? 60_000;

  interface ActiveMailDraftSave {
    readonly promise: Promise<MailDraftSaveOutcome>;
    readonly abandon: () => void;
  }

  let drafts: Readonly<Record<string, LocalMailDraft>> = {};
  let hydrated = false;
  let loadedFromKept = false;
  const awaitingHydrate = new Set<string>();
  const sentBeforeLoad = new Map<string, Array<MailReply>>();
  const sendingDrafts = new Set<string>();
  const deferredDiskLoads = new Set<string>();
  const deferredLoaded = new Map<string, StoredMailDraft>();
  const listeners = new Set<() => void>();
  const editors = new Map<string, Set<() => void>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const saving = new Map<string, ActiveMailDraftSave>();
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
    if (!deferredLoaded.has(key)) {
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
    }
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

  const runMailDraftSave = async (
    ref: MailRef,
    key: string,
    local: LocalMailDraft,
    mail: MailDetail | null,
    isAbandoned: () => boolean,
  ): Promise<MailDraftSaveOutcome> => {
    const save = {
      newest: Math.max(local.newest, newestMailSeq(mail?.messages ?? [])),
      reply: local.reply,
      basedOn: local.basedOn,
    };
    const result = await deps.saveDraft(ref, save);
    if (isAbandoned()) return { outcome: "other" };
    if (result._tag === "Failure" && isMailGone(result.error)) {
      writeLocal(ref, null);
      return { outcome: "other" };
    }
    if (result._tag === "Failure" || result.value?.outcome === "already_sent") {
      const failed = (failures.get(key) ?? 0) + 1;
      failures.set(key, failed);
      if (!sendingDrafts.has(key)) {
        saveIn(ref, Math.min(retryAfterMs * 2 ** (failed - 1), retryAtMostMs));
      }
      return { outcome: "other" };
    }
    failures.delete(key);
    let settled: MailDraftSaveOutcome = { outcome: "other" };
    if (result.value?.outcome === "saved") {
      if (result.value.draft !== null) {
        settled = { outcome: "saved", basedOn: save.basedOn, savedAt: result.value.draft.savedAt };
      } else if (isMailReplyEmpty(save.reply)) {
        settled = { outcome: "saved", basedOn: save.basedOn, savedAt: null };
      }
    }
    const current = readLocal(ref);
    if (!current?.unsaved) return settled;
    const next = mailDraftAfterSave(current, save, result.value);
    writeLocal(ref, next);
    if (next.unsaved && !sendingDrafts.has(key)) saveIn(ref, saveAfterMs);
    return settled;
  };

  const saveMailDraft = async (ref: MailRef): Promise<void> => {
    flushMailDraftEditors(ref);
    const key = mailKey(ref);
    clearTimeout(timers.get(key));
    timers.delete(key);
    const unsaved = readLocal(ref);
    if (!unsaved?.unsaved || saving.has(key) || sendingDrafts.has(key)) return;
    const mail = deps.readMail(ref);
    if (unsaved.restored === true && mail === null) return;
    if (mail !== null && !localMailDraftStands(unsaved, mail)) {
      writeLocal(ref, null);
      return;
    }
    const local = savingMailDraft(unsaved);
    writeLocal(ref, local);
    let abandoned = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const abandon = () => {
      if (abandoned) return;
      abandoned = true;
      clearTimeout(timeout);
      if (saving.get(key) === active) saving.delete(key);
    };
    const promise = runMailDraftSave(ref, key, local, mail, () => abandoned).finally(() => {
      clearTimeout(timeout);
      if (saving.get(key) === active) saving.delete(key);
    });
    const active: ActiveMailDraftSave = { promise, abandon };
    timeout = setTimeout(() => {
      abandon();
      const current = readLocal(ref);
      if (current?.unsaved && !sendingDrafts.has(key) && !timers.has(key)) {
        if (current.reply !== local.reply) {
          saveIn(ref, saveAfterMs);
        } else {
          const failed = (failures.get(key) ?? 0) + 1;
          failures.set(key, failed);
          saveIn(ref, Math.min(retryAfterMs * 2 ** (failed - 1), retryAtMostMs));
        }
      }
    }, saveTimeoutMs);
    saving.set(key, active);
    await promise;
  };

  const awaitInFlightMailDraftSave = async (
    ref: MailRef,
    maxWaitMs = sendSaveWaitMs,
  ): Promise<MailDraftSaveOutcome | null> => {
    const active = saving.get(mailKey(ref));
    if (active === undefined) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const result = await Promise.race([
        active.promise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, maxWaitMs);
        }),
      ]);
      if (timedOut) active.abandon();
      return result;
    } finally {
      clearTimeout(timer);
    }
  };

  const mailDraftBasedOn = (
    ref: MailRef,
    mail: MailDetail | null = deps.readMail(ref),
  ): string | null => {
    const local = readLocal(ref);
    const serverSavedAt = mail?.draft?.savedAt ?? null;
    if (local === undefined || (mail !== null && !localMailDraftStands(local, mail))) {
      return serverSavedAt;
    }
    if (serverSavedAt === null) return local.basedOn;
    if (local.basedOn === null) return serverSavedAt;
    return serverSavedAt > local.basedOn ? serverSavedAt : local.basedOn;
  };

  const changeMailDraft = (ref: MailRef, change: (reply: MailReply) => MailReply): boolean => {
    let applied = false;
    const next = editedMailDraft(readLocal(ref), deps.readMail(ref), (reply) => {
      const updated = change(reply);
      applied = updated !== reply;
      return updated;
    });
    if (!applied) return false;
    writeLocal(ref, next);
    saveIn(ref, saveAfterMs);
    return true;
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
    else {
      writeLocal(
        ref,
        editedMailDraft(readLocal(ref), deps.readMail(ref), (reply) => reply),
      );
      saveIn(ref, saveAfterMs);
    }
  };

  const clearSentMailDraft = (
    ref: MailRef,
    mail: MailDetail,
    sentReply?: MailReply,
    basedOn?: string | null,
  ): void => {
    const key = mailKey(ref);
    clearTimeout(timers.get(key));
    timers.delete(key);
    saving.get(key)?.abandon();
    const sentBase = sentMailDraft(mail);
    const sent = basedOn === undefined ? sentBase : { ...sentBase, basedOn };
    const deferred = deferredLoaded.get(key);
    if (deferred !== undefined) {
      deferredLoaded.delete(key);
      const sentReplies = [...(sentBeforeLoad.get(key) ?? []), sentReply ?? EMPTY_MAIL_REPLY];
      sentBeforeLoad.delete(key);
      const restored = restoredMailDraft(deferred);
      const unseen = unseenBeforeSend(restored.reply, sentReplies);
      if (
        !isMailReplyEmpty(unseen) &&
        localMailDraftStands(
          { ...restored, reply: unseen, base: EMPTY_MAIL_REPLY, basedOn: null },
          mail,
        )
      ) {
        writeLocal(ref, {
          reply: unseen,
          newest: Math.max(sent.newest, restored.newest),
          unsaved: true,
          basedOn: sent.basedOn,
          base: EMPTY_MAIL_REPLY,
          saved: [],
          undone: [],
        });
        saveIn(ref, saveAfterMs);
      } else {
        writeLocal(ref, sent);
      }
      return;
    }
    if (!deps.kept.isLoaded()) {
      const previous = sentBeforeLoad.get(key) ?? [];
      previous.push(sentReply ?? EMPTY_MAIL_REPLY);
      sentBeforeLoad.set(key, previous);
    }
    writeLocal(ref, sent);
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

  const resumeAwaiting = (): void => {
    for (const key of Array.from(awaitingHydrate)) {
      awaitingHydrate.delete(key);
      const ref = mailRefFromKey(key);
      if (ref !== null && drafts[key]?.restored === true && deps.readMail(ref) !== null) {
        resumeMailDraft(ref);
      }
    }
  };

  const applyStoredEntry = (
    key: string,
    entry: StoredMailDraft,
  ):
    | { readonly kind: "restored"; readonly draft: LocalMailDraft }
    | { readonly kind: "merged" }
    | { readonly kind: "ignored" } => {
    const current = drafts[key];
    if (current === undefined) {
      return { kind: "restored", draft: restoredMailDraft(entry) };
    }
    const sentWhileUnloaded = sentBeforeLoad.get(key);
    sentBeforeLoad.delete(key);
    const ref = mailRefFromKey(key);
    if (ref === null) return { kind: "ignored" };
    let restored = restoredMailDraft(entry);
    const mail = deps.readMail(ref);
    if (sentWhileUnloaded !== undefined) {
      const unseen = unseenBeforeSend(restored.reply, sentWhileUnloaded);
      if (isMailReplyEmpty(unseen)) return { kind: "ignored" };
      restored = {
        ...restored,
        reply: unseen,
        base: EMPTY_MAIL_REPLY,
        basedOn: null,
      };
    }
    if (mail !== null && !localMailDraftStands(restored, mail)) return { kind: "ignored" };
    const merged = mergeStoredIntoLocal(
      current,
      restored,
      sentWhileUnloaded !== undefined ? null : mail,
    );
    if (
      !Equal.equals(merged.reply, current.reply) ||
      merged.basedOn !== current.basedOn ||
      merged.newest !== current.newest
    ) {
      writeLocal(ref, merged);
      saveIn(ref, saveAfterMs);
      return { kind: "merged" };
    }
    return { kind: "ignored" };
  };

  const setSendState = (ref: MailRef, state: MailDraftSendState): void => {
    const key = mailKey(ref);
    if (state.sending) {
      sendingDrafts.add(key);
      clearTimeout(timers.get(key));
      timers.delete(key);
    } else {
      sendingDrafts.delete(key);
    }

    if (state.deferDiskLoad) {
      deferredDiskLoads.add(key);
    } else {
      deferredDiskLoads.delete(key);
      const deferred = deferredLoaded.get(key);
      if (deferred !== undefined) {
        deferredLoaded.delete(key);
        const outcome = applyStoredEntry(key, deferred);
        if (outcome.kind === "restored") {
          drafts = { ...drafts, [key]: outcome.draft };
          notify();
          if (hydrated && deps.readMail(ref) !== null) resumeMailDraft(ref);
          return;
        }
        if (outcome.kind === "ignored") {
          const local = drafts[key];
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
        }
      }
    }

    if (
      !state.sending &&
      drafts[key]?.unsaved &&
      drafts[key]?.restored !== true &&
      !timers.has(key) &&
      !saving.has(key)
    ) {
      saveIn(ref, saveAfterMs);
    }
  };

  const reconcileLoaded = (stored: Readonly<Record<string, StoredMailDraft>>): void => {
    loadedFromKept = true;
    const loaded: Record<string, LocalMailDraft> = {};
    for (const [key, entry] of Object.entries(stored)) {
      if (deferredDiskLoads.has(key)) {
        deferredLoaded.set(key, entry);
        deps.kept.write(key, entry);
        continue;
      }
      const outcome = applyStoredEntry(key, entry);
      if (outcome.kind === "restored") loaded[key] = outcome.draft;
    }
    for (const key of Array.from(sentBeforeLoad.keys())) {
      if (!deferredDiskLoads.has(key)) sentBeforeLoad.delete(key);
    }
    if (Object.keys(loaded).length > 0) {
      drafts = { ...loaded, ...drafts };
      notify();
    }
    if (hydrated) resumeAwaiting();
  };

  const unsubscribeLoaded = deps.kept.onLoaded(reconcileLoaded);

  const hydrate = async (): Promise<void> => {
    await deps.kept.ready();
    hydrated = true;
    if (!loadedFromKept && deps.kept.isLoaded()) reconcileLoaded(deps.kept.read());
    resumeAwaiting();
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
    unsubscribeLoaded();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const active of saving.values()) active.abandon();
    saving.clear();
  };

  return {
    hydrate,
    subscribe,
    getLocal: readLocal,
    getAllLocals: () => drafts,
    readMailDraft: (ref: MailRef, mail?: MailDetail | null): MailReply =>
      mailDraftReply(readLocal(ref), mail ?? deps.readMail(ref)),
    changeMailDraft,
    resumeMailDraft,
    saveMailDraft,
    awaitInFlightMailDraftSave,
    mailDraftBasedOn,
    clearSentMailDraft,
    setSendState,
    putBackUndoneMail,
    registerMailDraftEditor,
    flushMailDraftEditors,
    flushAllMailDrafts,
    dispose,
  };
}
