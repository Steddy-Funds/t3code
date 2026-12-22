import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/** This device's switch for pin class sounds and reminders. */
export function PinSoundsSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  return (
    <SettingsSection>
      <SettingsSwitchRow
        icon="bell.badge"
        label={gt`Pin sounds on this device`}
        subtitle={gt`Plays each pin class's sound and reminders while T3 Code is open. Silent mode keeps them quiet.`}
        disabled={!AsyncResult.isSuccess(preferences) || preferences.waiting}
        value={AsyncResult.isSuccess(preferences) && preferences.value.pinSoundsEnabled === true}
        onValueChange={(pinSoundsEnabled) => void save({ pinSoundsEnabled })}
      />
    </SettingsSection>
  );
}
