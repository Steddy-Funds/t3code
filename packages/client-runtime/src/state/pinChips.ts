// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The shared chip list is an atom read by web and native clients, outside an Effect runtime.
import {
  DEFAULT_PIN_TAG,
  effectivePinClass,
  type EnvironmentId,
  isBackgroundedThread,
  type PinTagDefinition,
  type PinTagSlug,
  PLAIN_PIN_TAG_DEFINITION,
  type ServerConfig,
} from "@t3tools/contracts";
import { goesOnByItself } from "@t3tools/shared/budgetStop";
import { unseenBudgetAlert } from "@t3tools/shared/threadBudgetAlert";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import { scopedThreadKey } from "../environment/scoped.ts";
import { arrayElementsEqual, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { resolveThreadRequest } from "./threadStatus.ts";

/** Members are `environmentId:threadId` keys (scopedThreadKey), so a chip holds no thread objects. */
export interface PinChip {
  readonly slug: PinTagSlug;
  readonly definition: PinTagDefinition;
  readonly members: ReadonlyArray<string>;
  /**
   * Members that belong under Pinned: not snoozed, not backgrounded while that shelf is on. The
   * list is unscoped (alerts need every member); a sidebar narrows it to the rows it lists before
   * resolvePinSelection.
   */
  readonly rows: ReadonlyArray<string>;
  readonly working: ReadonlyArray<string>;
  readonly snoozed: ReadonlyArray<string>;
  /** Members neither working nor snoozed: waiting on the user. */
  readonly attention: ReadonlyArray<string>;
  /** The count the chip shows, by its definition's `countMode`. */
  readonly shown: number;
  /** Attention members the user has not opened since what they wait on began. */
  readonly owed: ReadonlyArray<string>;
  /** One per member, plus one per unseen item an owed member waits on; a new key is news. */
  readonly entryKeys: ReadonlyArray<string>;
}

/** Each environment's catalog, in the user's environment order. */
export type PinTagCatalogs = ReadonlyMap<EnvironmentId, ReadonlyArray<PinTagDefinition>>;

/** Only servers that honor pin classes have a catalog; elsewhere every pinned thread reads as `pin`. */
export function pinTagCatalogs(
  serverConfigs: ReadonlyMap<EnvironmentId, ServerConfig>,
): PinTagCatalogs {
  const catalogs = new Map<EnvironmentId, ReadonlyArray<PinTagDefinition>>();
  for (const [environmentId, config] of serverConfigs) {
    if (config.environment.capabilities.threadPinTags === true) {
      catalogs.set(environmentId, config.settings.pinTags);
    }
  }
  return catalogs;
}

export interface ResolvePinChipsOptions {
  readonly now: string;
  /** threadKey keys of threads the tag filter hides. */
  readonly hiddenThreadKeys: ReadonlySet<string>;
  readonly backgroundedShelfEnabled: boolean;
  /** When the user last opened the thread, merged with any local mark; null is never. */
  readonly lastVisitedAt: (thread: EnvironmentThreadShell) => string | null;
}

export const serverLastVisitedAt = (thread: EnvironmentThreadShell): string | null =>
  thread.lastVisitedAt ?? null;

/** A chip's look: the primary environment's definition, else the first environment's that has it. */
export function chipDefinition(
  slug: PinTagSlug,
  catalogs: PinTagCatalogs,
  primaryEnvironmentId: EnvironmentId | null,
): PinTagDefinition | null {
  const primary = primaryEnvironmentId === null ? undefined : catalogs.get(primaryEnvironmentId);
  const own = primary?.find((definition) => definition.slug === slug);
  if (own !== undefined) return own;
  for (const catalog of catalogs.values()) {
    const definition = catalog.find((candidate) => candidate.slug === slug);
    if (definition !== undefined) return definition;
  }
  return slug === DEFAULT_PIN_TAG ? PLAIN_PIN_TAG_DEFINITION : null;
}

/** Chip order: the primary environment's catalog, then each other's in environment order. */
function chipOrder(
  catalogs: PinTagCatalogs,
  primaryEnvironmentId: EnvironmentId | null,
): ReadonlyArray<PinTagSlug> {
  const order = new Set<PinTagSlug>();
  const primary = primaryEnvironmentId === null ? undefined : catalogs.get(primaryEnvironmentId);
  for (const catalog of [primary ?? [], ...catalogs.values()]) {
    for (const definition of catalog) order.add(definition.slug);
  }
  order.add(DEFAULT_PIN_TAG);
  return [...order];
}

function isPinChipMember(thread: EnvironmentThreadShell, hiddenThreadKeys: ReadonlySet<string>) {
  return (
    thread.source?.fired === undefined &&
    thread.pinnedAt !== null &&
    thread.settledOverride !== "settled" &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    !hiddenThreadKeys.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))
  );
}

/** Mirrors the sidebar's section rule (resolveSidebarThreadSection) for a pinned, unsettled thread. */
function isPinnedShelfThread(
  thread: EnvironmentThreadShell,
  options: { readonly now: string; readonly backgroundedShelfEnabled: boolean },
): boolean {
  if (options.backgroundedShelfEnabled && isBackgroundedThread(thread.source)) return false;
  return !effectiveSnoozed(thread, { now: options.now });
}

/** Runs that need the user: failed, stopped by a limit, or ending on a plan to accept. */
function runNeedsUser(thread: EnvironmentThreadShell): boolean {
  const run = thread.latestRun;
  if (run === null || run.completedAt === null) return false;
  if (goesOnByItself(thread.source.budgetStop)) return false;
  if (run.status === "interrupted" || run.status === "cancelled") return false;
  return (
    run.status === "failed" ||
    (run.status !== "completed" &&
      (thread.runtime?.lastErrorClass === "usage_limit" ||
        thread.runtime?.usageLimitResetAt != null)) ||
    (thread.interactionMode === "plan" && thread.hasActionableProposedPlan)
  );
}

interface Waiting {
  readonly since: string;
  readonly key: string;
}

/** What the thread waits on the user for, with when it began; a child's request by its own time. */
function waitingOn(thread: EnvironmentThreadShell): ReadonlyArray<Waiting> {
  const waiting: Waiting[] = [];
  const request = thread.source.pendingRuntimeRequest;
  if (request !== null) {
    waiting.push({ since: DateTime.formatIso(request.createdAt), key: request.id });
  }
  const child = thread.pendingSubagentRequest;
  if (child != null) waiting.push({ since: child.createdAt, key: child.id });
  const run = thread.latestRun;
  if (run !== null && run.completedAt !== null && runNeedsUser(thread)) {
    waiting.push({ since: run.completedAt, key: run.runId });
  }
  const alert = unseenBudgetAlert(thread.source);
  if (alert !== null) waiting.push({ since: DateTime.formatIso(alert.at), key: alert.key });
  return waiting;
}

/** One key per item the user has not seen, so one clearing never looks like news. */
function owedEntries(thread: EnvironmentThreadShell, lastVisitedAt: string | null): string[] {
  const visitedAt = lastVisitedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(lastVisitedAt);
  return waitingOn(thread)
    .filter((entry) => {
      const at = Date.parse(entry.since);
      return !Number.isNaN(at) && (Number.isNaN(visitedAt) || at > visitedAt);
    })
    .map((entry) => entry.key);
}

function shownCount(
  definition: PinTagDefinition,
  counts: { readonly members: number; readonly working: number; readonly attention: number },
) {
  switch (definition.countMode) {
    case "attention":
      return counts.attention;
    case "working":
      return counts.working;
    case "total":
      return counts.members;
  }
}

interface ChipBuilder {
  readonly members: string[];
  readonly rows: string[];
  readonly working: string[];
  readonly snoozed: string[];
  readonly attention: string[];
  readonly owed: string[];
  readonly entryKeys: string[];
}

/**
 * One chip per class with members, across environments. A thread's class is read against its
 * own environment's catalog (effectivePinClass); the chip's look comes from chipDefinition.
 */
export function resolvePinChips(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  catalogs: PinTagCatalogs,
  primaryEnvironmentId: EnvironmentId | null,
  options: ResolvePinChipsOptions,
): ReadonlyArray<PinChip> {
  const builders = new Map<PinTagSlug, ChipBuilder>();
  for (const thread of threads) {
    if (!isPinChipMember(thread, options.hiddenThreadKeys)) continue;
    const slug = effectivePinClass(
      { pinnedAt: thread.pinnedAt, tags: thread.source.tags },
      catalogs.get(thread.environmentId),
    );
    if (slug === null) continue;
    let chip = builders.get(slug);
    if (chip === undefined) {
      chip = {
        members: [],
        rows: [],
        working: [],
        snoozed: [],
        attention: [],
        owed: [],
        entryKeys: [],
      };
      builders.set(slug, chip);
    }
    const key = scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id });
    chip.members.push(key);
    chip.entryKeys.push(key);
    if (isPinnedShelfThread(thread, options)) chip.rows.push(key);
    const hasBudgetAlert = unseenBudgetAlert(thread.source) !== null;
    if (isThreadWorking(thread) && !hasBudgetAlert) {
      chip.working.push(key);
    } else if (effectiveSnoozed(thread, { now: options.now })) {
      chip.snoozed.push(key);
    } else if (
      goesOnByItself(thread.source.budgetStop) &&
      resolveThreadRequest(thread) === null &&
      !hasBudgetAlert
    ) {
      chip.working.push(key);
    } else {
      chip.attention.push(key);
      const owed = owedEntries(thread, options.lastVisitedAt(thread));
      if (owed.length > 0) chip.owed.push(key);
      for (const entry of owed) chip.entryKeys.push(`${key}:${entry}`);
    }
  }

  const chips: PinChip[] = [];
  for (const slug of chipOrder(catalogs, primaryEnvironmentId)) {
    const chip = builders.get(slug);
    const definition = chipDefinition(slug, catalogs, primaryEnvironmentId);
    if (chip === undefined || definition === null) continue;
    const shown = shownCount(definition, {
      members: chip.members.length,
      working: chip.working.length,
      attention: chip.attention.length,
    });
    chips.push({ slug, definition, ...chip, shown });
  }
  return chips;
}

function samePinChip(left: PinChip, right: PinChip): boolean {
  return (
    left.slug === right.slug &&
    left.definition === right.definition &&
    left.shown === right.shown &&
    arrayElementsEqual(left.members, right.members) &&
    arrayElementsEqual(left.rows, right.rows) &&
    arrayElementsEqual(left.working, right.working) &&
    arrayElementsEqual(left.snoozed, right.snoozed) &&
    arrayElementsEqual(left.attention, right.attention) &&
    arrayElementsEqual(left.owed, right.owed) &&
    arrayElementsEqual(left.entryKeys, right.entryKeys)
  );
}

/** Whether two chip lists draw the same, so a rebuild can keep the old list. */
export function samePinChips(left: ReadonlyArray<PinChip>, right: ReadonlyArray<PinChip>) {
  return (
    left.length === right.length && left.every((chip, index) => samePinChip(chip, right[index]!))
  );
}

export interface PinChipSettings {
  readonly catalogs: PinTagCatalogs;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly backgroundedShelfEnabled: boolean;
  /** The chip list reads it again only when this settings value changes: make a new one when visit marks do. */
  readonly lastVisitedAt: (thread: EnvironmentThreadShell) => string | null;
}

const MAX_TIMER_DELAY = 2_147_483_647;

function nextSnoozeEnd(threads: ReadonlyArray<EnvironmentThreadShell>, now: number): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const end = Date.parse(thread.snoozedUntil);
    if (end > now && (next === null || end < next)) next = end;
  }
  return next;
}

/**
 * The one shared chip list. A streaming unpinned thread leaves every pinned shell object as it was,
 * so the list is not rebuilt; a rebuild that changes nothing keeps the old list's identity.
 * No shell changes when a snooze ends, so the list rebuilds itself at the next one.
 */
export function createPinChipsAtom(input: {
  readonly threadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly hiddenThreadKeysAtom: Atom.Atom<ReadonlySet<string>>;
  readonly settingsAtom: Atom.Atom<PinChipSettings>;
}): Atom.Atom<ReadonlyArray<PinChip>> {
  let previousPinned: ReadonlyArray<EnvironmentThreadShell> | null = null;
  let previousHidden: ReadonlySet<string> | null = null;
  let previousSettings: PinChipSettings | null = null;
  let previousChips: ReadonlyArray<PinChip> = [];
  // The first snooze end after the last build; the list is stale from then on.
  let staleAt: number | null = null;
  return Atom.make((get) => {
    const settings = get(input.settingsAtom);
    const hiddenThreadKeys = get(input.hiddenThreadKeysAtom);
    const pinned = get(input.threadShellsAtom).filter((thread) => thread.pinnedAt !== null);
    const now = Date.now();
    const snoozeEnd = nextSnoozeEnd(pinned, now);
    if (snoozeEnd !== null) {
      // A longer delay fires at once; the early wake finds the list fresh and re-arms.
      const timer = setTimeout(() => get.refreshSelf(), Math.min(snoozeEnd - now, MAX_TIMER_DELAY));
      get.addFinalizer(() => clearTimeout(timer));
    }
    if (
      previousPinned !== null &&
      settings === previousSettings &&
      hiddenThreadKeys === previousHidden &&
      arrayElementsEqual(pinned, previousPinned) &&
      (staleAt === null || now < staleAt)
    ) {
      return previousChips;
    }
    staleAt = snoozeEnd;
    previousPinned = pinned;
    previousHidden = hiddenThreadKeys;
    previousSettings = settings;
    const next = resolvePinChips(pinned, settings.catalogs, settings.primaryEnvironmentId, {
      now: new Date(now).toISOString(),
      hiddenThreadKeys,
      backgroundedShelfEnabled: settings.backgroundedShelfEnabled,
      lastVisitedAt: settings.lastVisitedAt,
    });
    if (!samePinChips(previousChips, next)) previousChips = next;
    return previousChips;
  }).pipe(Atom.withLabel("pin-chips"));
}

export type PinSeenEntries = Readonly<Record<PinTagSlug, ReadonlyArray<string>>>;

/**
 * The chips shown open: what the user picked (or, when nothing they picked is left, the first
 * chip with rows), plus each auto-add chip with rows and news since the user last clicked.
 * `[]` stays collapsed until something is added. Pass each chip's `rows` narrowed to the rows the
 * caller lists (project scope, threads shown under a parent).
 */
export function resolvePinSelection(
  chips: ReadonlyArray<Pick<PinChip, "slug" | "definition" | "entryKeys" | "rows">>,
  picked: ReadonlyArray<PinTagSlug> | null,
  seen: PinSeenEntries,
): ReadonlyArray<PinTagSlug> {
  const active = chips.map((chip) => chip.slug);
  const pickedActive = picked?.filter((slug) => active.includes(slug)) ?? [];
  const base =
    picked === null || (picked.length > 0 && pickedActive.length === 0)
      ? chips
          .filter((chip) => chip.rows.length > 0)
          .slice(0, 1)
          .map((chip) => chip.slug)
      : pickedActive;
  const added = chips
    .filter((chip) => {
      if (!chip.definition.autoAdd || chip.rows.length === 0) return false;
      const chipSeen = Object.hasOwn(seen, chip.slug) ? seen[chip.slug]! : [];
      return chip.entryKeys.some((key) => !chipSeen.includes(key));
    })
    .map((chip) => chip.slug);
  return active.filter((slug) => base.includes(slug) || added.includes(slug));
}

/** A chip click: plain picks only it (or collapses it when it is the only one open), multi toggles it. */
export function nextPinSelection(
  shown: ReadonlyArray<PinTagSlug>,
  chips: ReadonlyArray<Pick<PinChip, "slug" | "entryKeys">>,
  slug: PinTagSlug,
  multi: boolean,
): { readonly picked: ReadonlyArray<PinTagSlug>; readonly seen: PinSeenEntries } {
  const picked = multi
    ? shown.includes(slug)
      ? shown.filter((shownSlug) => shownSlug !== slug)
      : [...shown, slug]
    : shown.length === 1 && shown[0] === slug
      ? []
      : [slug];
  const seen = Object.fromEntries(chips.map((chip) => [chip.slug, chip.entryKeys]));
  return { picked, seen };
}

/**
 * Chips whose rows are only the pinned rows this sidebar lists (its project scope, and its
 * config-loaded snooze gate), so the default tab and auto-add follow what can be drawn.
 */
export function narrowPinChipRows<C extends Pick<PinChip, "rows">>(
  chips: ReadonlyArray<C>,
  listedKeys: ReadonlySet<string>,
): ReadonlyArray<C> {
  let changed = false;
  const narrowed = chips.map((chip) => {
    const rows = chip.rows.filter((key) => listedKeys.has(key));
    if (rows.length === chip.rows.length) return chip;
    changed = true;
    return { ...chip, rows };
  });
  return changed ? narrowed : chips;
}

/** Each chip member's class, keyed by its scoped thread key. */
export function pinClassByThreadKey(
  chips: ReadonlyArray<Pick<PinChip, "slug" | "members">>,
): ReadonlyMap<string, PinTagSlug> {
  const classes = new Map<string, PinTagSlug>();
  for (const chip of chips) {
    for (const key of chip.members) classes.set(key, chip.slug);
  }
  return classes;
}

/**
 * The pinned rows the shown chips let through, in order. The open thread's row stays, as every
 * collapsed shelf keeps it, and so does a row no chip holds yet (a drop the server has not echoed).
 */
export function filterPinnedRowsByChips<T>(
  rows: ReadonlyArray<T>,
  keyOf: (row: T) => string,
  classByKey: ReadonlyMap<string, PinTagSlug>,
  shown: ReadonlyArray<PinTagSlug>,
  routeKey: string | null,
): ReadonlyArray<T> {
  const filtered = rows.filter((row) => {
    const key = keyOf(row);
    const slug = classByKey.get(key);
    return slug === undefined || shown.includes(slug) || key === routeKey;
  });
  return filtered.length === rows.length ? rows : filtered;
}

/**
 * What the user picked after they pin a thread as `slug`, so it never drops out of sight: the
 * shown set plus the class. Nothing picked yet is fixed too, since the default can move.
 * Null when there is nothing to write.
 */
export function revealPinClass(
  picked: ReadonlyArray<PinTagSlug> | null,
  shown: ReadonlyArray<PinTagSlug>,
  slug: PinTagSlug,
): ReadonlyArray<PinTagSlug> | null {
  if (shown.includes(slug)) return picked === null ? shown : null;
  return [...shown, slug];
}

/** Past 99 the chip shows `99+`; zero shows the icon alone. */
export function pinChipCountLabel(count: number): string | null {
  if (count <= 0) return null;
  return count > 99 ? "99+" : String(count);
}

/** An attention-count chip with someone waiting is the one filled state. */
export function pinChipFilled(chip: Pick<PinChip, "definition" | "shown">): boolean {
  return chip.definition.countMode === "attention" && chip.shown > 0;
}
