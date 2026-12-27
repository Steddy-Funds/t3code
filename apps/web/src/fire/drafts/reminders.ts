import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  FireError,
  type FireRemindDraft,
  type FireRemindInput,
  type MailClosedPage,
  type MailDetail,
  type MailId,
  type MailSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "~/hooks/useSettings";
import { appAtomRegistry, subscribeAtomChanges } from "~/rpc/atomRegistry";
import { mailboxEnvironment, mailboxEnvironmentIdAtom, mailboxStateAtom } from "~/state/mailbox";
import { environmentPresentations } from "~/state/presentation";
import { readEnvironmentScope } from "~/state/session";
import { openFireBox } from "../box";
import type { FireCaptures } from "../outbox/captures";
import { resolveFireEnvironmentId, sendFireRemind } from "../outbox/client";
import type { FireEntries } from "../outbox/store";
import { resolveFireDeviceName } from "./device";
import {
  DRAFT_DELETE_RETENTION_MS,
  eligibleReminderDrafts,
  isDeletedEntryExpired,
  isDraftEntry,
  isDraftWorthKeeping,
} from "./model";
import {
  hasHandledReminderAnswer,
  markProcessedReminderMailRevision,
  readClosedReminderWatermarkAt,
  readProcessedReminderMailRevision,
  recordFireReminderOutcome,
  writeClosedReminderWatermarkAt,
} from "./outcomes";
import {
  formatLocalDay,
  isFireReminderMail,
  msUntilLocalDayRollover,
  nextReminderSlot,
  parseFireReminderQuestionId,
} from "./schedule";

export const FIRE_REMINDER_SYNC_STORAGE_KEY = "t3:fire:reminder-sync";

const MAX_CLOSED_MAIL_PAGES = 50;
const MAX_ANSWER_LOOKBACK_MS = 14 * 24 * 60 * 60_000;
const CLOSED_WATERMARK_OVERLAP_MS = 60_000;
const ORPHAN_EMPTY_DRAFT_AGE_MS = 24 * 60 * 60_000;
const DRAFT_SYNC_DEBOUNCE_MS = 2_000;
const TRANSIENT_RETRY_MS = 60_000;
const isFireError = Schema.is(FireError);

interface StoredSlot {
  readonly environmentId: EnvironmentId;
  readonly device: string;
  readonly day: string;
  readonly at: string;
}

interface StoredReminderSync extends StoredSlot {
  readonly payloadHash: string;
  readonly sentDay?: string;
  readonly pendingSlot?: StoredSlot;
}

function parseSlot(raw: unknown): StoredSlot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const item = raw as Partial<Record<keyof StoredSlot, unknown>>;
  if (
    typeof item.environmentId !== "string" ||
    typeof item.device !== "string" ||
    typeof item.day !== "string" ||
    typeof item.at !== "string"
  ) {
    return undefined;
  }
  return {
    environmentId: item.environmentId as EnvironmentId,
    device: item.device,
    day: item.day,
    at: item.at,
  };
}

function readStoredSync(): StoredReminderSync | null {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(FIRE_REMINDER_SYNC_STORAGE_KEY)
        : null;
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const base = parseSlot(parsed);
    if (!base) return null;
    const item = parsed as Partial<Record<keyof StoredReminderSync, unknown>>;
    if (typeof item.payloadHash !== "string") return null;
    const pendingSlot = parseSlot(item.pendingSlot);
    return {
      ...base,
      payloadHash: item.payloadHash,
      ...(typeof item.sentDay === "string" ? { sentDay: item.sentDay } : {}),
      ...(pendingSlot !== undefined ? { pendingSlot } : {}),
    };
  } catch {
    return null;
  }
}

function writeStoredSync(value: StoredReminderSync | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value === null) localStorage.removeItem(FIRE_REMINDER_SYNC_STORAGE_KEY);
    else localStorage.setItem(FIRE_REMINDER_SYNC_STORAGE_KEY, JSON.stringify(value));
  } catch {
    return;
  }
}

function slotsMatch(left: StoredSlot, right: StoredSlot): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.device === right.device &&
    left.day === right.day &&
    left.at === right.at
  );
}

function reminderPayloadFingerprint(
  environmentId: EnvironmentId,
  device: string,
  day: string,
  at: string,
  drafts: readonly FireRemindDraft[],
): string {
  return JSON.stringify([
    environmentId,
    device,
    day,
    at,
    drafts.map((draft) => [draft.id, draft.rev, draft.pictures, draft.apps.length]),
  ]);
}

function resolveReminderEnvironmentId(): EnvironmentId | null {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const canRemind = (environmentId: EnvironmentId | null): environmentId is EnvironmentId => {
    if (!environmentId) return false;
    const machine = presentations.get(environmentId);
    return (
      machine?.connection.phase === "connected" &&
      machine.serverConfig?.environment.capabilities.fireDesktop === true &&
      readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    );
  };
  const mailboxEnvId = appAtomRegistry.get(mailboxEnvironmentIdAtom);
  if (canRemind(mailboxEnvId)) return mailboxEnvId;
  const fireEnvId = resolveFireEnvironmentId();
  if (canRemind(fireEnvId)) return fireEnvId;
  return null;
}

function classifyRemindError(error: unknown): "no_mailbox" | "transient" | "other" {
  if (isFireError(error) && error.reason === "unavailable") {
    return /no mailbox|not supported/i.test(error.detail) ? "no_mailbox" : "transient";
  }
  if (error instanceof Error) {
    if (/no mailbox|not supported/i.test(error.message)) return "no_mailbox";
    if (/unavailable|network|disconnect|timeout|socket|transport/i.test(error.message)) {
      return "transient";
    }
  }
  return "other";
}

function isUnavailableRemindError(error: unknown): boolean {
  const kind = classifyRemindError(error);
  return kind === "no_mailbox" || kind === "transient";
}

function closedTimeMs(mail: MailSummary): number {
  if (mail.status.state === "closed") {
    const closed = Date.parse(mail.status.closedAt);
    if (Number.isFinite(closed)) return closed;
  }
  return Date.parse(mail.queuedAt ?? mail.sentAt);
}

export interface FireDraftsLifecycleDependencies {
  readonly entries: FireEntries;
  readonly captures: Pick<FireCaptures, "discard">;
  readonly isOpen: (entryId: string) => boolean;
  readonly onError: (error: unknown) => void;
  readonly ready?: Promise<void>;
  readonly isReady?: () => boolean;
  readonly resolveEnvironmentId?: () => EnvironmentId | null;
  readonly resolveDevice?: () => string;
  readonly getReminderAt?: () => string | null;
  readonly sendRemind?: (environmentId: EnvironmentId, input: FireRemindInput) => Promise<void>;
  readonly getMailboxReady?: () => {
    readonly environmentId: EnvironmentId;
    readonly mails: readonly MailSummary[];
    readonly closedRevision: number;
  } | null;
  readonly fetchClosedMails?: (
    environmentId: EnvironmentId,
    cursor?: string,
  ) => Promise<MailClosedPage | null>;
  readonly fetchMail?: (environmentId: EnvironmentId, mailId: MailId) => Promise<MailDetail | null>;
  readonly openDraft?: (entryId: string) => void;
  readonly clock?: () => number;
}

const readClosedMailsCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-command:fire:mailbox-closed",
  tag: WS_METHODS.mailboxClosed,
});

async function defaultFetchClosedMails(
  environmentId: EnvironmentId,
  cursor?: string,
): Promise<MailClosedPage | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    readClosedMailsCommand,
    {
      environmentId,
      input: cursor === undefined ? {} : { cursor },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success") return result.value;
  return null;
}

async function defaultFetchMail(
  environmentId: EnvironmentId,
  mailId: MailId,
): Promise<MailDetail | null> {
  const result = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.readMail,
    { environmentId, input: { mailId } },
    { reportFailure: false },
  );
  if (result._tag === "Success") return result.value;
  return null;
}

function defaultGetMailboxReady() {
  const mailbox = appAtomRegistry.get(mailboxStateAtom);
  if (mailbox.state !== "ready") return null;
  return {
    environmentId: mailbox.environmentId,
    mails: mailbox.view.mails,
    closedRevision: mailbox.view.closedRevision,
  };
}

function defaultIsReady(): boolean {
  return (
    isClientSettingsHydrated() && appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady
  );
}

async function withLock<T>(name: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(name, { signal }, work);
  }
  return work();
}

export async function sweepDraftEntries(options: {
  readonly entries: FireEntries;
  readonly captures: Pick<FireCaptures, "discard">;
  readonly isOpen: (entryId: string) => boolean;
  readonly now: number;
}): Promise<{ readonly nextPurgeAt: number | null }> {
  const { entries, captures, isOpen, now } = options;
  let nextPurgeAt: number | null = null;
  const toPurge: string[] = [];
  const toDiscard: string[] = [];
  for (const row of entries.records()) {
    const { entry } = row;
    if (entry.deletedAt) {
      if (isDeletedEntryExpired(entry, now)) {
        toPurge.push(entry.id);
      } else {
        const deletedMs = Date.parse(entry.deletedAt);
        if (Number.isFinite(deletedMs)) {
          const expiresAt = deletedMs + DRAFT_DELETE_RETENTION_MS;
          nextPurgeAt = nextPurgeAt === null ? expiresAt : Math.min(nextPurgeAt, expiresAt);
        }
      }
      continue;
    }
    if (isDraftEntry(entry, row) && !isOpen(entry.id) && !isDraftWorthKeeping(entry, row)) {
      if (entry.closedAt !== undefined) {
        toDiscard.push(entry.id);
      } else {
        const updatedMs = Date.parse(entry.updatedAt);
        if (Number.isFinite(updatedMs) && now - updatedMs >= ORPHAN_EMPTY_DRAFT_AGE_MS) {
          toDiscard.push(entry.id);
        }
      }
    }
  }
  for (const id of toPurge) {
    await entries.purge(id, captures.discard);
  }
  for (const id of toDiscard) {
    await entries.discard(id, captures.discard);
  }
  return { nextPurgeAt };
}

export async function syncFireRemindersOnce(options: {
  readonly entries: FireEntries;
  readonly environmentId: EnvironmentId | null;
  readonly device: string;
  readonly reminderAt: string | null;
  readonly sendRemind: (environmentId: EnvironmentId, input: FireRemindInput) => Promise<void>;
  readonly alreadySentToday?: boolean;
  readonly now: number;
}): Promise<{ readonly nextWakeAt: number | null }> {
  const { entries, environmentId, device, reminderAt, sendRemind, now } = options;
  if (!environmentId) return { nextWakeAt: null };
  const todayDay = formatLocalDay(new Date(now));
  let stored = readStoredSync();
  const storedWentOutToday =
    stored !== null &&
    stored.device === device &&
    stored.day === todayDay &&
    stored.payloadHash !== "empty" &&
    Date.parse(stored.at) <= now;
  const sentDay =
    options.alreadySentToday || storedWentOutToday || stored?.sentDay === todayDay
      ? todayDay
      : stored?.sentDay;
  if (storedWentOutToday && stored && stored.sentDay !== todayDay) {
    stored = { ...stored, sentDay: todayDay };
    writeStoredSync(stored);
  }

  const slot = nextReminderSlot(now, reminderAt, sentDay === todayDay ? todayDay : null);
  const recordMap = new Map(entries.records().map((row) => [row.entry.id, row] as const));
  const drafts = eligibleReminderDrafts(entries.all(), recordMap);
  let retryAt: number | null = null;
  const combineWake = (a: number | null, b: number | null): number | null =>
    a === null ? b : b === null ? a : Math.min(a, b);

  const safeSend = async (
    targetEnv: EnvironmentId,
    input: FireRemindInput,
  ): Promise<"ok" | "no_mailbox" | "transient"> => {
    try {
      await sendRemind(targetEnv, input);
      return "ok";
    } catch (error) {
      const kind = classifyRemindError(error);
      if (kind === "no_mailbox") return "no_mailbox";
      if (kind === "transient") {
        retryAt = combineWake(retryAt, now + TRANSIENT_RETRY_MS);
        return "transient";
      }
      throw error;
    }
  };

  const targetSlot: StoredSlot | null = slot
    ? { environmentId, device, day: slot.day, at: slot.at }
    : null;

  const withdrawCandidate = async (candidate: StoredSlot): Promise<boolean> => {
    if (Date.parse(candidate.at) <= now) return true;
    const outcome = await safeSend(candidate.environmentId, {
      device: candidate.device,
      day: candidate.day,
      at: candidate.at,
      drafts: [],
    });
    return outcome === "ok" || outcome === "no_mailbox";
  };

  if (
    stored?.pendingSlot &&
    (targetSlot === null || drafts.length === 0 || !slotsMatch(stored.pendingSlot, targetSlot))
  ) {
    const cleared = await withdrawCandidate(stored.pendingSlot);
    if (cleared) {
      const { pendingSlot: _dropped, ...rest } = stored;
      stored = rest;
      writeStoredSync(stored);
    }
  }

  if (
    stored &&
    stored.payloadHash !== "empty" &&
    Date.parse(stored.at) > now &&
    (targetSlot === null || !slotsMatch(stored, targetSlot))
  ) {
    const cleared = await withdrawCandidate(stored);
    if (cleared) {
      stored = {
        ...stored,
        payloadHash: "empty",
        ...(sentDay ? { sentDay } : {}),
      };
      writeStoredSync(stored);
    }
  }

  if (slot === null || targetSlot === null) {
    return { nextWakeAt: retryAt };
  }

  if (drafts.length === 0) {
    const needsWithdraw =
      stored !== null &&
      ((stored.payloadHash !== "empty" && slotsMatch(stored, targetSlot)) ||
        (stored.pendingSlot !== undefined && slotsMatch(stored.pendingSlot, targetSlot)));
    if (needsWithdraw) {
      const outcome = await safeSend(environmentId, {
        device,
        day: slot.day,
        at: slot.at,
        drafts: [],
      });
      if (outcome === "ok" || outcome === "no_mailbox") {
        writeStoredSync({
          environmentId,
          device,
          day: slot.day,
          at: slot.at,
          payloadHash: "empty",
          ...(sentDay ? { sentDay } : {}),
        });
      }
    }
    return { nextWakeAt: combineWake(slot.atMs, retryAt) };
  }

  const payloadHash = reminderPayloadFingerprint(environmentId, device, slot.day, slot.at, drafts);
  if (stored?.payloadHash === payloadHash && !stored.pendingSlot) {
    return { nextWakeAt: combineWake(slot.atMs, retryAt) };
  }

  writeStoredSync({
    environmentId: stored?.environmentId ?? environmentId,
    device: stored?.device ?? device,
    day: stored?.day ?? slot.day,
    at: stored?.at ?? slot.at,
    payloadHash: stored?.payloadHash ?? "empty",
    ...(sentDay ? { sentDay } : {}),
    pendingSlot: targetSlot,
  });

  const outcome = await safeSend(environmentId, {
    device,
    day: slot.day,
    at: slot.at,
    drafts,
  });
  if (outcome === "ok") {
    writeStoredSync({
      environmentId,
      device,
      day: slot.day,
      at: slot.at,
      payloadHash,
      ...(sentDay ? { sentDay } : {}),
    });
  } else if (outcome === "no_mailbox") {
    const latest = readStoredSync();
    if (latest) {
      const { pendingSlot: _dropped, ...rest } = latest;
      writeStoredSync(rest);
    }
  }
  return { nextWakeAt: combineWake(slot.atMs, retryAt) };
}

export async function processFireReminderAnswersOnce(options: {
  readonly entries: FireEntries;
  readonly device: string;
  readonly environmentId: EnvironmentId;
  readonly liveMails: readonly MailSummary[];
  readonly fetchClosedMails: (
    environmentId: EnvironmentId,
    cursor?: string,
  ) => Promise<MailClosedPage | null>;
  readonly fetchMail: (environmentId: EnvironmentId, mailId: MailId) => Promise<MailDetail | null>;
  readonly openDraft: (entryId: string) => void;
  readonly isOpen?: (entryId: string) => boolean;
  readonly now: number;
}): Promise<{
  readonly nextCheckAt: number | null;
  readonly sawTodayReminder: boolean;
  readonly hasDeferredOpenDraft: boolean;
}> {
  const {
    entries,
    device,
    environmentId,
    liveMails,
    fetchClosedMails,
    fetchMail,
    openDraft,
    isOpen = () => false,
    now,
  } = options;
  const todayDay = formatLocalDay(new Date(now));
  const lookbackCutoff = now - MAX_ANSWER_LOOKBACK_MS;
  const watermarkRaw = readClosedReminderWatermarkAt();
  const watermarkMs = watermarkRaw ? Date.parse(watermarkRaw) : Number.NaN;
  const closedCutoff = Number.isFinite(watermarkMs)
    ? Math.max(lookbackCutoff, watermarkMs - CLOSED_WATERMARK_OVERLAP_MS)
    : lookbackCutoff;

  let nextCheckAt: number | null = null;
  let sawTodayReminder = false;
  let hasDeferredOpenDraft = false;

  const candidates = new Map<MailId, MailSummary>();
  const todayCandidates = new Map<MailId, MailSummary>();
  for (const mail of liveMails) {
    if (!isFireReminderMail(mail)) continue;
    const mailTime = Date.parse(mail.queuedAt ?? mail.sentAt);
    if (Number.isFinite(mailTime) && formatLocalDay(new Date(mailTime)) === todayDay) {
      todayCandidates.set(mail.id, mail);
    }
    if (mail.status.state === "held" && mail.status.outcome === "answered") {
      const wake = Date.parse(mail.status.undoUntil) + 250;
      if (Number.isFinite(wake)) {
        nextCheckAt = nextCheckAt === null ? wake : Math.min(nextCheckAt, wake);
      }
      continue;
    }
    if (mail.status.state === "closed" && mail.status.outcome === "answered") {
      candidates.set(mail.id, mail);
    }
  }

  let cursor: string | undefined;
  let newestClosedAt: string | undefined;
  let scanComplete = true;
  for (let pageIndex = 0; pageIndex < MAX_CLOSED_MAIL_PAGES; pageIndex += 1) {
    const page = await fetchClosedMails(environmentId, cursor);
    if (!page) {
      scanComplete = false;
      break;
    }
    if (page.mails.length === 0) break;
    let reachedCutoff = false;
    for (const mail of page.mails) {
      if (newestClosedAt === undefined && mail.status.state === "closed") {
        newestClosedAt = mail.status.closedAt;
      }
      const closedMs = closedTimeMs(mail);
      if (Number.isFinite(closedMs) && closedMs < closedCutoff) {
        reachedCutoff = true;
      }
      if (!isFireReminderMail(mail)) continue;
      const queuedMs = Date.parse(mail.queuedAt ?? mail.sentAt);
      if (Number.isFinite(queuedMs) && formatLocalDay(new Date(queuedMs)) === todayDay) {
        todayCandidates.set(mail.id, mail);
      }
      if (mail.status.state === "closed" && mail.status.outcome === "answered") {
        candidates.set(mail.id, mail);
      }
    }
    if (reachedCutoff || !page.nextCursor) break;
    cursor = page.nextCursor;
    if (pageIndex === MAX_CLOSED_MAIL_PAGES - 1) {
      scanComplete = false;
    }
  }

  const mailBelongsToDevice = (detail: MailDetail): boolean =>
    detail.messages.some(
      (message) =>
        message.by === "agent" &&
        (message.questions?.some((q) => {
          const parsed = parseFireReminderQuestionId(q.id);
          return (
            parsed !== null &&
            (parsed.device === device || entries.record(parsed.draftId) !== undefined)
          );
        }) ??
          false),
    );

  const fetchedDetails = new Map<MailId, MailDetail>();
  for (const mail of todayCandidates.values()) {
    const detail = await fetchMail(environmentId, mail.id);
    if (!detail) continue;
    fetchedDetails.set(mail.id, detail);
    if (mailBelongsToDevice(detail)) {
      sawTodayReminder = true;
    }
  }

  let anyPendingUndo = false;
  for (const mail of candidates.values()) {
    if (readProcessedReminderMailRevision(mail.id) === mail.revision) continue;
    const detail = fetchedDetails.get(mail.id) ?? (await fetchMail(environmentId, mail.id));
    if (!detail) {
      scanComplete = false;
      continue;
    }

    let hasPendingUndo = false;
    let mailDeferred = false;
    for (const message of detail.messages) {
      if (message.by !== "user") continue;
      if (message.undoUntil !== undefined) {
        hasPendingUndo = true;
        anyPendingUndo = true;
        const wake = Date.parse(message.undoUntil) + 250;
        if (Number.isFinite(wake)) {
          nextCheckAt = nextCheckAt === null ? wake : Math.min(nextCheckAt, wake);
        }
        continue;
      }
      for (const [questionId, answer] of Object.entries(message.reply.answers)) {
        const parsed = parseFireReminderQuestionId(questionId);
        if (!parsed) continue;
        const ownedByDevice =
          parsed.device === device || entries.record(parsed.draftId) !== undefined;
        if (!ownedByDevice) continue;
        if (hasHandledReminderAnswer(detail.id, message.id, questionId)) continue;
        const choice = "picked" in answer ? answer.picked[0] : undefined;
        if (!choice) continue;
        if ((choice === "Fire" || choice === "Delete") && isOpen(parsed.draftId)) {
          hasDeferredOpenDraft = true;
          mailDeferred = true;
          continue;
        }
        await entries.refresh(parsed.draftId);
        const at = new Date(now).toISOString();
        if (choice === "Fire") {
          const result = await entries.fireIfRev(parsed.draftId, parsed.rev, at);
          if (result.status === "fired") {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "fired",
              at,
              threadId: result.threadId,
              draftId: parsed.draftId,
            });
          } else if (
            result.status === "edited" ||
            result.status === "already_fired" ||
            result.status === "deleted" ||
            result.status === "gone" ||
            result.status === "no_words"
          ) {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "stale",
              at,
              choice,
              reason: result.status,
            });
          }
        } else if (choice === "Open") {
          const result = entries.checkDraftRev(parsed.draftId, parsed.rev);
          if (result.status === "match") {
            openDraft(parsed.draftId);
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "opened",
              at,
            });
          } else if (
            result.status === "edited" ||
            result.status === "already_fired" ||
            result.status === "deleted" ||
            result.status === "gone" ||
            result.status === "no_words"
          ) {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "stale",
              at,
              choice,
              reason: result.status,
            });
          }
        } else if (choice === "Keep") {
          const result = await entries.keepIfRev(parsed.draftId, parsed.rev);
          if (result.status === "kept") {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "kept",
              at,
            });
          } else if (
            result.status === "edited" ||
            result.status === "already_fired" ||
            result.status === "deleted" ||
            result.status === "gone" ||
            result.status === "no_words"
          ) {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "stale",
              at,
              choice,
              reason: result.status,
            });
          }
        } else if (choice === "Delete") {
          const result = await entries.deleteIfRev(parsed.draftId, parsed.rev);
          if (result.status === "deleted") {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "deleted",
              at,
            });
          } else if (
            result.status === "edited" ||
            result.status === "already_fired" ||
            result.status === "gone" ||
            result.status === "no_words"
          ) {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "stale",
              at,
              choice,
              reason: result.status,
            });
          }
        }
      }
    }

    if (!hasPendingUndo && !mailDeferred) {
      markProcessedReminderMailRevision(detail.id, detail.revision);
    }
  }

  if (scanComplete && !anyPendingUndo && !hasDeferredOpenDraft && newestClosedAt !== undefined) {
    writeClosedReminderWatermarkAt(newestClosedAt);
  }

  return { nextCheckAt, sawTodayReminder, hasDeferredOpenDraft };
}

function mailboxSignature(mailbox: {
  readonly environmentId: EnvironmentId;
  readonly mails: readonly MailSummary[];
  readonly closedRevision: number;
}): string {
  const reminderMeta = mailbox.mails
    .filter(isFireReminderMail)
    .map((mail) => `${mail.id}:${mail.revision}:${mail.status.state}`)
    .sort()
    .join(",");
  return `${mailbox.environmentId}|${mailbox.closedRevision}|${reminderMeta}`;
}

export function startFireDraftsLifecycle(dependencies: FireDraftsLifecycleDependencies) {
  const {
    entries,
    captures,
    isOpen,
    onError,
    ready = Promise.resolve(),
    isReady = defaultIsReady,
    resolveEnvironmentId = resolveReminderEnvironmentId,
    resolveDevice = resolveFireDeviceName,
    getReminderAt = () => getClientSettings().fireReminderAt,
    sendRemind = sendFireRemind,
    getMailboxReady = defaultGetMailboxReady,
    fetchClosedMails = defaultFetchClosedMails,
    fetchMail = defaultFetchMail,
    openDraft = (entryId) => openFireBox({ entryId }),
    clock = () => Date.now(),
  } = dependencies;

  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let outboxReady = false;
  let running = false;
  let pendingRun = false;
  let answersDirty = true;
  let deferredOpenDraft = false;
  let lastMailboxKey = "";
  let sawTodayReminder = false;
  let sawTodayDay = "";
  let timer: number | undefined;
  let debounceTimer: number | undefined;

  function scheduleNext(atMs: number | null) {
    window.clearTimeout(timer);
    if (signal.aborted) return;
    const now = clock();
    const midnightMs = now + msUntilLocalDayRollover(now);
    const target = atMs === null ? midnightMs : Math.min(atMs, midnightMs);
    const delay = Math.max(250, Math.min(target - now, 60 * 60_000));
    timer = window.setTimeout(() => {
      answersDirty = true;
      void runCycle();
    }, delay);
  }

  async function executeCycle() {
    if (signal.aborted || !outboxReady) return;
    const now = clock();
    const todayDay = formatLocalDay(new Date(now));
    if (sawTodayDay !== todayDay) {
      sawTodayDay = todayDay;
      sawTodayReminder = false;
    }

    let nextWakeAt: number | null = null;
    const combineWake = (candidate: number | null) => {
      if (candidate === null) return;
      nextWakeAt = nextWakeAt === null ? candidate : Math.min(nextWakeAt, candidate);
    };

    const swept = await sweepDraftEntries({ entries, captures, isOpen, now });
    combineWake(swept.nextPurgeAt);

    if (!isReady() || signal.aborted) {
      scheduleNext(nextWakeAt);
      return;
    }

    const device = resolveDevice();
    const mailbox = getMailboxReady();
    if (mailbox) {
      const signature = mailboxSignature(mailbox);
      if (answersDirty || signature !== lastMailboxKey) {
        answersDirty = false;
        lastMailboxKey = signature;
        const answered = await withLock("t3-fire:reminder-answers", signal, () =>
          processFireReminderAnswersOnce({
            entries,
            device,
            environmentId: mailbox.environmentId,
            liveMails: mailbox.mails,
            fetchClosedMails,
            fetchMail,
            openDraft,
            isOpen,
            now: clock(),
          }),
        );
        if (answered.sawTodayReminder) sawTodayReminder = true;
        deferredOpenDraft = answered.hasDeferredOpenDraft;
        combineWake(answered.nextCheckAt);
      }
    }

    if (signal.aborted) return;
    try {
      const synced = await withLock("t3-fire:reminder-sync", signal, () =>
        syncFireRemindersOnce({
          entries,
          environmentId: resolveEnvironmentId(),
          device,
          reminderAt: getReminderAt(),
          sendRemind,
          alreadySentToday: sawTodayReminder,
          now: clock(),
        }),
      );
      combineWake(synced.nextWakeAt);
    } catch {
      combineWake(clock() + TRANSIENT_RETRY_MS);
    }
    scheduleNext(nextWakeAt);
  }

  async function runCycle() {
    if (signal.aborted || !outboxReady) return;
    if (running) {
      pendingRun = true;
      return;
    }
    running = true;
    try {
      await executeCycle();
    } catch (error) {
      if (!signal.aborted && !isUnavailableRemindError(error)) {
        const squashed =
          typeof error === "object" && error !== null && "_tag" in error
            ? squashAtomCommandFailure(error as never)
            : error;
        if (!isUnavailableRemindError(squashed)) onError(squashed);
      }
    } finally {
      running = false;
      if (pendingRun && !signal.aborted) {
        pendingRun = false;
        void runCycle();
      }
    }
  }

  const triggerImmediate = (checkAnswers = false) => {
    window.clearTimeout(debounceTimer);
    debounceTimer = undefined;
    if (checkAnswers) answersDirty = true;
    void runCycle();
  };

  const triggerFromEntries = () => {
    const anyOpen = entries.all().some((entry) => isOpen(entry.id));
    if (!anyOpen && deferredOpenDraft) {
      answersDirty = true;
    }
    if (anyOpen) {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined;
        void runCycle();
      }, DRAFT_SYNC_DEBOUNCE_MS);
      return;
    }
    triggerImmediate(false);
  };

  const unsubscribers = [
    entries.subscribe(triggerFromEntries),
    subscribeClientSettings(() => triggerImmediate(false)),
    subscribeClientSettingsHydration(() => triggerImmediate(true)),
    subscribeAtomChanges(environmentPresentations.presentationsAtom, () => triggerImmediate(false)),
    subscribeAtomChanges(mailboxStateAtom, () => triggerImmediate(true)),
  ];
  window.addEventListener("focus", () => triggerImmediate(true), { signal });
  window.addEventListener("online", () => triggerImmediate(true), { signal });
  window.addEventListener("pagehide", () => triggerImmediate(false), { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) triggerImmediate(true);
    },
    { signal },
  );

  void ready
    .then(() => {
      if (signal.aborted) return;
      outboxReady = true;
      triggerImmediate(true);
    })
    .catch(onError);

  return {
    trigger: () => triggerImmediate(true),
    onBoxClosed: () => triggerImmediate(deferredOpenDraft),
    stop() {
      lifecycle.abort();
      window.clearTimeout(timer);
      window.clearTimeout(debounceTimer);
      for (const stop of unsubscribers) stop();
    },
  };
}
