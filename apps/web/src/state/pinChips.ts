import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createPinChipsAtom,
  nextPinSelection,
  type PinChip,
  type PinChipSettings,
  resolvePinSelection,
} from "@t3tools/client-runtime/state/pin-chips";
import type { PinTagSlug } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { revealPinClass } from "../components/sidebar/pinChips.logic";
import { getClientSettingsSnapshot, subscribeClientSettings } from "../hooks/useSettings";
import { useUiStateStore } from "../uiStateStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { providePinClassReveal, pinTagCatalogsAtom } from "./pinTagCatalogs";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentThreadShells } from "./threads";

function externalStoreAtom<T>(
  label: string,
  subscribe: (listener: () => void) => () => void,
  read: () => T,
) {
  return Atom.make((get) => {
    get.addFinalizer(subscribe(() => get.setSelf(read())));
    return read();
  }).pipe(Atom.withLabel(label));
}

// Stores are read through closures, so modules that mock them stay importable.
const backgroundedShelfEnabledAtom = externalStoreAtom(
  "pin-chips:backgrounded-shelf",
  (listener) => subscribeClientSettings(listener),
  () => getClientSettingsSnapshot().sidebarBackgroundedShelfEnabled,
);

const localLastVisitedAtAtom = externalStoreAtom(
  "pin-chips:local-last-visited",
  (listener) => useUiStateStore.subscribe(listener),
  () => useUiStateStore.getState().threadLastVisitedAtById,
);

const pinChipSettingsAtom = Atom.make((get): PinChipSettings => {
  const localLastVisitedAt = get(localLastVisitedAtAtom);
  return {
    catalogs: get(pinTagCatalogsAtom),
    primaryEnvironmentId: get(primaryEnvironmentIdAtom),
    backgroundedShelfEnabled: get(backgroundedShelfEnabledAtom),
    lastVisitedAt: (thread) =>
      resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAt[
          scopedThreadKey({ environmentId: thread.environmentId, threadId: thread.id })
        ],
      ) ?? null,
  };
}).pipe(Atom.withLabel("pin-chips:settings"));

/** The one chip list for this client: the sidebar's chips and the alert coordinator both read it. */
export const pinChipsAtom: Atom.Atom<ReadonlyArray<PinChip>> = createPinChipsAtom({
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  settingsAtom: pinChipSettingsAtom,
});

export function usePinChips(): ReadonlyArray<PinChip> {
  return useAtomValue(pinChipsAtom);
}

export function readPinChips(): ReadonlyArray<PinChip> {
  return appAtomRegistry.get(pinChipsAtom);
}

/** The chips and the classes shown open, derived in render from what this client picked and saw. */
export function usePinChipSelection(): {
  readonly chips: ReadonlyArray<PinChip>;
  readonly shown: ReadonlyArray<PinTagSlug>;
} {
  const chips = usePinChips();
  const picked = useUiStateStore((state) => state.pinChipPicked);
  const seen = useUiStateStore((state) => state.pinChipSeen);
  return { chips, shown: resolvePinSelection(chips, picked, seen) };
}

function readShownPinClasses(chips: ReadonlyArray<PinChip>): ReadonlyArray<PinTagSlug> {
  const { pinChipPicked, pinChipSeen } = useUiStateStore.getState();
  return resolvePinSelection(chips, pinChipPicked, pinChipSeen);
}

/** A chip click: plain switches to the chip like a tab, multi (Cmd, Ctrl or Shift) toggles it. */
export function clickPinChip(slug: PinTagSlug, multi: boolean): void {
  const chips = readPinChips();
  useUiStateStore
    .getState()
    .setPinChipSelection(nextPinSelection(readShownPinClasses(chips), chips, slug, multi));
}

providePinClassReveal((slug) => {
  const picked = revealPinClass(readShownPinClasses(readPinChips()), slug);
  if (picked !== null) useUiStateStore.getState().setPinChipSelection({ picked });
});

export { pinTagCatalogs, pinTagCatalogsAtom } from "./pinTagCatalogs";
