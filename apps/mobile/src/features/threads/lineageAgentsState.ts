import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { Atom } from "effect/reactivity";

import { environmentThreadShells } from "../../state/threads";
import { tokenBurnRates } from "../../state/tokenBurnRates";
import {
  lineageAgentCounts,
  lineageAgentItems,
  reuseLineageItems,
  type LineageAgentCounts,
  type LineageAgentItem,
  type LineageScope,
} from "./lineageAgents";

const NO_ITEMS: ReadonlyArray<LineageAgentItem> = [];
const NO_COUNTS: LineageAgentCounts = { running: 0, waiting: 0, active: 0, family: 0 };

function lineageItemsFamily(scope: LineageScope) {
  return Atom.family((key: string) => {
    let previous = NO_ITEMS;
    return Atom.make((get) => {
      const tree = get(environmentThreadShells.agentTreeAtom(parseThreadKey(key)));
      previous = reuseLineageItems(
        previous,
        tree === null
          ? NO_ITEMS
          : lineageAgentItems(tree, scope, get(tokenBurnRates.treeRatesAtom)),
      );
      return previous;
    }).pipe(Atom.withLabel(`mobile-lineage-agents:${scope}:${key}`));
  });
}

const itemsFamilies = {
  active: lineageItemsFamily("active"),
  lineage: lineageItemsFamily("lineage"),
};

const countsFamily = Atom.family((key: string) =>
  Atom.make((get): LineageAgentCounts => {
    const tree = get(environmentThreadShells.agentTreeAtom(parseThreadKey(key)));
    return tree === null ? NO_COUNTS : lineageAgentCounts(tree, get(tokenBurnRates.treeRatesAtom));
  }).pipe(Atom.withEquality(Equal.equals), Atom.withLabel(`mobile-lineage-counts:${key}`)),
);

export const NO_LINEAGE_ITEMS_ATOM = Atom.make(NO_ITEMS);

export const lineageAgentItemsAtom = (thread: ScopedThreadRef, scope: LineageScope) =>
  itemsFamilies[scope](threadKey(thread));

export const lineageAgentCountsAtom = (thread: ScopedThreadRef) => countsFamily(threadKey(thread));
