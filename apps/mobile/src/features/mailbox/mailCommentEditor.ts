import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailId,
  type MailMessageView,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import {
  createContext,
  createElement,
  use,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AppState } from "react-native";

import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";

export type CommentEditorProblem =
  | "sending"
  | "too_long"
  | "limit"
  | "removed"
  | "sent"
  | "refused";

export interface AutosavedCommentDraft {
  readonly id: string;
  readonly text: string;
  readonly openedWith: string;
  readonly isNew: boolean;
}

export interface CommentSaveOptions {
  readonly updateOnly: boolean;
}

interface SavedCommentRecord {
  readonly mailId: MailId | null;
  readonly id: string;
  readonly text: string;
}

interface ProblemRecord {
  readonly mailId: MailId | null;
  readonly id: string;
  readonly text: string;
  readonly kind: CommentEditorProblem;
}

interface RegisteredCommentEditor {
  readonly settle: () => boolean;
  readonly pending: boolean;
}

interface MailCommentEditorsContextValue {
  readonly mailId: MailId;
  readonly sending: boolean;
  readonly hasPendingComment: boolean;
  readonly settleBeforeSend: () => boolean;
  readonly syncEditor: (key: symbol, entry: RegisteredCommentEditor | null) => void;
}

const MailCommentEditorsContext = createContext<MailCommentEditorsContextValue | null>(null);

export function sentMailCommentText(
  messages: ReadonlyArray<MailMessageView>,
  id: string,
): string | undefined {
  for (const message of messages) {
    if (message.by !== "user") continue;
    const comment = message.reply.comments.find((entry) => entry.id === id);
    if (comment !== undefined) return comment.text;
  }
  return undefined;
}

export function isMailCommentSent(messages: ReadonlyArray<MailMessageView>, id: string): boolean {
  return sentMailCommentText(messages, id) !== undefined;
}

export function useCommentEditorProblemMessage(
  problem: CommentEditorProblem | null,
): string | null {
  const gt = useGT();
  const locale = useFormattingLocale();
  if (problem === null) return null;
  switch (problem) {
    case "sending":
      return gt`Wait for the reply to finish sending.`;
    case "too_long":
      return gt`Comments can contain up to ${{ max: MAIL_COMMENT_MAX_CHARS.toLocaleString(locale) }} characters.`;
    case "limit":
      return `${gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`}. ${gt`Send these first, then go on.`}`;
    case "removed":
      return gt`This comment was removed elsewhere. Your text is still here.`;
    case "sent":
      return gt`This comment was already sent. Your text is still here.`;
    case "refused":
      return gt`This comment couldn't be saved.`;
  }
}

export function MailCommentEditorsProvider(props: {
  readonly mailId: MailId;
  readonly sending?: boolean | undefined;
  readonly children: ReactNode;
}) {
  const { mailId, sending = false, children } = props;
  const editorsRef = useRef<Map<symbol, RegisteredCommentEditor>>(new Map());
  const [hasPendingComment, setHasPendingComment] = useState(false);

  const syncEditor = useStableCallback((key: symbol, entry: RegisteredCommentEditor | null) => {
    if (entry === null) editorsRef.current.delete(key);
    else editorsRef.current.set(key, entry);
    const nextPending = Array.from(editorsRef.current.values()).some((each) => each.pending);
    setHasPendingComment(nextPending);
  });

  const settleBeforeSend = useStableCallback((): boolean => {
    let settled = true;
    for (const entry of Array.from(editorsRef.current.values())) {
      if (!entry.settle()) settled = false;
    }
    return settled;
  });

  return createElement(
    MailCommentEditorsContext,
    {
      value: {
        mailId,
        sending,
        hasPendingComment,
        settleBeforeSend,
        syncEditor,
      },
    },
    children,
  );
}

export function useMailCommentSettlement(): {
  readonly hasPendingComment: boolean;
  readonly settleBeforeSend: () => boolean;
} {
  const context = use(MailCommentEditorsContext);
  if (context === null) {
    return { hasPendingComment: false, settleBeforeSend: () => true };
  }
  return {
    hasPendingComment: context.hasPendingComment,
    settleBeforeSend: context.settleBeforeSend,
  };
}

export interface UseAutosavedCommentEditorOptions<Draft extends AutosavedCommentDraft> {
  readonly mailId?: MailId | undefined;
  readonly draft: Draft | null;
  readonly sending?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly atLimit?: boolean | undefined;
  readonly storedText: (id: string) => string | undefined;
  readonly sentText?: ((id: string) => string | undefined) | undefined;
  readonly isSent?: ((id: string) => boolean) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly canSaveDraft?: ((draft: Draft, trimmed: string) => boolean) | undefined;
  readonly save: (draft: Draft, text: string, options: CommentSaveOptions) => boolean;
  readonly remove: (draft: Draft) => boolean;
  readonly onClose: () => void;
  readonly onProblem?: ((problem: CommentEditorProblem, draft: Draft) => void) | undefined;
  readonly flushDraft?: (() => void) | undefined;
  readonly registerEditor?: ((flush: () => void) => () => void) | undefined;
}

export interface AutosavedCommentEditor {
  readonly problem: CommentEditorProblem | null;
  readonly wasAutosaved: boolean;
  readonly removedElsewhere: boolean;
  readonly sentElsewhere: boolean;
  readonly hasUnsavedChanges: boolean;
  readonly canSave: boolean;
  readonly cannotDismiss: boolean;
  readonly hasActive: () => boolean;
  readonly autosave: () => boolean;
  readonly save: () => boolean;
  readonly saveAndClose: () => boolean;
  readonly settleBeforeSend: () => boolean;
  readonly cancel: () => boolean;
  readonly discard: () => void;
  readonly clearProblem: () => void;
}

interface EditorSnapshot<Draft extends AutosavedCommentDraft> {
  readonly mailId: MailId | null;
  readonly draft: Draft | null;
  readonly sending: boolean;
  readonly readOnly: boolean;
  readonly atLimit: boolean;
  readonly storedText: (id: string) => string | undefined;
  readonly sentText?: ((id: string) => string | undefined) | undefined;
  readonly isSent?: ((id: string) => boolean) | undefined;
  readonly canSaveDraft?: ((draft: Draft, trimmed: string) => boolean) | undefined;
  readonly save: (draft: Draft, text: string, options: CommentSaveOptions) => boolean;
  readonly remove: (draft: Draft) => boolean;
  readonly flushDraft?: (() => void) | undefined;
}

export function useAutosavedCommentEditor<Draft extends AutosavedCommentDraft>(
  options: UseAutosavedCommentEditorOptions<Draft>,
): AutosavedCommentEditor {
  const {
    mailId,
    draft,
    sending,
    readOnly = false,
    atLimit = false,
    storedText,
    sentText,
    isSent,
    newId,
    canSaveDraft,
    save,
    remove,
    onClose,
    onProblem,
    flushDraft,
    registerEditor,
  } = options;
  const editorsContext = use(MailCommentEditorsContext);
  const effectiveMailId: MailId | null = mailId ?? editorsContext?.mailId ?? null;
  const effectiveSending = sending ?? editorsContext?.sending ?? false;

  const [editorKey] = useState(() => Symbol("mail-comment-editor"));
  const [savedState, setSavedState] = useState<SavedCommentRecord | null>(null);
  const [keptSentState, setKeptSentState] = useState<{
    readonly mailId: MailId | null;
    readonly id: string;
  } | null>(null);
  const [problemState, setProblemState] = useState<ProblemRecord | null>(null);
  const savedRef = useRef<SavedCommentRecord | null>(null);
  const discardedRef = useRef<Draft | null>(null);
  const snapshotByMailRef = useRef<Map<MailId | null, EditorSnapshot<Draft>>>(new Map());

  if (
    savedState !== null &&
    (draft === null || savedState.mailId !== effectiveMailId || savedState.id !== draft.id)
  ) {
    setSavedState(null);
  }
  if (
    keptSentState !== null &&
    (draft === null || keptSentState.mailId !== effectiveMailId || keptSentState.id !== draft.id)
  ) {
    setKeptSentState(null);
  }
  if (
    problemState !== null &&
    (draft === null ||
      problemState.mailId !== effectiveMailId ||
      problemState.id !== draft.id ||
      problemState.text !== draft.text)
  ) {
    setProblemState(null);
  }

  const activeSaved =
    draft !== null &&
    savedState !== null &&
    savedState.mailId === effectiveMailId &&
    savedState.id === draft.id
      ? savedState
      : null;
  const currentStored = draft === null ? undefined : storedText(draft.id);
  const currentTrimmed = draft === null ? "" : draft.text.trim();
  const sentValue =
    draft === null || readOnly
      ? undefined
      : sentText !== undefined
        ? sentText(draft.id)
        : isSent?.(draft.id) === true
          ? (activeSaved?.text ?? draft.openedWith)
          : undefined;
  const isSentNow = sentValue !== undefined;
  const sentTrimmed = sentValue?.trim() ?? "";
  const sentTextDiffers = isSentNow && currentTrimmed !== "" && currentTrimmed !== sentTrimmed;
  const keptOpenAfterSent =
    draft !== null &&
    isSentNow &&
    keptSentState !== null &&
    keptSentState.mailId === effectiveMailId &&
    keptSentState.id === draft.id;
  if (draft !== null && sentTextDiffers && !keptOpenAfterSent) {
    setKeptSentState({ mailId: effectiveMailId, id: draft.id });
  }
  const keepOpenAfterSent = sentTextDiffers || keptOpenAfterSent;

  const wasAutosaved = activeSaved !== null && !isSentNow;
  const isTooLong = draft !== null && !readOnly && draft.text.length > MAIL_COMMENT_MAX_CHARS;
  const updateOnlyNow = draft !== null && (!draft.isNew || activeSaved !== null);
  const removedElsewhere =
    draft !== null && !readOnly && !isSentNow && updateOnlyNow && currentStored === undefined;
  const isAtLimitForSave =
    draft !== null && !readOnly && (isSentNow ? atLimit : !updateOnlyNow && atLimit);
  const failsCustomCheck =
    draft !== null &&
    !readOnly &&
    currentTrimmed !== "" &&
    canSaveDraft !== undefined &&
    !canSaveDraft(draft, currentTrimmed);

  const currentBaseline =
    activeSaved !== null ? activeSaved.text : (draft?.openedWith.trim() ?? "");
  const hasUnsavedChanges =
    draft !== null &&
    !readOnly &&
    (isSentNow
      ? sentTextDiffers
      : currentTrimmed === ""
        ? activeSaved !== null && currentStored !== undefined && currentStored === activeSaved.text
        : currentStored !== undefined
          ? currentStored !== currentTrimmed
          : currentTrimmed !== draft.openedWith.trim());
  const needsWriteOnClose =
    draft !== null &&
    !readOnly &&
    !isSentNow &&
    (currentTrimmed === ""
      ? activeSaved !== null && currentStored !== undefined && currentStored === activeSaved.text
      : currentTrimmed !== currentBaseline);

  const activeExplicitProblem =
    draft !== null &&
    problemState !== null &&
    problemState.mailId === effectiveMailId &&
    problemState.id === draft.id &&
    problemState.text === draft.text
      ? problemState.kind
      : null;

  const problem: CommentEditorProblem | null =
    draft === null || readOnly
      ? null
      : isSentNow
        ? !keepOpenAfterSent
          ? null
          : effectiveSending
            ? "sending"
            : isTooLong
              ? "too_long"
              : isAtLimitForSave
                ? "limit"
                : (activeExplicitProblem ?? "sent")
        : effectiveSending
          ? "sending"
          : isTooLong
            ? "too_long"
            : removedElsewhere
              ? "removed"
              : isAtLimitForSave
                ? "limit"
                : activeExplicitProblem;

  const canSave =
    draft !== null &&
    !readOnly &&
    !effectiveSending &&
    !isTooLong &&
    !isAtLimitForSave &&
    !failsCustomCheck &&
    (isSentNow ? sentTextDiffers : !removedElsewhere && currentTrimmed !== "");

  const cannotDismiss =
    draft !== null &&
    !readOnly &&
    (isSentNow
      ? sentTextDiffers
      : removedElsewhere ||
        (currentTrimmed !== "" && (isTooLong || isAtLimitForSave || failsCustomCheck)) ||
        (effectiveSending && needsWriteOnClose));

  const isPendingForSend =
    draft !== null &&
    !readOnly &&
    !isSentNow &&
    draft.isNew &&
    !wasAutosaved &&
    currentStored === undefined &&
    currentTrimmed !== "" &&
    !isTooLong &&
    !isAtLimitForSave &&
    !failsCustomCheck;

  const reportProblem = useStableCallback((kind: CommentEditorProblem, active: Draft) => {
    setProblemState({ mailId: effectiveMailId, id: active.id, text: active.text, kind });
    onProblem?.(kind, active);
  });

  const clearProblem = useStableCallback(() => {
    setProblemState(null);
  });

  const hasActive = useStableCallback(() => draft !== null && discardedRef.current !== draft);

  const discard = useStableCallback(() => {
    savedRef.current = null;
    setSavedState(null);
    setKeptSentState(null);
    setProblemState(null);
    discardedRef.current = draft;
    onClose();
  });

  const getSaved = (forMailId: MailId | null, id: string): SavedCommentRecord | null =>
    savedRef.current !== null && savedRef.current.mailId === forMailId && savedRef.current.id === id
      ? savedRef.current
      : null;

  const readSentTextForSnapshot = (
    snap: EditorSnapshot<Draft>,
    active: Draft,
  ): string | undefined => {
    if (snap.sentText !== undefined) return snap.sentText(active.id);
    if (snap.isSent?.(active.id) === true) {
      return getSaved(snap.mailId, active.id)?.text ?? active.openedWith;
    }
    return undefined;
  };

  const commitAutosaveForSnapshot = (
    snap: EditorSnapshot<Draft>,
    updateState: boolean,
  ): boolean => {
    const active = snap.draft;
    if (active === null || discardedRef.current === active || snap.readOnly) return false;
    if (readSentTextForSnapshot(snap, active) !== undefined) return false;
    if (snap.sending) return false;
    const saved = getSaved(snap.mailId, active.id);
    const stored = snap.storedText(active.id);
    const trimmed = active.text.trim();
    if (trimmed === "") {
      if (saved !== null && stored !== undefined && stored === saved.text) {
        const reverted = active.isNew
          ? snap.remove(active)
          : snap.save(active, active.openedWith, { updateOnly: true });
        if (reverted) {
          savedRef.current = null;
          if (updateState) setSavedState(null);
        }
        return reverted;
      }
      return false;
    }
    if (active.text.length > MAIL_COMMENT_MAX_CHARS) return false;
    const updateOnly = !active.isNew || saved !== null;
    if (updateOnly && stored === undefined) return false;
    if (snap.canSaveDraft && !snap.canSaveDraft(active, trimmed)) return false;
    const baseline = saved !== null ? saved.text : active.openedWith.trim();
    if (trimmed === baseline) return false;
    if (!updateOnly && snap.atLimit) return false;
    const wrote = snap.save(active, trimmed, { updateOnly });
    if (wrote) {
      const nextSaved = { mailId: snap.mailId, id: active.id, text: trimmed };
      savedRef.current = nextSaved;
      if (updateState) setSavedState(nextSaved);
    }
    return wrote;
  };

  const currentSnapshot: EditorSnapshot<Draft> = {
    mailId: effectiveMailId,
    draft,
    sending: effectiveSending,
    readOnly,
    atLimit,
    storedText,
    sentText,
    isSent,
    canSaveDraft,
    save,
    remove,
    flushDraft,
  };

  const autosave = useStableCallback((): boolean =>
    commitAutosaveForSnapshot(currentSnapshot, true),
  );

  const saveAndClose = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft) return true;
    if (readOnly) {
      discard();
      return true;
    }
    const sentNow = readSentTextForSnapshot(currentSnapshot, draft);
    if (sentNow !== undefined) {
      const trimmed = draft.text.trim();
      if (trimmed === "" || trimmed === sentNow.trim()) {
        discard();
        return true;
      }
      reportProblem("sent", draft);
      return false;
    }
    const saved = getSaved(effectiveMailId, draft.id);
    const stored = storedText(draft.id);
    const trimmed = draft.text.trim();
    if (trimmed === "") {
      if (saved !== null && stored !== undefined && stored === saved.text) {
        if (effectiveSending) {
          reportProblem("sending", draft);
          return false;
        }
        const reverted = draft.isNew
          ? remove(draft)
          : save(draft, draft.openedWith, { updateOnly: true });
        if (!reverted) {
          reportProblem("refused", draft);
          return false;
        }
        discard();
        flushDraft?.();
        return true;
      }
      discard();
      return true;
    }
    if (draft.text.length > MAIL_COMMENT_MAX_CHARS) {
      reportProblem("too_long", draft);
      return false;
    }
    const updateOnly = !draft.isNew || saved !== null;
    if (updateOnly && stored === undefined) {
      reportProblem("removed", draft);
      return false;
    }
    if (canSaveDraft && !canSaveDraft(draft, trimmed)) {
      reportProblem("refused", draft);
      return false;
    }
    const baseline = saved !== null ? saved.text : draft.openedWith.trim();
    if (trimmed !== baseline) {
      if (effectiveSending) {
        reportProblem("sending", draft);
        return false;
      }
      if (!updateOnly && atLimit) {
        reportProblem("limit", draft);
        return false;
      }
      const wrote = save(draft, trimmed, { updateOnly });
      if (!wrote) {
        reportProblem(!updateOnly && atLimit ? "limit" : "refused", draft);
        return false;
      }
      const nextSaved = { mailId: effectiveMailId, id: draft.id, text: trimmed };
      savedRef.current = nextSaved;
      setSavedState(nextSaved);
    }
    discard();
    return true;
  });

  const saveExplicit = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft) return true;
    if (readOnly) {
      discard();
      return true;
    }
    const sentNow = readSentTextForSnapshot(currentSnapshot, draft);
    if (sentNow === undefined) return saveAndClose();
    const trimmed = draft.text.trim();
    if (trimmed === "" || trimmed === sentNow.trim()) {
      discard();
      return true;
    }
    if (effectiveSending) {
      reportProblem("sending", draft);
      return false;
    }
    if (draft.text.length > MAIL_COMMENT_MAX_CHARS) {
      reportProblem("too_long", draft);
      return false;
    }
    if (atLimit) {
      reportProblem("limit", draft);
      return false;
    }
    const freshDraft: Draft = {
      ...draft,
      id: (newId ?? uuidv4)(),
      isNew: true,
      openedWith: "",
    };
    if (canSaveDraft && !canSaveDraft(freshDraft, trimmed)) {
      reportProblem("refused", draft);
      return false;
    }
    const wrote = save(freshDraft, trimmed, { updateOnly: false });
    if (!wrote) {
      reportProblem(atLimit ? "limit" : "refused", draft);
      return false;
    }
    discard();
    flushDraft?.();
    return true;
  });

  const cancel = useStableCallback((): boolean => {
    if (draft === null || discardedRef.current === draft) return true;
    if (readOnly || readSentTextForSnapshot(currentSnapshot, draft) !== undefined) {
      discard();
      return true;
    }
    const saved = getSaved(effectiveMailId, draft.id);
    let reverted = false;
    if (saved !== null) {
      const stored = storedText(draft.id);
      if (stored !== undefined && stored === saved.text) {
        if (effectiveSending) {
          reportProblem("sending", draft);
          return false;
        }
        reverted = draft.isNew
          ? remove(draft)
          : save(draft, draft.openedWith, { updateOnly: true });
        if (!reverted) {
          reportProblem("refused", draft);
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
    if (autosave()) flushDraft?.();
  });
  const flushOnMailExit = useStableCallback((mailForEffect: MailId | null) => {
    const previous = snapshotByMailRef.current.get(mailForEffect);
    if (previous !== undefined) {
      if (commitAutosaveForSnapshot(previous, false)) previous.flushDraft?.();
      snapshotByMailRef.current.delete(mailForEffect);
    }
    if (savedRef.current?.mailId === mailForEffect) {
      savedRef.current = null;
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes an unsaved comment to its owning mail on background, delay, mail switch, or unmount
  useEffect(() => {
    const mailForEffect = effectiveMailId;
    const unregister = registerActiveEditor(() => {
      autosave();
    });
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") flushOnBackground();
    });
    return () => {
      subscription.remove();
      unregister?.();
      flushOnMailExit(mailForEffect);
    };
  }, [autosave, effectiveMailId, flushOnBackground, flushOnMailExit, registerActiveEditor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- snapshots the latest mail-bound editor callbacks so mail switches and unmounts flush to the previous mail
  useEffect(() => {
    snapshotByMailRef.current.set(effectiveMailId, currentSnapshot);
  });

  const draftId = draft?.id ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears autosave tracking once no comment draft is open or another comment opens
  useEffect(() => {
    if (
      draftId === null ||
      (savedRef.current !== null &&
        (savedRef.current.mailId !== effectiveMailId || savedRef.current.id !== draftId))
    ) {
      savedRef.current = null;
    }
  }, [draftId, effectiveMailId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the open comment editor once its id lands in a sent message with no newer text
  useEffect(() => {
    if (isSentNow && !keepOpenAfterSent && draft !== null) discard();
  }, [discard, draft, isSentNow, keepOpenAfterSent]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exposes pending comment state and pre-send settlement to MailComposer
  useEffect(() => {
    if (editorsContext === null) return;
    editorsContext.syncEditor(editorKey, {
      settle: saveAndClose,
      pending: isPendingForSend,
    });
  }, [editorKey, editorsContext, isPendingForSend, saveAndClose]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- removes this editor from MailCommentEditorsProvider on unmount
  useEffect(() => {
    if (editorsContext === null) return;
    return () => {
      editorsContext.syncEditor(editorKey, null);
    };
  }, [editorKey, editorsContext]);

  return {
    problem,
    wasAutosaved,
    removedElsewhere,
    sentElsewhere: isSentNow,
    hasUnsavedChanges,
    canSave,
    cannotDismiss,
    hasActive,
    autosave,
    save: saveExplicit,
    saveAndClose,
    settleBeforeSend: saveAndClose,
    cancel,
    discard,
    clearProblem,
  };
}
