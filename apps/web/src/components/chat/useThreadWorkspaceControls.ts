import { useState, type RefObject } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeIntersection } from "~/lib/observeIntersection";
import type { BranchToolbarHandle } from "../BranchToolbar";

function useVisibleControl() {
  const [visible, setVisible] = useState(false);
  const attach = useStableCallback((element: HTMLElement | null) => {
    if (!element) return;
    const stop = observeIntersection(
      element,
      (entry) => {
        setVisible(entry.isIntersecting && entry.intersectionRatio >= 0.99);
      },
      { threshold: 0.99 },
    );
    return () => {
      stop();
      setVisible(false);
    };
  });
  return { visible, attach };
}

export function useThreadWorkspaceControls(
  panelOpen: boolean,
  pinned: boolean,
  hasBranch: boolean,
  toolbarRef: RefObject<BranchToolbarHandle | null>,
) {
  const workspace = useVisibleControl();
  const branch = useVisibleControl();
  const inCard = panelOpen && !pinned && workspace.visible && (!hasBranch || branch.visible);
  return {
    inCard,
    pinned,
    hasBranch,
    workspaceRef: workspace.attach,
    branchRef: branch.attach,
    toolbarRef,
  };
}

export type ThreadWorkspaceControls = ReturnType<typeof useThreadWorkspaceControls>;
