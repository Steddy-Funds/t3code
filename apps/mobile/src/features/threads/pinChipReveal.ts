import {
  resolvePinChips,
  resolvePinSelection,
  revealPinClass,
  serverLastVisitedAt,
  type PinSeenEntries,
  type PinTagCatalogs,
} from "@t3tools/client-runtime/state/pin-chips";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_PIN_TAG, effectivePinClass, pinTagOf, type PinTagSlug } from "@t3tools/contracts";

const NO_HIDDEN_THREAD_KEYS: ReadonlySet<string> = new Set();

/**
 * The class a pin lands in: the one sent, else the class an already pinned thread keeps, else
 * plain. A class the thread's node lacks reads as plain, as the chips read it.
 */
export function pinLandingClass(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "pinnedAt" | "source">,
  pinTags: ReadonlyArray<PinTagSlug> | undefined,
  catalogs: PinTagCatalogs,
): PinTagSlug {
  const catalog = catalogs.get(thread.environmentId);
  if (pinTags !== undefined) {
    return (
      effectivePinClass({ pinnedAt: "pinned", tags: pinTags.map(pinTagOf) }, catalog) ??
      DEFAULT_PIN_TAG
    );
  }
  return thread.pinnedAt == null
    ? DEFAULT_PIN_TAG
    : (effectivePinClass({ pinnedAt: thread.pinnedAt, tags: thread.source.tags }, catalog) ??
        DEFAULT_PIN_TAG);
}

/**
 * The chip picks after the user pins into `slug`, so the thread never pins out of sight: what
 * shows now, plus its class. Null when nothing needs writing.
 */
export function revealedPinPicks(input: {
  readonly shells: ReadonlyArray<EnvironmentThreadShell>;
  readonly catalogs: PinTagCatalogs;
  readonly picked: ReadonlyArray<PinTagSlug> | null;
  readonly seen: PinSeenEntries;
  readonly backgroundedShelfEnabled: boolean;
  readonly now: string;
  readonly slug: PinTagSlug;
}): ReadonlyArray<PinTagSlug> | null {
  const chips = resolvePinChips(
    input.shells.filter((thread) => thread.pinnedAt != null && thread.archivedAt === null),
    input.catalogs,
    null,
    {
      now: input.now,
      hiddenThreadKeys: NO_HIDDEN_THREAD_KEYS,
      backgroundedShelfEnabled: input.backgroundedShelfEnabled,
      lastVisitedAt: serverLastVisitedAt,
    },
  );
  const shown = resolvePinSelection(chips, input.picked, input.seen);
  return revealPinClass(input.picked, shown, input.slug);
}
