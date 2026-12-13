import { pinTagCatalogs, type PinTagCatalogs } from "@t3tools/client-runtime/state/pin-chips";
import { Atom } from "effect/reactivity";

import { environmentServerConfigsAtom } from "./server";

let previousCatalogs: PinTagCatalogs = new Map();

/** Each environment's pin classes; it keeps its identity while no catalog changes. */
export const pinTagCatalogsAtom = Atom.make((get) => {
  const next = pinTagCatalogs(get(environmentServerConfigsAtom));
  const unchanged =
    next.size === previousCatalogs.size &&
    [...next].every(([environmentId, catalog]) => previousCatalogs.get(environmentId) === catalog);
  if (!unchanged) previousCatalogs = next;
  return previousCatalogs;
}).pipe(Atom.withLabel("mobile-pin-tag-catalogs"));
