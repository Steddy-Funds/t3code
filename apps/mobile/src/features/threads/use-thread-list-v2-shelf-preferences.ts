import { useAtomValue } from "@effect/atom-react";
import {
  resolveSidebarDetailsVisibility,
  setSidebarDetailsItem,
  type PullRequestShelfFilter,
  type SidebarDetailsItemId,
  type WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ThreadListV2Shelf } from "./threadListV2";

export function useThreadListV2ShelfPreferences() {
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
  const rawCardDetails = value?.threadCardDetails;
  const threadCardDetails = useMemo(
    () =>
      resolveSidebarDetailsVisibility({
        sidebarDetailsItems: rawCardDetails ?? {},
      }),
    [rawCardDetails],
  );

  // Transforms read optimistic state so same-frame presses toggle twice.
  const toggleShelf = (shelf: ThreadListV2Shelf) => {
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

  const setCardDetail = (id: SidebarDetailsItemId, on: boolean) => {
    if (!loaded) return;
    void savePreferences({
      transform: (current) => ({
        threadCardDetails: setSidebarDetailsItem(
          { sidebarDetailsItems: current.threadCardDetails ?? {} },
          id,
          on,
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
    threadCardDetails,
    toggleShelf,
    toggleReviewShelf: () => toggleShelf("review"),
    toggleWorkingShelf: () => toggleShelf("working"),
    toggleSnoozedShelf: () => toggleShelf("snoozed"),
    toggleBackgroundedShelf: () => toggleShelf("backgrounded"),
    toggleSettledShelf: () => toggleShelf("settled"),
    setReviewFilter,
    setWorkingSort,
    setCardDetail,
  } as const;
}
