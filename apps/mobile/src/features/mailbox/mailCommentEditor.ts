import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { useStableCallback } from "../../lib/useStableCallback";

export interface AutosavedCommentDraft {
  readonly id: string;
  readonly text: string;
  readonly openedWith: string;
  readonly isNew: boolean;
}

export interface UseAutosavedCommentEditorOptions<Draft extends AutosavedCommentDraft> {
  readonly draft: Draft | null;
  readonly canComment: boolean;
  readonly readOnly?: boolean | undefined;
  readonly storedText: (id: string) => string | undefined;
  readonly save: (draft: Draft, text: string) => boolean;
  readonly remove: (draft: Draft) => boolean;
  readonly onClose: () => void;
  readonly onRefused?: ((draft: Draft) => void) | undefined;
  readonly flushDraft?: (() => void) | undefined;
  readonly registerEditor?: ((flush: () => void) => () => void) | undefined;
}

export interface AutosavedCommentEditor {
  readonly hasActive: () => boolean;
  readonly autosave: () => boolean;
  readonly saveAndClose: () => boolean;
  readonly cancel: () => void;
  readonly discard: () => void;
}

export function useAutosavedCommentEditor<Draft extends AutosavedCommentDraft>(
  options: UseAutosavedCommentEditorOptions<Draft>,
): AutosavedCommentEditor {
  const {
    draft,
    canComment,
    readOnly = false,
    storedText,
    save,
    remove,
    onClose,
    onRefused,
    flushDraft,
    registerEditor,
  } = options;
  const savedRef = useRef<{ readonly id: string; readonly text: string } | null>(null);
  const discardedRef = useRef<Draft | null>(null);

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
    const baseline =
      savedRef.current?.id === draft.id ? savedRef.current.text : draft.openedWith.trim();
    if (trimmed !== "" && trimmed !== baseline) {
      const saved = canComment && save(draft, trimmed);
      if (!saved) {
        onRefused?.(draft);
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
      } else if (autosaved || (stored !== undefined && stored !== draft.openedWith)) {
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
  };
}
