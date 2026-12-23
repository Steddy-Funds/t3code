import {
  setSidebarDetailsItem,
  showsFullAgentLineage,
} from "@t3tools/client-runtime/state/thread-shelves";
import { useGT } from "gt-react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function SidebarDetailsItemsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const fullLineage = useClientSettings(showsFullAgentLineage);
  const setFullLineage = (on: boolean) =>
    void updateClientSettings({
      sidebarDetailsItems: setSidebarDetailsItem(getClientSettings(), "agentLineage", on),
    });
  return (
    <SettingsRow
      {...searchableSetting("sidebar-details-items")}
      description={gt`Count idle agents too, instead of only the ones working.`}
      resetAction={
        fullLineage ? (
          <SettingResetButton
            ariaLabel={gt`Reset sidebar details to default`}
            onClick={() => setFullLineage(false)}
          />
        ) : null
      }
      control={
        <Switch
          checked={fullLineage}
          onCheckedChange={setFullLineage}
          aria-label={gt`Full agent lineage`}
        />
      }
    />
  );
}
