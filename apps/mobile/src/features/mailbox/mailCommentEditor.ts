import type { MailMessageView } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { useStableCallback } from "../../lib/useStableCallback";

export interface AutosavedCommentDraft {
  readonly id: string;
  readonly text: string;
  readonly openedWith: string;
  readonly isNew: boolean;
}

export type CommentEditorRefusal = "offline" | "removed" | "invalid" | "refused";

export function isCommentSentInMessages(
  messages: ReadonlyArray<MailMessageView>,
  id: string,
): boolean {
  return messages.some(
    (message) =>
      message.by === "user" && message.reply.comments.some((comment) => comment.id === id),
  );
}

export interface UseAutosavedCommentEditorOptions<Draft extends AutosavedCommentDraft> {
  readonly draft: Draft | null;
  readonly canComment: boolean;
  readonly readOnly?: boolean | undefined;
  readonly requireExistingOnEdit?: boolean | undefined;
  readonly storedText: (id: string) => string | undefined;
  readonly isSent?: ((id: string) => boolean) | undefined;
  readonly canSaveDraft?: ((draft: Draft, trimmed: string) => boolean) | undefined;
  readonly save: (draft: Draft, text: string) => boolean;
  readonly remove: (draft: Draft) => boolean;
  readonly onClose: () => void;
  readonly onRefused?: ((draft: Draft, reason: CommentEditorRefusal) => void) | undefined;
  readonly flushDraft?: (() => void) | undefined;
  readonly registerEditor?: ((flush: () => void) => () => void) | undefined;
}

export interface AutosavedCommentEditor {
  readonly hasActive: () => boolean;
  readonly autosave: () => boolean;
  readonly saveAndClose: () => boolean;
  readonly cancel: () => boolean;
  readonly discard: () => void;
  readonly wasAutosaved: boolean;
  readonly removedElsewhere: boolean;
  readonly canSave: boolean;
  readonly hasUnsavedChanges: boolean;
}

export function useAutosavedCommentEditor<Draft extends AutosavedCommentDraft>(
  options: UseAutosavedCommentEditorOptions<Draft>,
): AutosavedCommentEditor {
  const {
    draft,
    canComment,
    readOnly = false,
    requireExistingOnEdit = false,
    storedText,
    isSent,
    canSaveDraft,
    save,
    remove,
    onClose,
    onRefused,
    flushDraft,
    registerEditor,
  } = options;
  const savedRef = useRef<{ readonly id: string; readonly text: string } | null>(null);
  const discardedRef = useRef<Draft | null>(null);
  const [savedState, setSavedState] = useState<{
    readonly id: string;
    readonly text: string;
  } | null>(null);
  if (savedState !== null && (draft === null || savedState.id !== draft.id)) {
    setSavedState(null);
  }

  const isMissingInDraft = (
    active: Draft,
    autosaved: { readonly id: string; readonly text: string } | null,
    stored: string | undefined,
  ): boolean => {
    if (stored !== undefined) return false;
    if (autosaved !== null) return true;
    return requireExistingOnEdit && !active.isNew;
  };

  const currentTrimmed = draft === null ? "" : draft.text.trim();
  const currentStored = draft === null ? undefined : storedText(draft.id);
  const activeSaved = draft !== null && savedState?.id === draft.id ? savedState : null;
  const wasAutosaved = activeSaved !== null;
  const sentElsewhere = draft !== null && !readOnly && isSent?.(draft.id) === true;
  const removedElsewhere =
    draft !== null &&
    !readOnly &&
    !sentElsewhere &&
    isMissingInDraft(draft, activeSaved, currentStored);
  const canSave =
    draft !== null &&
    !readOnly &&
    !sentElsewhere &&
    canComment &&
    !removedElsewhere &&
    currentTrimmed !== "" &&
    (canSaveDraft ? canSaveDraft(draft, currentTrimmed) : true);
  const hasUnsavedChanges =
    draft !== null &&
    !readOnly &&
    !sentElsewhere &&
    currentTrimmed !== "" &&
    (currentStored !== undefined
      ? currentStored !== currentTrimmed
      : currentTrimmed !== draft.openedWith.trim());

  const hasActive = useStableCallback(() => draft !== null && discardedRef.current !== draft);

  const discard = useStableCallback(() => {
    savedRef.current = null;
    setSavedState(null);
    discardedRef.current = draft;
    onClose();
  });

  const commitAutosave = (updateState: boolean): boolean => {
    if (draft === null || discardedRef.current === draft || readOnly) return false;
    if (isSent?.(draft.id)) return false;
    const trimmed = draft.text.trim();
    const autosaved = savedRef.current?.id === draft.id ? savedRef.current : null;
    const baseline = autosaved !== null ? autosaved.text : draft.openedWith.trim();
    if (trimmed === "" || trimmed === baseline) return false;
    const stored = storedText(draft.id);
    if (isMissingInDraft(draft, autosaved, stored)) return false;
    if (canSaveDraft && !canSaveDraft(draft, trimmed)) return false;
    const saved = save(draft, trimmed);
    if (saved) {
      const nextSaved = { id: draft.id, text: trimmed };
      savedRef.current = nextSaved;
      if (updateState) setSavedState(nextSaved);
    }
    return saved;
  };

  const autosave = useStableCallback((): boolean => commitAutosave(true));

  const saveAndClose = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft) return true;
    if (readOnly || isSent?.(draft.id)) {
      discard();
      return true;
    }
    const trimmed = draft.text.trim();
    const autosaved = savedRef.current?.id === draft.id ? savedRef.current : null;
    const stored = storedText(draft.id);
    if (trimmed === "") {
      if (autosaved !== null && stored !== undefined && stored === autosaved.text) {
        const reverted = draft.isNew ? remove(draft) : save(draft, draft.openedWith);
        if (!reverted) {
          onRefused?.(draft, "refused");
          return false;
        }
        flushDraft?.();
      }
      discard();
      return true;
    }
    if (isMissingInDraft(draft, autosaved, stored)) {
      onRefused?.(draft, "removed");
      return false;
    }
    const baseline = autosaved !== null ? autosaved.text : draft.openedWith.trim();
    if (canSaveDraft && !canSaveDraft(draft, trimmed)) {
      onRefused?.(draft, "invalid");
      return false;
    }
    if (trimmed !== baseline) {
      if (!canComment) {
        onRefused?.(draft, "offline");
        return false;
      }
      const saved = save(draft, trimmed);
      if (!saved) {
        onRefused?.(draft, "refused");
        return false;
      }
      const nextSaved = { id: draft.id, text: trimmed };
      savedRef.current = nextSaved;
      setSavedState(nextSaved);
    }
    discard();
    return true;
  });

  const cancel = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft) return true;
    if (readOnly || isSent?.(draft.id)) {
      discard();
      return true;
    }
    const autosaved = savedRef.current?.id === draft.id ? savedRef.current : null;
    let reverted = false;
    if (autosaved !== null) {
      const stored = storedText(draft.id);
      if (stored !== undefined && stored === autosaved.text) {
        reverted = draft.isNew ? remove(draft) : save(draft, draft.openedWith);
        if (!reverted) {
          onRefused?.(draft, "refused");
          return false;
        }
      }
    }
    discard();
    if (reverted) flushDraft?.();
    return true;
  });

  const registerActiveEditor = useStableCallback((flush: () => void) => registerEditor?.(flush));
  const flushOnBackground = useStableCallback(() => {
    if (commitAutosave(true)) flushDraft?.();
  });
  const flushOnUnmount = useStableCallback(() => {
    if (commitAutosave(false)) flushDraft?.();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears autosave tracking once no comment draft is open or another comment opens
  useEffect(() => {
    if (draft === null || savedRef.current?.id !== draft.id) savedRef.current = null;
  }, [draft]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the open comment editor once its id lands in a sent message
  useEffect(() => {
    if (sentElsewhere) discard();
  }, [discard, sentElsewhere]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes an unsaved comment to the mail draft when backgrounded, delayed, or unmounted
  useEffect(() => {
    const unregister = registerActiveEditor(() => {
      autosave();
    });
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") flushOnBackground();
    });
    return () => {
      subscription.remove();
      unregister?.();
      flushOnUnmount();
    };
  }, [autosave, flushOnBackground, flushOnUnmount, registerActiveEditor]);

  return {
    hasActive,
    autosave,
    saveAndClose,
    cancel,
    discard,
    wasAutosaved,
    removedElsewhere,
    canSave,
    hasUnsavedChanges,
  };
}
