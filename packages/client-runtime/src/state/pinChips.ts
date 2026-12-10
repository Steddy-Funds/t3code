import {
  DEFAULT_PIN_TAG,
  type EnvironmentId,
  type PinTagDefinition,
  type PinTagSlug,
  PLAIN_PIN_TAG_DEFINITION,
  pinTagSlugs,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

export interface PinChip<T extends EnvironmentThreadShell = EnvironmentThreadShell> {
  readonly slug: PinTagSlug;
  readonly definition: PinTagDefinition;
  readonly members: ReadonlyArray<T>;
  readonly working: ReadonlyArray<T>;
  readonly snoozed: ReadonlyArray<T>;
  /** Members neither working nor snoozed: waiting on the user. */
  readonly attention: ReadonlyArray<T>;
  /** The count the chip shows, by its definition's `countMode`. */
  readonly shown: number;
  /** Attention members the user has not opened since they began waiting. */
  readonly owed: ReadonlyArray<T>;
  /** One per member, plus one per attention member for what it waits on; a new key is news. */
  readonly entryKeys: ReadonlyArray<string>;
}

export type PinTagCatalogs = ReadonlyMap<EnvironmentId, ReadonlyArray<PinTagDefinition>>;

export interface ResolvePinChipsOptions {
  readonly now: string;
  /** Keys (threadKey) of threads the tag filter hides. */
  readonly hiddenThreadKeys: ReadonlySet<string>;
}

/** Chips in catalog order, the primary environment's first; a slug no catalog defines counts as `pin`. */
function chipDefinitions(
  catalogs: PinTagCatalogs,
  primaryEnvironmentId: EnvironmentId | null,
): ReadonlyMap<PinTagSlug, PinTagDefinition> {
  const ordered = new Map<PinTagSlug, PinTagDefinition>();
  const primary = primaryEnvironmentId === null ? undefined : catalogs.get(primaryEnvironmentId);
  for (const catalog of [primary ?? [], ...catalogs.values()]) {
    for (const definition of catalog) {
      if (!ordered.has(definition.slug)) ordered.set(definition.slug, definition);
    }
  }
  if (!ordered.has(DEFAULT_PIN_TAG)) ordered.set(DEFAULT_PIN_TAG, PLAIN_PIN_TAG_DEFINITION);
  return ordered;
}

function isPinChipMember(thread: EnvironmentThreadShell, hiddenThreadKeys: ReadonlySet<string>) {
  return (
    thread.pinnedAt !== null &&
    thread.settledOverride !== "settled" &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    !hiddenThreadKeys.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id }))
  );
}

function waitingSince(thread: EnvironmentThreadShell): number | null {
  const request = thread.source.pendingRuntimeRequest;
  const candidates = [
    thread.latestRun?.completedAt,
    thread.pendingUserInputAt,
    request === null ? null : DateTime.formatIso(request.createdAt),
  ];
  let latest: number | null = null;
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const ms = Date.parse(candidate);
    if (!Number.isNaN(ms) && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

/** Servers without visit tracking leave `lastVisitedAt` undefined; nothing is owed there. */
function isOwed(thread: EnvironmentThreadShell): boolean {
  if (thread.lastVisitedAt === undefined) return false;
  const since = waitingSince(thread);
  if (since === null) return false;
  if (thread.lastVisitedAt === null) return true;
  const visitedAt = Date.parse(thread.lastVisitedAt);
  return Number.isNaN(visitedAt) || visitedAt < since;
}

function attentionEntryKey(thread: EnvironmentThreadShell, memberKey: string): string | null {
  const waitingOn = thread.source.pendingRuntimeRequest?.id ?? thread.latestRun?.runId ?? null;
  return waitingOn === null ? null : `${memberKey}:${waitingOn}`;
}

function shownCount(chip: Pick<PinChip, "definition" | "members" | "working" | "attention">) {
  switch (chip.definition.countMode) {
    case "attention":
      return chip.attention.length;
    case "working":
      return chip.working.length;
    case "total":
      return chip.members.length;
  }
}

/** One chip per pin class with members, across environments. */
export function resolvePinChips<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  catalogs: PinTagCatalogs,
  primaryEnvironmentId: EnvironmentId | null,
  options: ResolvePinChipsOptions,
): ReadonlyArray<PinChip<T>> {
  const definitions = chipDefinitions(catalogs, primaryEnvironmentId);
  const membersBySlug = new Map<PinTagSlug, T[]>();
  for (const thread of threads) {
    if (!isPinChipMember(thread, options.hiddenThreadKeys)) continue;
    const slugs = pinTagSlugs({ pinnedAt: thread.pinnedAt, tags: thread.source.tags });
    const chipSlugs = new Set(
      slugs.map((slug) => (definitions.has(slug) ? slug : DEFAULT_PIN_TAG)),
    );
    for (const slug of chipSlugs) {
      const members = membersBySlug.get(slug);
      if (members === undefined) membersBySlug.set(slug, [thread]);
      else members.push(thread);
    }
  }

  const chips: PinChip<T>[] = [];
  for (const [slug, definition] of definitions) {
    const members = membersBySlug.get(slug);
    if (members === undefined) continue;
    const working: T[] = [];
    const snoozed: T[] = [];
    const attention: T[] = [];
    const owed: T[] = [];
    const entryKeys: string[] = [];
    for (const thread of members) {
      const memberKey = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
      entryKeys.push(memberKey);
      if (isThreadWorking(thread)) {
        working.push(thread);
      } else if (effectiveSnoozed(thread, { now: options.now })) {
        snoozed.push(thread);
      } else {
        attention.push(thread);
        if (isOwed(thread)) owed.push(thread);
        const waitingKey = attentionEntryKey(thread, memberKey);
        if (waitingKey !== null) entryKeys.push(waitingKey);
      }
    }
    const counted = { definition, members, working, attention };
    chips.push({ slug, ...counted, snoozed, owed, entryKeys, shown: shownCount(counted) });
  }
  return chips;
}

export type PinSeenEntries = Readonly<Record<PinTagSlug, ReadonlyArray<string>>>;

/**
 * The chips shown open: what the user picked (or the first chip when nothing they picked is
 * left), plus each auto-add chip with news since the user last clicked. `[]` stays collapsed.
 */
export function resolvePinSelection(
  chips: ReadonlyArray<Pick<PinChip, "slug" | "definition" | "entryKeys">>,
  picked: ReadonlyArray<PinTagSlug> | null,
  seen: PinSeenEntries,
): ReadonlyArray<PinTagSlug> {
  const active = chips.map((chip) => chip.slug);
  const pickedActive = picked?.filter((slug) => active.includes(slug)) ?? [];
  const base =
    picked === null || (picked.length > 0 && pickedActive.length === 0)
      ? active.slice(0, 1)
      : pickedActive;
  const added = chips
    .filter((chip) => {
      if (!chip.definition.autoAdd) return false;
      const chipSeen = seen[chip.slug] ?? [];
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
