import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  FireError,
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
  readProcessedReminderMailRevision,
  recordFireReminderOutcome,
} from "./outcomes";
import {
  formatLocalDay,
  isFireReminderMail,
  msUntilLocalDayRollover,
  nextReminderSlot,
  parseFireReminderQuestionId,
} from "./schedule";

export const FIRE_REMINDER_SYNC_STORAGE_KEY = "t3:fire:reminder-sync";

const MAX_CLOSED_MAIL_PAGES = 5;
const MAX_ANSWER_LOOKBACK_MS = 14 * 24 * 60 * 60_000;
const isFireError = Schema.is(FireError);

interface StoredReminderSync {
  readonly environmentId: EnvironmentId;
  readonly device: string;
  readonly day: string;
  readonly at: string;
  readonly payloadHash: string;
  readonly sentDay?: string;
}

function readStoredSync(): StoredReminderSync | null {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(FIRE_REMINDER_SYNC_STORAGE_KEY)
        : null;
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const item = parsed as Partial<Record<keyof StoredReminderSync, unknown>>;
    if (
      typeof item.environmentId !== "string" ||
      typeof item.device !== "string" ||
      typeof item.day !== "string" ||
      typeof item.at !== "string" ||
      typeof item.payloadHash !== "string"
    ) {
      return null;
    }
    return {
      environmentId: item.environmentId as EnvironmentId,
      device: item.device,
      day: item.day,
      at: item.at,
      payloadHash: item.payloadHash,
      ...(typeof item.sentDay === "string" ? { sentDay: item.sentDay } : {}),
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

function isUnavailableRemindError(error: unknown): boolean {
  if (isFireError(error) && error.reason === "unavailable") return true;
  if (error instanceof Error && /no mailbox|unavailable|not supported/i.test(error.message)) {
    return true;
  }
  return false;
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
    if (
      isDraftEntry(entry, row) &&
      entry.closedAt !== undefined &&
      !isOpen(entry.id) &&
      !isDraftWorthKeeping(entry, row)
    ) {
      toDiscard.push(entry.id);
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

  const safeSend = async (targetEnv: EnvironmentId, input: FireRemindInput): Promise<boolean> => {
    try {
      await sendRemind(targetEnv, input);
      return true;
    } catch (error) {
      if (isUnavailableRemindError(error)) return false;
      throw error;
    }
  };

  if (
    stored &&
    stored.payloadHash !== "empty" &&
    Date.parse(stored.at) > now &&
    (slot === null ||
      stored.day !== slot.day ||
      stored.device !== device ||
      stored.environmentId !== environmentId)
  ) {
    const withdrew = await safeSend(stored.environmentId, {
      device: stored.device,
      day: stored.day,
      at: stored.at,
      drafts: [],
    });
    if (withdrew) {
      stored = {
        ...stored,
        payloadHash: "empty",
        ...(sentDay ? { sentDay } : {}),
      };
      writeStoredSync(stored);
    }
  }

  if (slot === null) {
    return { nextWakeAt: null };
  }

  if (drafts.length === 0) {
    if (
      stored &&
      stored.environmentId === environmentId &&
      stored.device === device &&
      stored.day === slot.day &&
      stored.payloadHash !== "empty"
    ) {
      const withdrew = await safeSend(environmentId, {
        device,
        day: slot.day,
        at: slot.at,
        drafts: [],
      });
      if (withdrew) {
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
    return { nextWakeAt: slot.atMs };
  }

  const payloadHash = JSON.stringify([environmentId, device, slot.day, slot.at, drafts]);
  if (stored?.payloadHash === payloadHash) {
    return { nextWakeAt: slot.atMs };
  }
  const ok = await safeSend(environmentId, {
    device,
    day: slot.day,
    at: slot.at,
    drafts,
  });
  if (ok) {
    writeStoredSync({
      environmentId,
      device,
      day: slot.day,
      at: slot.at,
      payloadHash,
      ...(sentDay ? { sentDay } : {}),
    });
  }
  return { nextWakeAt: slot.atMs };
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
  readonly now: number;
}): Promise<{ readonly nextCheckAt: number | null; readonly sawTodayReminder: boolean }> {
  const { entries, device, environmentId, liveMails, fetchClosedMails, fetchMail, openDraft, now } =
    options;
  const todayDay = formatLocalDay(new Date(now));
  const lookbackCutoff = now - MAX_ANSWER_LOOKBACK_MS;
  let nextCheckAt: number | null = null;
  let sawTodayReminder = false;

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
  for (let pageIndex = 0; pageIndex < MAX_CLOSED_MAIL_PAGES; pageIndex += 1) {
    const page = await fetchClosedMails(environmentId, cursor);
    if (!page || page.mails.length === 0) break;
    let reachedOld = false;
    for (const mail of page.mails) {
      const mailTime = Date.parse(mail.queuedAt ?? mail.sentAt);
      if (Number.isFinite(mailTime) && mailTime < lookbackCutoff) {
        reachedOld = true;
      }
      if (!isFireReminderMail(mail)) continue;
      if (Number.isFinite(mailTime) && formatLocalDay(new Date(mailTime)) === todayDay) {
        todayCandidates.set(mail.id, mail);
      }
      if (mail.status.state === "closed" && mail.status.outcome === "answered") {
        candidates.set(mail.id, mail);
      }
    }
    if (reachedOld || !page.nextCursor) break;
    cursor = page.nextCursor;
  }

  const mailBelongsToDevice = (detail: MailDetail): boolean =>
    detail.messages.some(
      (message) =>
        message.by === "agent" &&
        (message.questions?.some((q) => parseFireReminderQuestionId(q.id)?.device === device) ??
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

  for (const mail of candidates.values()) {
    if (readProcessedReminderMailRevision(mail.id) === mail.revision) continue;
    const detail = fetchedDetails.get(mail.id) ?? (await fetchMail(environmentId, mail.id));
    if (!detail) continue;

    let hasPendingUndo = false;
    for (const message of detail.messages) {
      if (message.by !== "user") continue;
      if (message.undoUntil !== undefined) {
        hasPendingUndo = true;
        const wake = Date.parse(message.undoUntil) + 250;
        if (Number.isFinite(wake)) {
          nextCheckAt = nextCheckAt === null ? wake : Math.min(nextCheckAt, wake);
        }
        continue;
      }
      for (const [questionId, answer] of Object.entries(message.reply.answers)) {
        const parsed = parseFireReminderQuestionId(questionId);
        if (!parsed || parsed.device !== device) continue;
        if (hasHandledReminderAnswer(detail.id, message.id, questionId)) continue;
        const choice = "picked" in answer ? answer.picked[0] : undefined;
        if (!choice) continue;
        await entries.refresh(parsed.draftId);
        const at = new Date(now).toISOString();
        if (choice === "Fire") {
          const result = await entries.fireIfRev(parsed.draftId, parsed.rev, at);
          if (result.status === "fired") {
            recordFireReminderOutcome(detail.id, message.id, questionId, {
              status: "fired",
              at,
              threadId: result.threadId,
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

    if (!hasPendingUndo && detail.status.state === "closed") {
      markProcessedReminderMailRevision(detail.id, mail.revision);
    }
  }

  return { nextCheckAt, sawTodayReminder };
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
  let timer: number | undefined;

  function scheduleNext(atMs: number | null) {
    window.clearTimeout(timer);
    if (signal.aborted) return;
    const now = clock();
    const midnightMs = now + msUntilLocalDayRollover(now);
    const target = atMs === null ? midnightMs : Math.min(atMs, midnightMs);
    const delay = Math.max(250, Math.min(target - now, 60 * 60_000));
    timer = window.setTimeout(() => void runCycle(), delay);
  }

  async function executeCycle() {
    if (signal.aborted || !outboxReady) return;
    const now = clock();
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
    let sawTodayReminder = false;
    const mailbox = getMailboxReady();
    if (mailbox) {
      const answered = await withLock("t3-fire:reminder-answers", signal, () =>
        processFireReminderAnswersOnce({
          entries,
          device,
          environmentId: mailbox.environmentId,
          liveMails: mailbox.mails,
          fetchClosedMails,
          fetchMail,
          openDraft,
          now: clock(),
        }),
      );
      sawTodayReminder = answered.sawTodayReminder;
      combineWake(answered.nextCheckAt);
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
      combineWake(clock() + 60_000);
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

  const trigger = () => {
    void runCycle();
  };

  const unsubscribers = [
    entries.subscribe(trigger),
    subscribeClientSettings(trigger),
    subscribeClientSettingsHydration(trigger),
    subscribeAtomChanges(environmentPresentations.presentationsAtom, trigger),
    subscribeAtomChanges(mailboxStateAtom, trigger),
  ];
  window.addEventListener("focus", trigger, { signal });
  window.addEventListener("online", trigger, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) trigger();
    },
    { signal },
  );

  void ready
    .then(() => {
      if (signal.aborted) return;
      outboxReady = true;
      trigger();
    })
    .catch(onError);

  return {
    trigger,
    stop() {
      lifecycle.abort();
      window.clearTimeout(timer);
      for (const stop of unsubscribers) stop();
    },
  };
}
