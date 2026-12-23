import type { ScopedThreadRef } from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Haptics from "expo-haptics";

import type { SubagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import { useOpenThreadInspector, useReturnToThread } from "./thread-inspector-navigation";
import { useOpenLinkedThreadRead } from "./useOpenLinkedThread";

export type OpenAgentThread = (target: SubagentThreadTarget, title?: string | null) => void;

/**
 * Opens an agent's thread from the Agents sheet: linked environments open as a read-only
 * LinkedThread, the source thread returns to itself when already open, other threads open
 * in the parent inspector when supported, and otherwise replace the sheet with Thread.
 */
export function useOpenAgentThread(source: ScopedThreadRef): OpenAgentThread {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  const openLinkedRead = useOpenLinkedThreadRead();
  const returnToThread = useReturnToThread();

  return (child, title = null) => {
    void Haptics.selectionAsync();
    if (child.linked !== undefined) {
      openLinkedRead(child, child.linked, title, { source, replace: true });
      return;
    }
    if (child.environmentId === source.environmentId && child.threadId === source.threadId) {
      returnToThread(child);
      return;
    }
    if (
      openInspector(source, {
        type: "thread",
        environmentId: child.environmentId,
        threadId: child.threadId,
      })
    ) {
      return;
    }
    // Replace this leaf sheet so the child enters the workspace stack expected by Home's Back button.
    navigation.dispatch(
      StackActions.replace("Thread", {
        environmentId: child.environmentId,
        threadId: child.threadId,
      }),
    );
  };
}
