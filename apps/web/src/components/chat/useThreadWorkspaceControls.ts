import { useState, type RefObject } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { observeIntersection } from "~/lib/observeIntersection";
import type { BranchToolbarHandle } from "../BranchToolbar";

const visibleThreshold = 0.99;

function visibleOnMount(element: HTMLElement) {
  const viewport = element.closest('[data-slot="scroll-area-viewport"]')?.getBoundingClientRect();
  if (!viewport) return false;
  const row = element.getBoundingClientRect();
  const page = element.ownerDocument.documentElement;
  const width =
    Math.min(row.right, viewport.right, page.clientWidth) - Math.max(row.left, viewport.left, 0);
  const height =
    Math.min(row.bottom, viewport.bottom, page.clientHeight) - Math.max(row.top, viewport.top, 0);
  return width > 0 && height > 0 && width * height >= visibleThreshold * row.width * row.height;
}

function useVisibleControl() {
  const [visible, setVisible] = useState(false);
  const attach = useStableCallback((element: HTMLElement | null) => {
    if (!element) return;
    setVisible(visibleOnMount(element));
    const stop = observeIntersection(
      element,
      (entry) => {
        setVisible(entry.isIntersecting && entry.intersectionRatio >= visibleThreshold);
      },
      { threshold: visibleThreshold },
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
