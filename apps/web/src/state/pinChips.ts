import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createPinChipsAtom,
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

/** Every environment's chips, for alerts; the sidebar reads them through `usePinChips`. */
export const pinChipsAtom: Atom.Atom<ReadonlyArray<PinChip>> = createPinChipsAtom({
  threadShellsAtom: environmentThreadShells.quietThreadShellsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  settingsAtom: pinChipSettingsAtom,
});

const excludedEnvironmentIdsAtom = externalStoreAtom(
  "pin-chips:excluded-environments",
  (listener) => useUiStateStore.subscribe(listener),
  () => useUiStateStore.getState().sidebarExcludedEnvironmentIds,
);

const filteredPinChipsAtom = createPinChipsAtom({
  threadShellsAtom: Atom.make((get) => {
    const excluded = new Set(get(excludedEnvironmentIdsAtom));
    return get(environmentThreadShells.quietThreadShellsAtom).filter(
      (thread) => !excluded.has(thread.environmentId),
    );
  }),
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  settingsAtom: pinChipSettingsAtom,
});

/** The sidebar's chips: alerts cover every machine, the chips only those the list shows. */
const sidebarPinChipsAtom = Atom.make((get) =>
  get(get(excludedEnvironmentIdsAtom).length === 0 ? pinChipsAtom : filteredPinChipsAtom),
);

export function usePinChips(): ReadonlyArray<PinChip> {
  return useAtomValue(sidebarPinChipsAtom);
}

export function readPinChips(): ReadonlyArray<PinChip> {
  return appAtomRegistry.get(pinChipsAtom);
}

let readSidebarShownPinClasses: (() => ReadonlyArray<PinTagSlug>) | null = null;

/** The mounted sidebar's shown set, narrowed to its scope; pin reveals build on it. */
export function provideSidebarShownPinClasses(read: () => ReadonlyArray<PinTagSlug>): () => void {
  readSidebarShownPinClasses = read;
  return () => {
    if (readSidebarShownPinClasses === read) readSidebarShownPinClasses = null;
  };
}

providePinClassReveal((slug) => {
  const { pinChipPicked, pinChipSeen } = useUiStateStore.getState();
  const shown =
    readSidebarShownPinClasses?.() ??
    resolvePinSelection(readPinChips(), pinChipPicked, pinChipSeen);
  const picked = revealPinClass(pinChipPicked, shown, slug);
  if (picked !== null) useUiStateStore.getState().setPinChipSelection({ picked });
});

export { pinTagCatalogs, pinTagCatalogsAtom } from "./pinTagCatalogs";
