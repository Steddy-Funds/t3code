import { useAtomValue } from "@effect/atom-react";
import { createPendingThreadOrderHold } from "@t3tools/client-runtime/state/thread-order-hold";
import { mobilePreferencesAtom } from "./preferences";
import { Atom, AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { steadyNavigationThreadShellsAtom } from "./threads";
import { queuedThreadKeysAtom } from "./use-thread-outbox";

export const threadArrangementOpenAtom = Atom.make(false).pipe(Atom.keepAlive);

export const threadDropBusyAtom = Atom.make(false).pipe(Atom.keepAlive);

export const { pendingThreadOrderAtom, getPendingThreadOrder, beginPendingThreadOrder } =
  createPendingThreadOrderHold({
    registry: appAtomRegistry,
    threadsAtom: steadyNavigationThreadShellsAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    queuedThreadKeysAtom,
    label: "mobile:pending-thread-order",
    shelvesAtom: Atom.make((get) => {
      const preferences = get(mobilePreferencesAtom);
      return {
        backgroundedShelfEnabled:
          AsyncResult.isSuccess(preferences) &&
          preferences.value.backgroundedShelfEnabled !== false,
        reviewShelfEnabled:
          AsyncResult.isSuccess(preferences) && preferences.value.reviewShelfEnabled !== false,
      };
    }),
  });

export function usePendingThreadOrder() {
  return useAtomValue(pendingThreadOrderAtom);
}
