import {
  effectivePinClass,
  type EnvironmentId,
  type PinTagDefinition,
  type PinTagSlug,
  type ServerConfig,
} from "@t3tools/contracts";
import type { PinTagCatalogs } from "@t3tools/client-runtime/state/pin-chips";
import { Atom } from "effect/reactivity";

import type { PinTagMenuState } from "../components/threadActionMenu.logic";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "./server";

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
export const pinTagCatalogsAtom = Atom.make((get) => {
  const next = pinTagCatalogs(get(environmentServerConfigsAtom));
  const unchanged =
    next.size === previousCatalogs.size &&
    [...next].every(([environmentId, catalog]) => previousCatalogs.get(environmentId) === catalog);
  if (!unchanged) previousCatalogs = next;
  return previousCatalogs;
}).pipe(Atom.withLabel("pin-chips:catalogs"));

export function readPinTagCatalog(
  environmentId: EnvironmentId,
): ReadonlyArray<PinTagDefinition> | null {
  return appAtomRegistry.get(pinTagCatalogsAtom).get(environmentId) ?? null;
}

let revealPinClass: (slug: PinTagSlug) => void = () => {};

/** The chip list (state/pinChips) says how a pin shows its class; pin actions stay free of it. */
export function providePinClassReveal(reveal: (slug: PinTagSlug) => void): void {
  revealPinClass = reveal;
}

/** Every pin the user makes shows its class, so the thread never pins out of sight. */
export function revealPinnedClass(slug: PinTagSlug): void {
  revealPinClass(slug);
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
    definitions
      ?.map((definition) => definition.slug)
      .toSorted()
      .join("\n");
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
