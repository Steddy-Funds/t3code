import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { useStableCallback } from "../../lib/useStableCallback";

export interface AutosavedCommentDraft {
  readonly id: string;
  readonly text: string;
  readonly openedWith: string;
  readonly isNew: boolean;
}

export type CommentEditorRefusal = "offline" | "removed" | "invalid" | "refused";

export interface UseAutosavedCommentEditorOptions<Draft extends AutosavedCommentDraft> {
  readonly draft: Draft | null;
  readonly canComment: boolean;
  readonly readOnly?: boolean | undefined;
  readonly requireExistingOnEdit?: boolean | undefined;
  readonly storedText: (id: string) => string | undefined;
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
  readonly cancel: () => void;
  readonly discard: () => void;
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

  const currentTrimmed = draft === null ? "" : draft.text.trim();
  const currentStored = draft === null ? undefined : storedText(draft.id);
  const removedElsewhere =
    draft !== null && !readOnly && !draft.isNew && currentStored === undefined;
  const canSave =
    draft !== null &&
    !readOnly &&
    canComment &&
    !(requireExistingOnEdit && removedElsewhere) &&
    currentTrimmed !== "" &&
    (canSaveDraft ? canSaveDraft(draft, currentTrimmed) : true);
  const hasUnsavedChanges =
    draft !== null &&
    !readOnly &&
    currentTrimmed !== "" &&
    (currentStored !== undefined
      ? currentStored !== currentTrimmed
      : currentTrimmed !== draft.openedWith.trim());

  const hasActive = useStableCallback(() => draft !== null && discardedRef.current !== draft);

  const discard = useStableCallback(() => {
    savedRef.current = null;
    discardedRef.current = draft;
    onClose();
  });

  const autosave = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft || readOnly) return false;
    const trimmed = draft.text.trim();
    const baseline =
      savedRef.current?.id === draft.id ? savedRef.current.text : draft.openedWith.trim();
    if (!canComment || trimmed === "" || trimmed === baseline) return false;
    if (requireExistingOnEdit && !draft.isNew && storedText(draft.id) === undefined) return false;
    if (canSaveDraft && !canSaveDraft(draft, trimmed)) return false;
    const saved = save(draft, trimmed);
    if (saved) savedRef.current = { id: draft.id, text: trimmed };
    return saved;
  });

  const saveAndClose = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft) return true;
    if (readOnly) {
      discard();
      return true;
    }
    const trimmed = draft.text.trim();
    const autosaved = savedRef.current?.id === draft.id;
    const baseline = autosaved ? savedRef.current!.text : draft.openedWith.trim();
    if (requireExistingOnEdit && !draft.isNew && storedText(draft.id) === undefined) {
      onRefused?.(draft, "removed");
      return false;
    }
    if (trimmed === "") {
      if (autosaved) {
        if (!canComment) {
          onRefused?.(draft, "offline");
          return false;
        }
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
      savedRef.current = { id: draft.id, text: trimmed };
    }
    discard();
    return true;
  });

  const cancel = useStableCallback(() => {
    if (draft === null || discardedRef.current === draft) return;
    let reverted = false;
    if (!readOnly && canComment) {
      const autosaved = savedRef.current?.id === draft.id;
      const stored = storedText(draft.id);
      if (draft.isNew) {
        if (autosaved || stored !== undefined) {
          reverted = remove(draft);
        }
      } else if (
        (autosaved || (stored !== undefined && stored !== draft.openedWith)) &&
        (!requireExistingOnEdit || stored !== undefined)
      ) {
        reverted = save(draft, draft.openedWith);
      }
    }
    discard();
    if (reverted) flushDraft?.();
  });

  const registerActiveEditor = useStableCallback((flush: () => void) => registerEditor?.(flush));
  const flushIfAutosaved = useStableCallback(() => {
    if (autosave()) flushDraft?.();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears autosave tracking once no comment draft is open
  useEffect(() => {
    if (draft === null) savedRef.current = null;
  }, [draft]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes an unsaved comment to the mail draft when backgrounded, delayed, or unmounted
  useEffect(() => {
    const unregister = registerActiveEditor(() => {
      autosave();
    });
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") flushIfAutosaved();
    });
    return () => {
      subscription.remove();
      unregister?.();
      flushIfAutosaved();
    };
  }, [autosave, flushIfAutosaved, registerActiveEditor]);

  return {
    hasActive,
    autosave,
    saveAndClose,
    cancel,
    discard,
    removedElsewhere,
    canSave,
    hasUnsavedChanges,
  };
}
