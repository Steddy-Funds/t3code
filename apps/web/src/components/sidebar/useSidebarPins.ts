import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { nextPinSelection, resolvePinSelection } from "@t3tools/client-runtime/state/pin-chips";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_PIN_TAG, type PinTagSlug } from "@t3tools/contracts";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { provideSidebarShownPinClasses, usePinChips } from "../../state/pinChips";
import { useUiStateStore } from "../../uiStateStore";
import {
  filterPinnedRowsByChips,
  narrowPinChipRows,
  pinClassByThreadKey,
  pinDropTag,
} from "./pinChips.logic";

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/**
 * Pin classes in the thread list: the chips, and the pinned rows they leave shown. Chips hide rows
 * from what is drawn, selected and stepped through; drag planning still needs every pinned thread.
 */
export function useSidebarPins(
  pinnedThreads: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
) {
  const chips = usePinChips();
  const picked = useUiStateStore((store) => store.pinChipPicked);
  const seen = useUiStateStore((store) => store.pinChipSeen);
  const setSelection = useUiStateStore((store) => store.setPinChipSelection);
  const classByKey = pinClassByThreadKey(chips);
  const definitionBySlug = new Map(chips.map((chip) => [chip.slug, chip.definition]));
  const shown = resolvePinSelection(
    narrowPinChipRows(chips, new Set(pinnedThreads.map(threadKeyOf))),
    picked,
    seen,
  );
  const readShown = useStableCallback(() => shown);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lends pin actions this sidebar's scoped shown set while it is mounted
  useEffect(() => provideSidebarShownPinClasses(readShown), [readShown]);
  return {
    chips,
    shown,
    pick: (slug: PinTagSlug, multi: boolean) =>
      setSelection(nextPinSelection(shown, chips, slug, multi)),
    displayedThreads: filterPinnedRowsByChips(
      pinnedThreads,
      threadKeyOf,
      classByKey,
      shown,
      routeThreadKey,
    ),
    /** A classed pin's look; null for a plain pin, which keeps the pin glyph. */
    classOf: (threadKey: string) => {
      const slug = classByKey.get(threadKey);
      return slug === undefined || slug === DEFAULT_PIN_TAG
        ? null
        : (definitionBySlug.get(slug) ?? null);
    },
    dropTag: (drop: {
      readonly alreadyPinned: boolean;
      readonly droppedOrder: ReadonlyArray<string>;
      readonly movedKey: string;
    }) => pinDropTag({ ...drop, shown, classByKey }),
  };
}
