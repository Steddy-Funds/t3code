import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  createPinChipsAtom,
  nextPinSelection,
  type PinChip,
  type PinChipSettings,
  type PinTagCatalogs,
  resolvePinSelection,
} from "@t3tools/client-runtime/state/pin-chips";
import {
  effectivePinClass,
  type EnvironmentId,
  type PinTagDefinition,
  type PinTagSlug,
  type ServerConfig,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import { revealPinClass } from "../components/sidebar/pinChips.logic";
import type { PinTagMenuState } from "../components/threadActionMenu.logic";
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

/** Every pin the user makes shows its class, so the thread never pins out of sight. */
export function revealPinnedClass(slug: PinTagSlug): void {
  const picked = revealPinClass(readShownPinClasses(readPinChips()), slug);
  if (picked !== null) useUiStateStore.getState().setPinChipSelection({ picked });
}

/**
 * "Pin as" for these threads: their node's catalog, with their shared class checked. Undefined
 * when a node lacks pin classes, or the threads' nodes offer different classes.
 */
export function readPinTagMenuState(
  threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly pinnedAt: string | null;
    readonly source: { readonly tags?: ReadonlyArray<string> | undefined };
  }>,
): PinTagMenuState | undefined {
  const catalogs = appAtomRegistry.get(pinTagCatalogsAtom);
  const catalog = threads[0] === undefined ? undefined : catalogs.get(threads[0].environmentId);
  if (catalog === undefined) return undefined;
  const slugsOf = (definitions: ReadonlyArray<PinTagDefinition> | undefined) =>
    definitions?.map((definition) => definition.slug).join("\n");
  if (threads.some((thread) => slugsOf(catalogs.get(thread.environmentId)) !== slugsOf(catalog))) {
    return undefined;
  }
  const classes = new Set(
    threads.map((thread) =>
      effectivePinClass({ pinnedAt: thread.pinnedAt, tags: thread.source.tags }, catalog),
    ),
  );
  const [only] = classes;
  return { options: catalog, current: classes.size === 1 && only !== undefined ? only : null };
}
