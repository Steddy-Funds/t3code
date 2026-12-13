import { useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../../hooks/useSettings";
import {
  resolveSidebarDetailsVisibility,
  setSidebarDetailsItem,
  SIDEBAR_DETAILS_ITEMS,
} from "../sidebar/sidebarDetailsItems";
import { Button } from "../ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuTrigger,
} from "../ui/menu";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function SidebarDetailsItemsRow() {
  const gt = useGT();

  const searchableSetting = useSearchableSetting();
  const visibility = useClientSettings(resolveSidebarDetailsVisibility);
  const isDefault = SIDEBAR_DETAILS_ITEMS.every((item) => visibility[item.id] === item.defaultOn);
  const enabled = SIDEBAR_DETAILS_ITEMS.filter((item) => visibility[item.id]).length;
  return (
    <SettingsRow
      {...searchableSetting("sidebar-details-items")}
      description={gt`Choose what each sidebar thread card shows. Without the branch, cards fit in two rows. Full agent lineage counts idle agents too.`}
      resetAction={
        isDefault ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset sidebar details to default`}
            onClick={() => updateClientSettings({ sidebarDetailsItems: {} })}
          />
        )
      }
      control={
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                className="w-full justify-between sm:w-40"
                aria-label={gt`Sidebar details: ${{ enabled }} of ${{ length: SIDEBAR_DETAILS_ITEMS.length }} on`}
              />
            }
          >
            {enabled} of {SIDEBAR_DETAILS_ITEMS.length} on
            <ChevronDownIcon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuGroup>
              <MenuGroupLabel>{gt`Show on sidebar cards`}</MenuGroupLabel>
              {SIDEBAR_DETAILS_ITEMS.map((item) => (
                <MenuCheckboxItem
                  key={item.id}
                  checked={visibility[item.id]}
                  onCheckedChange={(checked) =>
                    updateClientSettings({
                      sidebarDetailsItems: setSidebarDetailsItem(
                        getClientSettings(),
                        item.id,
                        checked,
                      ),
                    })
                  }
                >
                  {item.label}
                </MenuCheckboxItem>
              ))}
            </MenuGroup>
          </MenuPopup>
        </Menu>
      }
    />
  );
}
