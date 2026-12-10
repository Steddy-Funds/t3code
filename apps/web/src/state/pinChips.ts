import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createPinChipsAtom,
  type PinChip,
  type PinChipSettings,
  type PinTagCatalogs,
} from "@t3tools/client-runtime/state/pin-chips";
import type { EnvironmentId, PinTagDefinition, ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { getClientSettingsSnapshot, subscribeClientSettings } from "../hooks/useSettings";
import { useUiStateStore } from "../uiStateStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentServerConfigsAtom } from "./server";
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

const backgroundedShelfEnabledAtom = externalStoreAtom(
  "pin-chips:backgrounded-shelf",
  subscribeClientSettings,
  () => getClientSettingsSnapshot().sidebarBackgroundedShelfEnabled,
);

const localLastVisitedAtAtom = externalStoreAtom(
  "pin-chips:local-last-visited",
  useUiStateStore.subscribe,
  () => useUiStateStore.getState().threadLastVisitedAtById,
);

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

let previousCatalogs: PinTagCatalogs = new Map();
const pinTagCatalogsAtom = Atom.make((get) => {
  const next = pinTagCatalogs(get(environmentServerConfigsAtom));
  const unchanged =
    next.size === previousCatalogs.size &&
    [...next].every(([environmentId, catalog]) => previousCatalogs.get(environmentId) === catalog);
  if (!unchanged) previousCatalogs = next;
  return previousCatalogs;
}).pipe(Atom.withLabel("pin-chips:catalogs"));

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

export { pinTagCatalogsAtom };

export function usePinChips(): ReadonlyArray<PinChip> {
  return useAtomValue(pinChipsAtom);
}

export function readPinChips(): ReadonlyArray<PinChip> {
  return appAtomRegistry.get(pinChipsAtom);
}
