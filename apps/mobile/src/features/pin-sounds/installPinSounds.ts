import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { AsyncResult, Atom } from "effect/reactivity";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { isAudioSessionOwned, subscribeAudioSessionOwned } from "../../lib/audioSession";
import { appAtomRegistry } from "../../state/atom-registry";
import { pinTagCatalogsAtom } from "../../state/pinTagCatalogs";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { isBudgetAlertRingingByMail } from "../agent-awareness/budgetAlertMailbox";
import { setThreadsRingingHere } from "../agent-awareness/notificationNavigation";
import { playPinSound, stopPinSounds } from "./pinSoundPlayer";
import { startPinSounds } from "./pinSounds";

const environmentIdsAtom = Atom.make(
  (get) => new Set(enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))),
).pipe(Atom.withLabel("mobile:pin-sounds:environment-ids"));

const preferencesAtom = Atom.make((get) => {
  const preferences = AsyncResult.getOrElse(get(mobilePreferencesAtom), () => null);
  return {
    enabled: preferences?.pinSoundsEnabled === true,
    backgroundedShelfEnabled: preferences?.backgroundedShelfEnabled !== false,
  };
}).pipe(Atom.withLabel("mobile:pin-sounds:preferences"));

export function installPinSounds(): () => void {
  return startPinSounds({
    registry: appAtomRegistry,
    preferencesAtom,
    environmentIdsAtom,
    shellStateAtom: environmentShell.stateValueAtom,
    pinTagCatalogsAtom,
    hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
    pendingSubagentRequestsAtom: environmentThreadShells.pendingSubagentRequestsAtom,
    delegatedUnderParentAtom: environmentThreadShells.delegatedUnderParentAtom,
    inFront: () => AppState.currentState !== "background",
    subscribeInFront: (listener) => {
      // Control Center and the app switcher make iOS "inactive", which changes nothing here.
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active" || state === "background") listener(state === "active");
      });
      return () => subscription.remove();
    },
    canPlay: () => !isAudioSessionOwned(),
    subscribeCanPlay: subscribeAudioSessionOwned,
    play: playPinSound,
    stopSounds: stopPinSounds,
    setThreadsRingingHere,
    budgetAlertRangByMail: isBudgetAlertRingingByMail,
  });
}
