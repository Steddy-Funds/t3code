import { useAtomValue } from "@effect/atom-react";
import {
  resolveSidebarDetailsVisibility,
  setSidebarDetailsItem,
  type PullRequestShelfFilter,
  type WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import type { PinSeenEntries } from "@t3tools/client-runtime/state/pin-chips";
import type { PinTagSlug } from "@t3tools/contracts";
import { toggleThreadGroupCollapse } from "@t3tools/client-runtime/state/thread-groups";
import type {
  ThreadListGroupHeading,
  ThreadListSection,
} from "@t3tools/client-runtime/state/thread-list";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";

type ThreadListShelf = Exclude<ThreadListSection, "pinned" | "active">;

const NO_PIN_CHIP_SEEN: PinSeenEntries = {};

export function useThreadListShelfPreferences() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const loaded = AsyncResult.isSuccess(preferencesResult);
  const value = loaded ? preferencesResult.value : undefined;

  const reviewShelfEnabled = loaded && value?.reviewShelfEnabled !== false;
  const workingShelfEnabled = loaded && value?.workingShelfEnabled !== false;
  const backgroundedShelfEnabled = loaded && value?.backgroundedShelfEnabled !== false;
  const snoozeReasonPromptEnabled = loaded && value?.snoozeReasonPromptEnabled !== false;

  // Review starts expanded like desktop; the rest start collapsed so the inbox stays focused.
  const reviewShelfExpanded = loaded && value?.threadListReviewShelfExpanded !== false;
  const workingShelfExpanded = loaded && value?.threadListWorkingShelfExpanded === true;
  const snoozedShelfExpanded = loaded && value?.threadListSnoozedShelfExpanded === true;
  const backgroundedShelfExpanded = loaded && value?.threadListBackgroundedShelfExpanded === true;
  const settledShelfExpanded = loaded && value?.threadListSettledShelfExpanded === true;

  const reviewShelfFilter: PullRequestShelfFilter = value?.threadListReviewShelfFilter ?? "all";
  const workingShelfSort: WorkingShelfSort = value?.threadListWorkingShelfSort ?? "recent";
  const createdView = loaded && value?.threadListCreatedView === true;
  const pinChipPicked: ReadonlyArray<PinTagSlug> | null = value?.pinChipPicked ?? null;
  const pinChipSeen: PinSeenEntries = value?.pinChipSeen ?? NO_PIN_CHIP_SEEN;
  const agentLineage = resolveSidebarDetailsVisibility({
    sidebarDetailsItems: value?.threadCardDetails ?? {},
  }).agentLineage;
  const boringSidebarEnabled = loaded && preferencesResult.value.boringSidebarEnabled === true;
  const collapsedFolders = loaded
    ? preferencesResult.value.threadListCollapsedProjectFolders
    : null;
  const collapsedProjectFolderKeys = useMemo(
    () => new Set(collapsedFolders ?? []),
    [collapsedFolders],
  );
  const toggledGroups = loaded ? preferencesResult.value.threadListToggledGroups : null;
  const toggledGroupKeys = useMemo(() => new Set(toggledGroups ?? []), [toggledGroups]);

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleShelf = (shelf: ThreadListShelf) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => {
        switch (shelf) {
          case "review":
            return {
              threadListReviewShelfExpanded: current.threadListReviewShelfExpanded === false,
            };
          case "working":
            return {
              threadListWorkingShelfExpanded: current.threadListWorkingShelfExpanded !== true,
            };
          case "snoozed":
            return {
              threadListSnoozedShelfExpanded: current.threadListSnoozedShelfExpanded !== true,
            };
          case "backgrounded":
            return {
              threadListBackgroundedShelfExpanded:
                current.threadListBackgroundedShelfExpanded !== true,
            };
          case "settled":
            return {
              threadListSettledShelfExpanded: current.threadListSettledShelfExpanded !== true,
            };
        }
      },
    });
  };

  const setReviewFilter = (filter: PullRequestShelfFilter) => {
    if (!loaded) return;
    void savePreferences({ threadListReviewShelfFilter: filter });
  };

  const setWorkingSort = (sort: WorkingShelfSort) => {
    if (!loaded) return;
    void savePreferences({ threadListWorkingShelfSort: sort });
  };

  const toggleCreatedView = () => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({ threadListCreatedView: current.threadListCreatedView !== true }),
    });
  };

  const setPinChipSelection = (selection: {
    readonly picked: ReadonlyArray<PinTagSlug>;
    readonly seen?: PinSeenEntries;
  }) => {
    if (!loaded) return;
    void savePreferences({
      pinChipPicked: selection.picked,
      ...(selection.seen === undefined ? {} : { pinChipSeen: selection.seen }),
    });
  };

  const setAgentLineage = (on: boolean) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadCardDetails: setSidebarDetailsItem(
          { sidebarDetailsItems: current.threadCardDetails ?? {} },
          "agentLineage",
          on,
        ),
      }),
    });
  };
  const toggleProjectFolder = (folderKey: string) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => {
        const next = new Set(current.threadListCollapsedProjectFolders ?? []);
        if (!next.delete(folderKey)) next.add(folderKey);
        return { threadListCollapsedProjectFolders: [...next] };
      },
    });
  };

  const toggleThreadGroup = ({ section, group }: ThreadListGroupHeading) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadListToggledGroups: toggleThreadGroupCollapse(
          current.threadListToggledGroups ?? [],
          section,
          group.id,
        ),
      }),
    });
  };

  return {
    loaded,
    reviewShelfEnabled,
    workingShelfEnabled,
    backgroundedShelfEnabled,
    snoozeReasonPromptEnabled,
    reviewShelfExpanded,
    workingShelfExpanded,
    snoozedShelfExpanded,
    backgroundedShelfExpanded,
    settledShelfExpanded,
    reviewShelfFilter,
    workingShelfSort,
    createdView,
    pinChipPicked,
    pinChipSeen,
    agentLineage,
    toggleCreatedView,
    setPinChipSelection,
    toggleReviewShelf: () => toggleShelf("review"),
    toggleWorkingShelf: () => toggleShelf("working"),
    toggleSnoozedShelf: () => toggleShelf("snoozed"),
    toggleBackgroundedShelf: () => toggleShelf("backgrounded"),
    toggleSettledShelf: () => toggleShelf("settled"),
    setReviewFilter,
    setWorkingSort,
    setAgentLineage,
    boringSidebarEnabled,
    collapsedProjectFolderKeys,
    toggledGroupKeys,
    toggleThreadGroup,
    toggleProjectFolder,
  } as const;
}
