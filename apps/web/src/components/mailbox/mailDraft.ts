import {
  editedMailDraft,
  isMailReplyEmpty,
  localMailDraftStands,
  type LocalMailDraft,
  mailDraftAfterSave,
  mailDraftReply,
  newestMailSeq,
  openMailReply,
  restoredMailDraft,
  savingMailDraft,
  sentMailDraft,
  undoneMailDraft,
} from "@t3tools/client-runtime/state/mailReply";
import {
  answerableMailQuestions,
  isPolicyOnlyReply,
} from "@t3tools/client-runtime/state/mailQuestions";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type MailDetail,
  type MailMessageId,
  mailNeedsAttention,
  mailOpenAsks,
  MailReply,
  mailReplyHasWords,
  type MailReplyKind,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { create } from "zustand";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { mailboxEnvironment } from "~/state/mailbox";

import { isAgentClosed, stillReadingAnswer } from "./mailChat";
import { keptPerMail, mailKey, type MailRef } from "./mailStorage";

export type { MailRef };

type Draft = LocalMailDraft & { readonly kind?: MailReplyKind };
type LocalDrafts = Readonly<Record<string, Draft>>;

const SAVE_AFTER_MS = 800;
const SEND_SAVE_WAIT_MS = 2_000;
const SAVE_TIMEOUT_MS = 30_000;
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

const useLocalDrafts = create<{
  readonly drafts: LocalDrafts;
  readonly externalChanges: Readonly<Record<string, number>>;
}>(() => ({
  drafts: Object.fromEntries(
    Object.entries(keptDrafts.read()).map(([key, stored]) => [key, restoredMailDraft(stored)]),
  ),
  externalChanges: {},
}));

const MAX_OWN_SAVES = 4;

interface OwnSaveAttempt {
  readonly reply: MailReply;
  readonly basedOn: string | null;
}

interface OwnDraftSaves {
  readonly acknowledgedSavedAts: ReadonlyArray<string>;
  readonly unacknowledged: ReadonlyArray<OwnSaveAttempt>;
  readonly clearedFromSavedAt: string | null | undefined;
}

const ownDraftSaves = new Map<string, OwnDraftSaves>();

const EMPTY_OWN_SAVES: OwnDraftSaves = {
  acknowledgedSavedAts: [],
  unacknowledged: [],
  clearedFromSavedAt: undefined,
};

function updateOwnSaves(key: string, update: (current: OwnDraftSaves) => OwnDraftSaves): void {
  const next = update(ownDraftSaves.get(key) ?? EMPTY_OWN_SAVES);
  if (
    next.acknowledgedSavedAts.length === 0 &&
    next.unacknowledged.length === 0 &&
    next.clearedFromSavedAt === undefined
  ) {
    ownDraftSaves.delete(key);
  } else {
    ownDraftSaves.set(key, next);
  }
}

function recordUnacknowledgedSave(key: string, attempt: OwnSaveAttempt): void {
  updateOwnSaves(key, (current) => ({
    ...current,
    unacknowledged: [...current.unacknowledged, attempt].slice(-MAX_OWN_SAVES),
  }));
}

function removeUnacknowledgedSave(key: string, attempt: OwnSaveAttempt): void {
  updateOwnSaves(key, (current) => ({
    ...current,
    unacknowledged: current.unacknowledged.filter((each) => each !== attempt),
  }));
}

function recordOwnSavedAt(key: string, savedAt: string, clearUnacknowledged = false): void {
  updateOwnSaves(key, (current) => ({
    acknowledgedSavedAts: [
      ...current.acknowledgedSavedAts.filter((each) => each !== savedAt),
      savedAt,
    ].slice(-MAX_OWN_SAVES),
    unacknowledged: clearUnacknowledged ? [] : current.unacknowledged,
    clearedFromSavedAt:
      current.clearedFromSavedAt === savedAt ? current.clearedFromSavedAt : undefined,
  }));
}

function recordOwnClearedFrom(
  key: string,
  basedOn: string | null,
  clearUnacknowledged = false,
): void {
  updateOwnSaves(key, (current) => ({
    ...current,
    unacknowledged: clearUnacknowledged ? [] : current.unacknowledged,
    clearedFromSavedAt: basedOn,
  }));
}

function isOwnClearOf(
  own: OwnDraftSaves | undefined,
  baselineSavedAt: string | null,
  clearedFrom: string | null | undefined,
): boolean {
  return (
    clearedFrom !== undefined &&
    clearedFrom !== null &&
    baselineSavedAt !== null &&
    (clearedFrom === baselineSavedAt ||
      (clearedFrom >= baselineSavedAt && own?.acknowledgedSavedAts.includes(clearedFrom) === true))
  );
}

function bumpExternalChange(key: string): void {
  useLocalDrafts.setState((state) => ({
    externalChanges: {
      ...state.externalChanges,
      [key]: (state.externalChanges[key] ?? 0) + 1,
    },
  }));
}

const serverDraftReply = (draft: NonNullable<MailDetail["draft"]>): MailReply =>
  mailDraftReply(undefined, { draft, messages: [] });

const readLocal = (ref: MailRef): Draft | undefined =>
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

function writeLocal(ref: MailRef, local: Draft | null) {
  const key = mailKey(ref);
  const { [key]: _, ...others } = useLocalDrafts.getState().drafts;
  useLocalDrafts.setState({ drafts: local === null ? others : { ...others, [key]: local } });
  keptDrafts.write(key, local === null ? null : keptOf(local));
}

export type MailDraftSaveOutcome =
  | {
      readonly outcome: "saved";
      readonly basedOn: string | null;
      readonly savedAt: string | null;
    }
  | { readonly outcome: "other" };

interface ActiveMailDraftSave {
  readonly promise: Promise<MailDraftSaveOutcome>;
  readonly abandon: () => void;
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Map<string, ActiveMailDraftSave>();
const paused = new Set<string>();
const failures = new Map<string, number>();

export async function awaitInFlightMailDraftSave(
  ref: MailRef,
  maxWaitMs = SEND_SAVE_WAIT_MS,
): Promise<MailDraftSaveOutcome | null> {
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
}

export function pauseMailDraftSaves(refs: ReadonlyArray<MailRef>): () => void {
  const keys = refs.map(mailKey);
  for (const key of keys) {
    paused.add(key);
    clearTimeout(timers.get(key));
    timers.delete(key);
  }
  let resumed = false;
  return () => {
    if (resumed) return;
    resumed = true;
    for (let index = 0; index < refs.length; index += 1) {
      const ref = refs[index]!;
      const key = keys[index]!;
      paused.delete(key);
      if (readLocal(ref)?.unsaved && !saving.has(key) && !timers.has(key)) {
        saveIn(ref, SAVE_AFTER_MS);
      }
    }
  };
}

const takesKind = (ref: MailRef, mail: MailDetail, reply: MailReply) =>
  mail.supportsReplyKind === true &&
  (mail.origin.claimed.origin !== "t3" || mail.origin.arrivedOver.via === "link") &&
  (mail.status.state === "open" ||
    mail.status.state === "delayed" ||
    stillReadingAnswer(ref, mail) ||
    isAgentClosed(mail.status)) &&
  !isPolicyOnlyReply(mail.messages, reply);

function inBundle({ environmentId }: MailRef, mail: MailDetail) {
  const id = mail.bundle?.id;
  if (id === undefined || !mailNeedsAttention(mail)) return false;
  const view = Option.getOrNull(
    AsyncResult.value(appAtomRegistry.get(mailboxEnvironment.mailbox(environmentId))),
  );
  return (
    view?.mails.some(
      (other) => other.id !== mail.id && other.bundle?.id === id && mailNeedsAttention(other),
    ) === true
  );
}

function kindOf(
  ref: MailRef,
  local: Draft | undefined,
  mail: MailDetail,
  reply: MailReply,
  sending: boolean,
  shown?: MailReplyKind,
): MailReplyKind | undefined {
  if (!takesKind(ref, mail, reply) || isMailReplyEmpty(reply)) return undefined;
  if (shown !== undefined) return shown;
  if (
    local?.kind !== undefined &&
    local.newest === newestMailSeq(mail.messages) &&
    localMailDraftStands(local, mail) &&
    Equal.equals(
      openMailReply(
        local.reply,
        answerableMailQuestions(mail, mailOpenAsks(mail.messages).questions),
      ),
      reply,
    )
  )
    return local.kind;
  if (!mailReplyHasWords(reply)) return { is: "answer", by: "t3" };
  return sending ? { is: "chat", by: "t3" } : undefined;
}

export const mailKindAtSend = (
  ref: MailRef,
  mail: MailDetail,
  reply: MailReply,
  shown?: MailReplyKind,
) => kindOf(ref, readLocal(ref), mail, reply, true, shown);

export function restoreMailDraftKind(ref: MailRef, kind: MailReplyKind) {
  const mail = readLoadedMail(ref);
  if (mail === null) return;
  const local = readLocal(ref);
  const draft = editedMailDraft(local, mail, (reply) => reply);
  if (isMailReplyEmpty(draft.reply) || !takesKind(ref, mail, draft.reply)) return;
  const unsaved = local?.unsaved === true && localMailDraftStands(local, mail);
  writeLocal(ref, { ...draft, unsaved, kind });
}

export function useMailDraftKind(ref: MailRef, mail: MailDetail, reply: MailReply) {
  const local = useLocalDrafts(({ drafts }) => drafts[mailKey(ref)]);
  const kind = kindOf(ref, local, mail, reply, false);
  const flip = () => {
    if (kind === undefined) return;
    const draft =
      local && localMailDraftStands(local, mail)
        ? local
        : { ...editedMailDraft(undefined, mail, () => reply), unsaved: false };
    writeLocal(ref, {
      ...draft,
      kind: { is: kind.is === "answer" ? "chat" : "answer", by: "user" },
    });
  };
  return { kind, flip };
}

function saveIn(ref: MailRef, wait: number) {
  const key = mailKey(ref);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => void saveMailDraft(ref), wait),
  );
}

async function runMailDraftSave(
  ref: MailRef,
  key: string,
  local: LocalMailDraft,
  unsavedKindBy: MailReplyKind["by"] | undefined,
  mail: MailDetail | null,
  isAbandoned: () => boolean,
): Promise<MailDraftSaveOutcome> {
  const save = {
    newest: Math.max(local.newest, newestMailSeq(mail?.messages ?? [])),
    reply: local.reply,
    basedOn: local.basedOn,
    ...(mail !== null &&
    takesKind(ref, mail, local.reply) &&
    unsavedKindBy !== "user" &&
    mailReplyHasWords(local.reply) &&
    !inBundle(ref, mail)
      ? { predictKind: true as const }
      : {}),
  };
  const attempt: OwnSaveAttempt = { reply: local.reply, basedOn: save.basedOn };
  recordUnacknowledgedSave(key, attempt);
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.saveDraft,
    {
      environmentId: ref.environmentId,
      input: { mailId: ref.mailId, ...save },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (isAbandoned()) return { outcome: "other" };
  if (result._tag === "Failure" && isMailGone(squashAtomCommandFailure(result))) {
    ownDraftSaves.delete(key);
    writeLocal(ref, null);
    return { outcome: "other" };
  }
  if (result._tag === "Failure" || result.value?.outcome === "already_sent") {
    if (result._tag === "Success") removeUnacknowledgedSave(key, attempt);
    const failed = (failures.get(key) ?? 0) + 1;
    failures.set(key, failed);
    if (!paused.has(key)) {
      saveIn(ref, Math.min(RETRY_AFTER_MS * 2 ** (failed - 1), RETRY_AT_MOST_MS));
    }
    return { outcome: "other" };
  }
  removeUnacknowledgedSave(key, attempt);
  failures.delete(key);
  let settled: MailDraftSaveOutcome = { outcome: "other" };
  if (result.value?.outcome === "saved") {
    if (result.value.draft !== null) {
      recordOwnSavedAt(key, result.value.draft.savedAt, true);
      settled = { outcome: "saved", basedOn: save.basedOn, savedAt: result.value.draft.savedAt };
    } else if (isMailReplyEmpty(save.reply)) {
      recordOwnClearedFrom(key, save.basedOn, true);
      settled = { outcome: "saved", basedOn: save.basedOn, savedAt: null };
    } else {
      const latestDraft = readLoadedMail(ref)?.draft;
      if (latestDraft != null && Equal.equals(save.reply, serverDraftReply(latestDraft))) {
        recordOwnSavedAt(key, latestDraft.savedAt, true);
      }
    }
  }
  const current = readLocal(ref);
  if (result.value?.outcome === "newer_draft" && result.value.draft !== null) {
    const incomingReply = serverDraftReply(result.value.draft);
    const matched = ownDraftSaves
      .get(key)
      ?.unacknowledged.find((each) => Equal.equals(each.reply, incomingReply));
    if (matched !== undefined) {
      removeUnacknowledgedSave(key, matched);
      recordOwnSavedAt(key, result.value.draft.savedAt);
    } else if (current?.saved.some((each) => Equal.equals(each, incomingReply)) === true) {
      recordOwnSavedAt(key, result.value.draft.savedAt);
    } else if (current?.unsaved) {
      bumpExternalChange(key);
    }
  }
  if (!current?.unsaved) return settled;
  const { kind, ...draft } = current;
  const next = mailDraftAfterSave(draft, save, result.value);
  if (kind?.by === "user" && next.reply === current.reply) {
    writeLocal(ref, { ...next, kind });
  } else {
    writeLocal(ref, next);
    const savedAt = result.value?.outcome === "saved" ? result.value.draft?.savedAt : undefined;
    if (save.predictKind && savedAt !== undefined && next.reply === save.reply) {
      void showVerdict(ref, next, savedAt);
    }
  }
  if (next.unsaved && !timers.has(key) && !paused.has(key)) saveIn(ref, 0);
  return settled;
}

async function saveMailDraft(ref: MailRef): Promise<void> {
  const key = mailKey(ref);
  clearTimeout(timers.get(key));
  timers.delete(key);
  const unsaved = readLocal(ref);
  if (!unsaved?.unsaved || saving.has(key) || paused.has(key)) return;
  const mail = readLoadedMail(ref);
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
  const promise = runMailDraftSave(
    ref,
    key,
    local,
    unsaved.kind?.by,
    mail,
    () => abandoned,
  ).finally(() => {
    clearTimeout(timeout);
    if (saving.get(key) === active) saving.delete(key);
  });
  const active: ActiveMailDraftSave = { promise, abandon };
  timeout = setTimeout(() => {
    abandon();
    const current = readLocal(ref);
    if (current?.unsaved && !paused.has(key) && !timers.has(key)) {
      if (current.reply !== local.reply) {
        saveIn(ref, 0);
      } else {
        const failed = (failures.get(key) ?? 0) + 1;
        failures.set(key, failed);
        saveIn(ref, Math.min(RETRY_AFTER_MS * 2 ** (failed - 1), RETRY_AT_MOST_MS));
      }
    }
  }, SAVE_TIMEOUT_MS);
  saving.set(key, active);
  await promise;
}

async function showVerdict(ref: MailRef, draft: LocalMailDraft, savedAt: string) {
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.draftVerdict,
    { environmentId: ref.environmentId, input: { mailId: ref.mailId, savedAt } },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success" && result.value !== null && readLocal(ref) === draft) {
    writeLocal(ref, { ...draft, kind: { is: result.value, by: "t3" } });
  }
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

export function mailDraftBasedOn(
  ref: MailRef,
  mail: MailDetail | null = readLoadedMail(ref),
): string | null {
  const local = readLocal(ref);
  const serverSavedAt = mail?.draft?.savedAt ?? null;
  if (local === undefined || (mail !== null && !localMailDraftStands(local, mail))) {
    return serverSavedAt;
  }
  if (serverSavedAt === null) return local.basedOn;
  if (local.basedOn === null) return serverSavedAt;
  return serverSavedAt > local.basedOn ? serverSavedAt : local.basedOn;
}

export function clearSentMailDraft(ref: MailRef, mail: MailDetail, basedOn?: string | null): void {
  const key = mailKey(ref);
  clearTimeout(timers.get(key));
  timers.delete(key);
  saving.get(key)?.abandon();
  ownDraftSaves.delete(key);
  const sent = sentMailDraft(mail);
  writeLocal(ref, basedOn === undefined ? sent : { ...sent, basedOn });
}

export interface MailDraftOutsideBaseline {
  readonly serverDraft: MailDetail["draft"];
  readonly externalVersion: number;
}

export function captureMailDraftOutsideBaseline(
  ref: MailRef,
  mail: MailDetail | null = readLoadedMail(ref),
): MailDraftOutsideBaseline {
  const key = mailKey(ref);
  const serverDraft = mail?.draft ?? null;
  const own = ownDraftSaves.get(key);
  if (serverDraft !== null && !isOwnClearOf(own, serverDraft.savedAt, own?.clearedFromSavedAt)) {
    updateOwnSaves(key, (current) => ({ ...current, clearedFromSavedAt: undefined }));
  }
  return {
    serverDraft,
    externalVersion: useLocalDrafts.getState().externalChanges[key] ?? 0,
  };
}

export function hasOutsideDraftChange(
  ref: MailRef,
  baseline: MailDraftOutsideBaseline,
  mail: MailDetail | null = readLoadedMail(ref),
  externalVersion = useLocalDrafts.getState().externalChanges[mailKey(ref)] ?? 0,
): boolean {
  const key = mailKey(ref);
  if (externalVersion !== baseline.externalVersion) {
    return true;
  }
  if (mail === null) return false;
  const nextDraft = mail.draft;
  if (Equal.equals(baseline.serverDraft, nextDraft)) return false;
  const own = ownDraftSaves.get(key);
  if (nextDraft === null) {
    const baselineSavedAt = baseline.serverDraft?.savedAt ?? null;
    if (isOwnClearOf(own, baselineSavedAt, own?.clearedFromSavedAt)) {
      return false;
    }
    const matched = own?.unacknowledged.find(
      (each) => isMailReplyEmpty(each.reply) && isOwnClearOf(own, baselineSavedAt, each.basedOn),
    );
    if (matched !== undefined) {
      removeUnacknowledgedSave(key, matched);
      recordOwnClearedFrom(key, matched.basedOn);
      return false;
    }
    return true;
  }
  if (own?.acknowledgedSavedAts.includes(nextDraft.savedAt)) return false;
  const incomingReply = serverDraftReply(nextDraft);
  const matched = own?.unacknowledged.find((each) => Equal.equals(each.reply, incomingReply));
  if (matched !== undefined) {
    removeUnacknowledgedSave(key, matched);
    recordOwnSavedAt(key, nextDraft.savedAt);
    return false;
  }
  return true;
}

export const useExternalMailDraftVersion = (ref: MailRef): number =>
  useLocalDrafts(({ externalChanges }) => externalChanges[mailKey(ref)] ?? 0);

export const useExternalMailDraftVersions = (): Readonly<Record<string, number>> =>
  useLocalDrafts(({ externalChanges }) => externalChanges);

export function putBackUndoneMail(
  ref: MailRef,
  undone: {
    readonly messageId: MailMessageId;
    readonly reply: MailReply;
    readonly replyKind?: MailReplyKind | undefined;
  },
): void {
  const mail = readLoadedMail(ref);
  const local = readLocal(ref);
  if (mail === null && (local === undefined || isMailReplyEmpty(local.reply))) return;
  const restored = undoneMailDraft(local, mail, undone);
  const { action: _, ...reply } = undone.reply;
  writeLocal(
    ref,
    undone.replyKind?.by === "user" && Equal.equals(restored.reply, reply)
      ? { ...restored, kind: undone.replyKind }
      : restored,
  );
  saveIn(ref, SAVE_AFTER_MS);
}

export const useMailDraft = (ref: MailRef, mail: MailDetail): MailReply =>
  mailDraftReply(
    useLocalDrafts(({ drafts }) => drafts[mailKey(ref)]),
    mail,
  );

export const useLocalMailDrafts = (): LocalDrafts => useLocalDrafts(({ drafts }) => drafts);
