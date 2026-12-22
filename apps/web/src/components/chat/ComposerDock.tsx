import { useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  composerTargetKey,
  DraftId,
} from "../../composerDraftStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { PendingApproval, PendingUserInput } from "../../session-logic";
import type { ChatCanvasStore } from "./canvasStore";
import { ChatComposer, type ChatComposerHandle } from "./ChatComposer";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { useComposerDockWidthStore } from "./ComposerDockResizeHandle";
import { useComposerDockFits } from "./useComposerDockFits";
import { useComposerSend } from "./useComposerSend";
import { useDockedEditorFill } from "./useDockedEditorFill";
import { useDraftHeroLayoutTransition } from "./useDraftHeroLayoutTransition";

const COMPOSER_DOCK_TRANSITION_MS = 220;
const NO_BANNERS: ReadonlyArray<ComposerBannerStackItem> = [];
const NO_APPROVALS: PendingApproval[] = [];
const NO_USER_INPUTS: PendingUserInput[] = [];
const ignoreReport = () => {};

interface ComposerDock {
  readonly docked: boolean;
  readonly available: boolean;
  readonly setDocked: (docked: boolean) => void;
  /** The width chosen for the dock while it is docked; null keeps the default. */
  readonly width: number | null;
  readonly quickTrayHeight: number;
  readonly setQuickTrayHeight: (height: number) => void;
  readonly quickComposerSlot: HTMLElement | null;
  readonly setQuickComposerSlot: (slot: HTMLElement | null) => void;
}

/**
 * The long-prompt dock: whether this thread's composer sits beside the timeline, and the slide
 * between the hero, inline and docked layouts, which replaces the plain hero transition.
 */
export function useComposerDock(input: {
  readonly threadKey: string;
  readonly overlay: HTMLElement | null;
  readonly canvas: ChatCanvasStore;
  readonly rightPanelOpen: boolean;
  readonly embedded: boolean;
  readonly isDraftHeroState: boolean;
  readonly panelAnimationsActive: boolean;
  readonly panelAnimationDurationMs: number;
  readonly inlineComposerInset: number;
}) {
  // Kept while the window is too narrow to dock, so the composer returns when room comes back.
  const [dockedThreadKey, setDockedThreadKey] = useState<string | null>(null);
  const [measuredTrayHeight, setQuickTrayHeight] = useState<number | null>(null);
  const [quickComposerSlot, setQuickComposerSlot] = useState<HTMLElement | null>(null);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const chosenWidth = useComposerDockWidthStore((state) => state.width);
  const fits = useComposerDockFits(input.canvas, input.rightPanelOpen);
  const available = !input.embedded && fits && !input.isDraftHeroState;
  const docked = dockedThreadKey === input.threadKey && available;
  useDockedEditorFill(input.overlay, docked);
  const { transitionGroupRef, composerAnchorRef, captureComposerRect } =
    useDraftHeroLayoutTransition(
      input.isDraftHeroState ? "hero" : docked ? "docked" : "inline",
      // The dock slide is transform-only, so it skips the panel setting that guards layout animations.
      (from, to) => {
        if (from === "hero" || to === "hero")
          return input.panelAnimationsActive ? input.panelAnimationDurationMs : 0;
        return prefersReducedMotion ? 0 : COMPOSER_DOCK_TRANSITION_MS;
      },
    );
  const setDocked = useStableCallback((next: boolean) => {
    const nextKey = next ? input.threadKey : null;
    if (nextKey === dockedThreadKey) return;
    captureComposerRect();
    setDockedThreadKey(nextKey);
  });
  const composerDock: ComposerDock = {
    docked,
    available,
    setDocked,
    width: docked ? chosenWidth : null,
    // Until the tray first measures, it matches the composer it replaces at the bottom.
    quickTrayHeight: measuredTrayHeight ?? input.inlineComposerInset,
    setQuickTrayHeight,
    quickComposerSlot,
    setQuickComposerSlot,
  };
  return { composerDock, transitionGroupRef, composerAnchorRef, captureComposerRect } as const;
}

type ComposerSendInput = Parameters<typeof useComposerSend>[0];
type DockableComposerProps = Omit<
  ComponentProps<typeof ChatComposer>,
  | "modelDraftTarget"
  | "aside"
  | "composerDocked"
  | "composerDockAvailable"
  | "onComposerDockedChange"
>;

/** The thread's composer, and while it is docked the quick composer in the tray below the timeline. */
export function DockableChatComposer({
  dock,
  sendInput,
  ...composer
}: DockableComposerProps & { readonly dock: ComposerDock; readonly sendInput: ComposerSendInput }) {
  return (
    <>
      <ChatComposer
        {...composer}
        composerDocked={dock.docked}
        composerDockAvailable={dock.available}
        onComposerDockedChange={dock.setDocked}
      />
      {dock.docked && dock.quickComposerSlot
        ? createPortal(
            <QuickComposer composer={composer} sendInput={sendInput} />,
            dock.quickComposerSlot,
          )
        : null}
    </>
  );
}

/**
 * Asks beside a docked prompt from a draft of its own, so the long prompt stays put. Approvals,
 * questions and queued edits stay with the docked composer.
 */
function QuickComposer({
  composer,
  sendInput,
}: {
  readonly composer: DockableComposerProps;
  readonly sendInput: ComposerSendInput;
}) {
  const composerRef = useRef<ChatComposerHandle | null>(null);
  const promptRef = useRef("");
  const composerImagesRef = useRef<ComposerImageAttachment[]>([]);
  const composerFilesRef = useRef<ComposerFileAttachment[]>([]);
  const composerTerminalContextsRef = useRef<TerminalContextDraft[]>([]);
  const composerDraftTarget = DraftId.make(
    `quick:${composerTargetKey(sendInput.threadDraftTarget)}`,
  );
  const { onSend, captureDetachedSend } = useComposerSend({
    ...sendInput,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerImagesRef,
    composerFilesRef,
    composerTerminalContextsRef,
    queuedRunEdit: { ...sendInput.queuedRunEdit, isEditing: false },
    pendingApprovals: NO_APPROVALS,
    activePendingUserInput: null,
  });
  const onSendStable = useStableCallback(onSend);
  const focusComposer = useStableCallback(() => composerRef.current?.focusAtEnd());
  return (
    <ChatComposer
      {...composer}
      aside
      composerRef={composerRef}
      composerDraftTarget={composerDraftTarget}
      modelDraftTarget={composer.composerDraftTarget}
      promptRef={promptRef}
      composerImagesRef={composerImagesRef}
      composerFilesRef={composerFilesRef}
      composerTerminalContextsRef={composerTerminalContextsRef}
      onSend={onSendStable}
      captureDetachedSend={captureDetachedSend}
      composerDocked={false}
      composerDockAvailable={false}
      onComposerDockedChange={ignoreReport}
      onComposerOverlayHeightChange={ignoreReport}
      onHeldRequestIdsChange={ignoreReport}
      focusComposer={focusComposer}
      scheduleComposerFocus={focusComposer}
      bannerItems={NO_BANNERS}
      activePendingApproval={null}
      pendingApprovals={NO_APPROVALS}
      pendingUserInputs={NO_USER_INPUTS}
      editingQueuedAttachments={null}
    />
  );
}
