import { useStore } from "zustand";

import { selectCanvasMeasurements, type ChatCanvasStore } from "./canvasStore";

// Room for a readable conversation beside the docked editor.
const COMPOSER_DOCK_MIN_WORKSPACE_PX = 1200;

/**
 * Whether the chat canvas is wide enough to dock the composer. The canvas remembers its width with
 * the right panel open and closed, so a thread switch that opens the panel knows it at once.
 */
export function useComposerDockFits(canvas: ChatCanvasStore, rightPanelOpen: boolean): boolean {
  return useStore(
    canvas,
    (state) =>
      selectCanvasMeasurements(state, rightPanelOpen).width >= COMPOSER_DOCK_MIN_WORKSPACE_PX,
  );
}
