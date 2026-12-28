import { useGT } from "gt-react-native";

import { openFireVoiceRecorder } from "../../fire-and-forget/fireAndForgetRuntime";
import { useFireAvailable } from "../../fire-and-forget/fireEnvironment";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";

export function useWorkspaceCompose() {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const selectedTab = useWorkspaceTabsSelector((state) => state.selectedTab);
  const fireAvailable = useFireAvailable();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  if (!workspace) return null;
  if (!workspace.settingsOpen && selectedTab === "mail") {
    if (!fireAvailable) return null;
    return { label: gt`Fire and forget`, onPress: openFireVoiceRecorder } as const;
  }
  return { label: gt`New chat`, onPress: startNewTask } as const;
}
