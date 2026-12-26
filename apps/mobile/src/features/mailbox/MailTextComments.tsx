import {
  mailDocumentFile,
  mailDocumentsOf,
  mailDocumentTitleForComment,
} from "@t3tools/client-runtime/state/mailDocuments";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  canCommentOnMailTextTarget,
  isMailTextComment,
  type MailTextAnchor,
  type MailTextComment,
  mailTextCommentLabel,
  mailTextCommentsOn,
  mailTextSourceKey,
  type MailTextTarget,
  withMailTextComment,
  withMailTextCommentsBack,
  withoutMailTextComments,
  withUpdatedMailTextComment,
} from "@t3tools/client-runtime/state/mailTextComments";
import {
  isMarkdownDocumentName,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_DOCUMENT_MAX_BYTES,
  MAIL_REPLY_MAX_COMMENTS,
  type MailComment,
  type MailId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import * as Haptics from "expo-haptics";
import { part, plural, T, useGT, Var } from "gt-react-native";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
  type ViewInstance,
} from "react-native";
import type { RenderedTextChangeEvent } from "react-native-enriched-markdown";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import {
  SelectableMarkdownText,
  type MarkdownFileContextMenu,
  type MarkdownImageRenderer,
} from "../../native/SelectableMarkdownText";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  findMobileHeadingByHash,
  highlightsForRenderedText,
  isWebButtonMailFileHref,
  parseMailCommentDocument,
  resolveMobileTextComments,
  resolveSelectionInProseBlock,
  tableFitsAsGrid,
  type MailCommentDocument,
  type MailCommentEntry,
  type MailCommentHeadingBlock,
  type MailCommentProseBlock,
  type MailCommentTableBlock,
  type MailCommentTableCell,
  type MailCommentTableRow,
  type PassageMatchCandidate,
} from "./mailCommentBlocks";

const MAIL_COMMENT_TINT = {
  light: {
    passive: "rgba(59, 130, 246, 0.14)",
    active: "rgba(59, 130, 246, 0.28)",
    sent: "rgba(100, 116, 139, 0.14)",
  },
  dark: {
    passive: "rgba(96, 165, 250, 0.2)",
    active: "rgba(96, 165, 250, 0.36)",
    sent: "rgba(148, 163, 184, 0.2)",
  },
} as const;

type ActiveMobileTextEditor =
  | {
      readonly kind: "new";
      readonly id: string;
      readonly target: MailTextTarget;
      readonly anchor: MailTextAnchor;
    }
  | {
      readonly kind: "edit";
      readonly comment: MailTextComment;
    };

interface PassageChoiceRequest {
  readonly target: MailTextTarget;
  readonly quote: string;
  readonly choices: ReadonlyArray<PassageMatchCandidate>;
}

export interface DocumentScrollRequest {
  readonly seq: number;
  readonly file: string;
  readonly hash: string | null;
  readonly nonce: number;
}

export interface MailTextCommentsContextValue {
  readonly mailId: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly activeCommentId: string | null;
  readonly hasPendingComment: boolean;
  readonly settleBeforeSend: () => boolean;
  readonly saveNew: (
    target: MailTextTarget,
    anchor: MailTextAnchor,
    text: string,
    id?: string,
  ) => boolean;
  readonly update: (id: string, text: string) => boolean;
  readonly remove: (ids: ReadonlyArray<string>) => boolean;
  readonly putBack: (removed: ReadonlyArray<MailComment>) => boolean;
  readonly startNew: (target: MailTextTarget, anchor: MailTextAnchor) => void;
  readonly startPassageSelection: (
    target: MailTextTarget,
    quote: string,
    choices: ReadonlyArray<PassageMatchCandidate>,
  ) => void;
  readonly openEdit: (comment: MailTextComment) => void;
  readonly openComment: (commentId: string) => void;
  readonly selectedDocuments: ReadonlyMap<number, string>;
  readonly documentScrollRequest: DocumentScrollRequest | null;
  readonly selectDocument: (
    seq: number,
    file: string,
    options?: { readonly scroll?: boolean | undefined; readonly hash?: string | null | undefined },
  ) => void;
  readonly scrollToElement: (node: ViewInstance | null) => void;
  readonly scrollToBlock: (sourceKey: string, blockId: string) => boolean;
  readonly consumeScrollRequest: (nonce: number) => boolean;
  readonly registerBlockNode: (
    sourceKey: string,
    blockId: string,
    node: ViewInstance | null,
  ) => void;
  readonly registerSourceComments: (
    sourceKey: string,
    commentToBlockId: ReadonlyMap<string, string>,
  ) => void;
  readonly reportSourceUnavailable: (sourceKey: string, unavailable: boolean) => void;
}

const MailTextCommentsContext = createContext<MailTextCommentsContextValue | null>(null);

export function useOptionalMailTextComments(): MailTextCommentsContextValue | null {
  return useContext(MailTextCommentsContext);
}

export function useMailTextComments(): MailTextCommentsContextValue {
  const value = useContext(MailTextCommentsContext);
  if (value === null) {
    throw new Error("useMailTextComments needs a MailTextCommentsProvider around it.");
  }
  return value;
}

function formatAnchorLabel(
  gt: ReturnType<typeof useGT>,
  on: Pick<MailTextAnchor, "heading" | "quote"> &
    Partial<Pick<MailTextAnchor, "start" | "end" | "prefix">>,
  preferHeading = false,
): string {
  const parsed = mailTextCommentLabel(on);
  if (parsed.kind === "row") return gt`Row: ${{ row: parsed.label }}`;
  return preferHeading && on.heading?.trim() ? on.heading : parsed.label;
}

function formatTargetContext(
  gt: ReturnType<typeof useGT>,
  messages: ReadonlyArray<MailMessageView>,
  target: MailTextTarget,
  on: MailTextAnchor,
): string {
  const base = formatAnchorLabel(gt, on);
  const docTitle =
    target.file === null
      ? null
      : mailDocumentTitleForComment(messages, {
          seq: target.seq,
          on: { file: target.file },
        });
  if (!docTitle) return base;
  if (!base || base.trim() === docTitle.trim()) return docTitle;
  return `${docTitle} · ${base}`;
}

export function useMailTextCommentLabel(
  comment: MailComment,
  fallbackMessages?: ReadonlyArray<MailMessageView>,
): string | null {
  const ctx = useContext(MailTextCommentsContext);
  const gt = useGT();
  if (!isMailTextComment(comment)) return null;
  const base = formatAnchorLabel(gt, comment.on, true);
  const messages = ctx?.messages ?? fallbackMessages;
  const docTitle = messages ? mailDocumentTitleForComment(messages, comment) : null;
  if (!docTitle) return base;
  if (!base || base.trim() === docTitle.trim()) return docTitle;
  return `${docTitle} · ${base}`;
}

export function useMailTextCommentsSettlement(): {
  readonly hasPendingComment: boolean;
  readonly settleBeforeSend: () => boolean;
} {
  const ctx = useContext(MailTextCommentsContext);
  if (!ctx) return { hasPendingComment: false, settleBeforeSend: () => true };
  return {
    hasPendingComment: ctx.hasPendingComment,
    settleBeforeSend: ctx.settleBeforeSend,
  };
}

export function useWaitingTextComment(comment: MailComment) {
  const ctx = useContext(MailTextCommentsContext);
  const label = useMailTextCommentLabel(comment);
  if (!ctx || label === null) return null;
  return {
    label,
    open: () => ctx.openComment(comment.id),
  };
}

function triggerLongPressHaptic() {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
}

function findTextCommentById(
  messages: ReadonlyArray<MailMessageView>,
  comments: ReadonlyArray<MailComment>,
  commentId: string,
): { readonly comment: MailTextComment; readonly sent: boolean } | null {
  for (const candidate of comments) {
    if (isMailTextComment(candidate) && candidate.id === commentId) {
      return { comment: candidate, sent: false };
    }
  }
  for (const message of messages) {
    if (message.by !== "user") continue;
    for (const candidate of message.reply.comments) {
      if (isMailTextComment(candidate) && candidate.id === commentId) {
        return { comment: candidate, sent: true };
      }
    }
  }
  return null;
}

export function MailTextCommentsProvider(props: {
  readonly mailId: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly onChange: (update: (reply: MailReply) => MailReply) => boolean;
  readonly onFlushDraft?: (() => void) | undefined;
  readonly onRegisterEditor?: ((flush: () => void) => () => void) | undefined;
  readonly scrollToElement?: ((node: ViewInstance) => void) | undefined;
  readonly children: ReactNode;
}) {
  const {
    mailId,
    messages,
    comments,
    canComment,
    onChange,
    onFlushDraft,
    onRegisterEditor,
    scrollToElement,
    children,
  } = props;
  const gt = useGT();
  const [prevMailId, setPrevMailId] = useState(mailId);
  const [editor, setEditor] = useState<ActiveMobileTextEditor | null>(null);
  const [passageChoices, setPassageChoices] = useState<PassageChoiceRequest | null>(null);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [hasPendingComment, setHasPendingComment] = useState(false);
  const [selectedDocuments, setSelectedDocuments] = useState<ReadonlyMap<number, string>>(
    () => new Map(),
  );
  const [documentScrollRequest, setDocumentScrollRequest] = useState<DocumentScrollRequest | null>(
    null,
  );

  if (prevMailId !== mailId) {
    setPrevMailId(mailId);
    setEditor(null);
    setPassageChoices(null);
    setActiveCommentId(null);
    setHasPendingComment(false);
    setSelectedDocuments(new Map());
    setDocumentScrollRequest(null);
  }
  if (!canComment && passageChoices !== null) {
    setPassageChoices(null);
  }

  const pendingRef = useRef<{
    mailId: MailId;
    editor: ActiveMobileTextEditor | null;
    text: string;
    autosaved: boolean;
  }>({
    mailId,
    editor: null,
    text: "",
    autosaved: false,
  });
  const commitForMailRef = useRef<((forMailId: MailId) => boolean) | null>(null);
  const flushForMailRef = useRef<((forMailId: MailId) => void) | null>(null);
  const scrollNonceRef = useRef(0);
  const handledScrollNonceRef = useRef(0);
  const blockNodesRef = useRef<Map<string, ViewInstance>>(new Map());
  const commentBlockRef = useRef<Map<string, string>>(new Map());
  const unavailableSourcesRef = useRef<Set<string>>(new Set());
  const pendingJumpRef = useRef<{ mailId: MailId; key: string; commentId: string } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flushes any open comment editor to the previous mail's draft when switching mails or leaving the screen
  useEffect(() => {
    return () => {
      flushForMailRef.current?.(mailId);
    };
  }, [mailId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the open editor with the draft store and flushes when the app leaves foreground
  useEffect(() => {
    const unregister = onRegisterEditor?.(() => {
      commitForMailRef.current?.(mailId);
    });
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") flushForMailRef.current?.(mailId);
    });
    return () => {
      unregister?.();
      subscription.remove();
    };
  }, [mailId, onRegisterEditor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps per-mail draft flush callbacks bound to the active mail's draft updater
  useEffect(() => {
    const commitOpen = (forMailId: MailId): boolean => {
      const pending = pendingRef.current;
      const active = pending.editor;
      if (!active || pending.mailId !== forMailId || forMailId !== mailId || !canComment) {
        return false;
      }
      const savedText = active.kind === "edit" ? active.comment.text : "";
      const trimmed = pending.text.trim();
      if (trimmed.length === 0 || pending.text.length > MAIL_COMMENT_MAX_CHARS) return false;
      if (!pending.autosaved && trimmed === savedText.trim()) return false;
      if (active.kind === "edit") {
        if (!comments.some((comment) => comment.id === active.comment.id)) return false;
        let ran = false;
        let found = false;
        const applied = onChange((reply) => {
          ran = true;
          if (!reply.comments.some((comment) => comment.id === active.comment.id)) return reply;
          found = true;
          return withUpdatedMailTextComment(reply, active.comment.id, trimmed);
        });
        if (!applied || (ran && !found)) return false;
        pendingRef.current = { ...pending, autosaved: true };
        return true;
      }
      const alreadyPresent = comments.some((comment) => comment.id === active.id);
      if (
        !canCommentOnMailTextTarget(messages, active.target) ||
        (!alreadyPresent && comments.length >= MAIL_REPLY_MAX_COMMENTS)
      ) {
        return false;
      }
      const applied = onChange((reply) =>
        withMailTextComment(messages, reply, {
          id: active.id,
          ...active.target,
          ...active.anchor,
          text: trimmed,
        }),
      );
      if (!applied) return false;
      pendingRef.current = { ...pending, autosaved: true };
      return true;
    };

    commitForMailRef.current = commitOpen;
    flushForMailRef.current = (forMailId: MailId) => {
      if (commitOpen(forMailId)) onFlushDraft?.();
    };
  }, [canComment, comments, mailId, messages, onChange, onFlushDraft]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending-draft ref after the editor closes
  useEffect(() => {
    if (editor === null) {
      pendingRef.current = { mailId, editor: null, text: "", autosaved: false };
    }
  }, [editor, mailId]);

  const scrollNode = useStableCallback((node: ViewInstance | null) => {
    if (node) scrollToElement?.(node);
  });

  const scrollToBlock = useStableCallback((sourceKey: string, blockId: string): boolean => {
    const node = blockNodesRef.current.get(`${mailId}::${sourceKey}::${blockId}`);
    if (!node) return false;
    scrollToElement?.(node);
    return true;
  });

  const consumeScrollRequest = useStableCallback((nonce: number): boolean => {
    if (nonce <= handledScrollNonceRef.current) return false;
    handledScrollNonceRef.current = nonce;
    return true;
  });

  const selectDocument = (
    seq: number,
    file: string,
    options?: { readonly scroll?: boolean | undefined; readonly hash?: string | null | undefined },
  ) => {
    pendingJumpRef.current = null;
    setSelectedDocuments((current) => new Map(current).set(seq, file));
    if (options?.scroll || options?.hash) {
      scrollNonceRef.current += 1;
      setDocumentScrollRequest({
        seq,
        file,
        hash: options.hash ?? null,
        nonce: scrollNonceRef.current,
      });
    } else {
      setDocumentScrollRequest((current) => (current?.seq === seq ? null : current));
    }
  };

  const closeEditor = () => {
    pendingRef.current = { mailId, editor: null, text: "", autosaved: false };
    setEditor(null);
    setHasPendingComment(false);
  };

  const handleDraftChange = (text: string, validPendingNew: boolean) => {
    pendingRef.current = { ...pendingRef.current, text };
    setHasPendingComment(validPendingNew);
  };

  const saveNew = (
    target: MailTextTarget,
    anchor: MailTextAnchor,
    text: string,
    id = uuidv4(),
  ): boolean => {
    if (!canComment || !canCommentOnMailTextTarget(messages, target)) return false;
    const trimmed = text.trim();
    const alreadyPresent = comments.some((comment) => comment.id === id);
    if (
      trimmed.length === 0 ||
      text.length > MAIL_COMMENT_MAX_CHARS ||
      (!alreadyPresent && comments.length >= MAIL_REPLY_MAX_COMMENTS)
    ) {
      return false;
    }
    return onChange((reply) =>
      withMailTextComment(messages, reply, { id, ...target, ...anchor, text: trimmed }),
    );
  };

  const update = (id: string, text: string): boolean => {
    if (!canComment) return false;
    const trimmed = text.trim();
    if (trimmed.length === 0 || text.length > MAIL_COMMENT_MAX_CHARS) return false;
    if (!comments.some((comment) => comment.id === id)) return false;
    let ran = false;
    let found = false;
    const applied = onChange((reply) => {
      ran = true;
      if (!reply.comments.some((comment) => comment.id === id)) return reply;
      found = true;
      return withUpdatedMailTextComment(reply, id, trimmed);
    });
    return applied && (!ran || found);
  };

  const remove = (ids: ReadonlyArray<string>): boolean => {
    if (!canComment) return false;
    return onChange((reply) => withoutMailTextComments(reply, ids));
  };

  const putBack = (removed: ReadonlyArray<MailComment>): boolean => {
    if (!canComment) return false;
    return onChange((reply) => withMailTextCommentsBack(reply, removed));
  };

  const cancelEditor = () => {
    const pending = pendingRef.current;
    const active = pending.editor;
    if (active && pending.autosaved && pending.mailId === mailId) {
      if (active.kind === "new") {
        if (remove([active.id])) onFlushDraft?.();
      } else if (update(active.comment.id, active.comment.text)) {
        onFlushDraft?.();
      }
    }
    closeEditor();
  };

  const settleBeforeSend = useStableCallback((): boolean => {
    const pending = pendingRef.current;
    const active = pending.editor;
    if (!active) {
      pendingRef.current = { mailId, editor: null, text: "", autosaved: false };
      setHasPendingComment(false);
      return true;
    }
    const savedText = active.kind === "edit" ? active.comment.text : "";
    const trimmed = pending.text.trim();
    const changed = trimmed !== savedText.trim();
    if (!pending.autosaved && (!changed || trimmed.length === 0)) {
      closeEditor();
      return true;
    }
    if (!canComment) return false;
    if (trimmed.length === 0) {
      if (active.kind === "new") {
        if (!remove([active.id])) return false;
        onFlushDraft?.();
      } else if (!update(active.comment.id, active.comment.text)) {
        return false;
      }
      closeEditor();
      return true;
    }
    const tooLong = pending.text.length > MAIL_COMMENT_MAX_CHARS;
    const alreadyPresent =
      active.kind === "new" && comments.some((comment) => comment.id === active.id);
    const atLimit =
      active.kind === "new" && !alreadyPresent && comments.length >= MAIL_REPLY_MAX_COMMENTS;
    if (tooLong || atLimit) return false;
    const saved =
      active.kind === "edit"
        ? update(active.comment.id, trimmed)
        : saveNew(active.target, active.anchor, trimmed, active.id);
    if (!saved) return false;
    closeEditor();
    return true;
  });

  const warnCommentLimit = () => {
    Dialog.alert(
      gt`One reply takes ${{ count: MAIL_REPLY_MAX_COMMENTS }} comments`,
      gt`Send these first, then go on.`,
    );
  };

  const startNew = (target: MailTextTarget, anchor: MailTextAnchor) => {
    if (!canComment || !canCommentOnMailTextTarget(messages, target)) return;
    if (comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      warnCommentLimit();
      return;
    }
    if (!settleBeforeSend()) return;
    pendingJumpRef.current = null;
    const next: ActiveMobileTextEditor = { kind: "new", id: uuidv4(), target, anchor };
    pendingRef.current = { mailId, editor: next, text: "", autosaved: false };
    setPassageChoices(null);
    setActiveCommentId(null);
    setEditor(next);
    setHasPendingComment(false);
  };

  const startPassageSelection = (
    target: MailTextTarget,
    quote: string,
    choices: ReadonlyArray<PassageMatchCandidate>,
  ) => {
    if (!canComment || !canCommentOnMailTextTarget(messages, target)) return;
    if (comments.length >= MAIL_REPLY_MAX_COMMENTS) {
      warnCommentLimit();
      return;
    }
    if (choices.length === 0) {
      Dialog.alert(
        gt`Couldn't match that selection`,
        gt`Select text inside one paragraph, or long-press a heading or row.`,
      );
      return;
    }
    if (choices.length === 1) {
      startNew(target, choices[0]!.anchor);
      return;
    }
    if (!settleBeforeSend()) return;
    setPassageChoices({ target, quote, choices });
  };

  const openEdit = (comment: MailTextComment) => {
    if (!canComment) return;
    if (!settleBeforeSend()) return;
    pendingJumpRef.current = null;
    const next: ActiveMobileTextEditor = { kind: "edit", comment };
    pendingRef.current = { mailId, editor: next, text: comment.text, autosaved: false };
    setPassageChoices(null);
    setActiveCommentId(comment.id);
    setEditor(next);
    setHasPendingComment(false);
  };

  const focusMountedComment = useStableCallback((comment: MailTextComment, sent: boolean) => {
    setActiveCommentId(comment.id);
    const scopedCommentKey = `${mailId}::${comment.id}`;
    const blockKey = commentBlockRef.current.get(scopedCommentKey);
    const sourceKey = mailTextSourceKey({ seq: comment.seq, file: comment.on.file });
    const node =
      (blockKey ? blockNodesRef.current.get(blockKey) : undefined) ??
      blockNodesRef.current.get(`${mailId}::${sourceKey}::source`);
    if (node) scrollNode(node);
    if (!sent && canComment) openEdit(comment);
  });

  const openComment = (commentId: string) => {
    const found = findTextCommentById(messages, comments, commentId);
    pendingJumpRef.current = null;
    if (found === null) return;
    const { comment, sent } = found;
    const sourceKey = mailTextSourceKey({ seq: comment.seq, file: comment.on.file });
    const sourceMounted = blockNodesRef.current.has(`${mailId}::${sourceKey}::source`);
    if (!sourceMounted) {
      const message = messages.find((entry) => entry.seq === comment.seq);
      const { file } = comment.on;
      if (
        file !== null &&
        message?.by === "agent" &&
        mailDocumentsOf(message).some((doc) => doc.file === file)
      ) {
        const docFile = mailDocumentFile(message, file);
        const canLoadDocument =
          docFile !== undefined &&
          docFile.state === "here" &&
          docFile.bytes <= MAIL_DOCUMENT_MAX_BYTES &&
          isMarkdownDocumentName(docFile.name) &&
          !unavailableSourcesRef.current.has(`${mailId}::${sourceKey}`);
        selectDocument(comment.seq, file);
        if (canLoadDocument) {
          pendingJumpRef.current = { mailId, key: sourceKey, commentId };
          setActiveCommentId(comment.id);
          return;
        }
      }
      if (!sent && canComment) openEdit(comment);
      return;
    }
    focusMountedComment(comment, sent);
  };

  const registerBlockNode = useStableCallback(
    (sourceKey: string, blockId: string, node: ViewInstance | null) => {
      const key = `${mailId}::${sourceKey}::${blockId}`;
      if (node === null) blockNodesRef.current.delete(key);
      else blockNodesRef.current.set(key, node);
    },
  );

  const registerSourceComments = useStableCallback(
    (sourceKey: string, commentToBlockId: ReadonlyMap<string, string>) => {
      unavailableSourcesRef.current.delete(`${mailId}::${sourceKey}`);
      const prefix = `${mailId}::${sourceKey}::`;
      for (const [id, mapped] of commentBlockRef.current) {
        if (mapped.startsWith(prefix)) commentBlockRef.current.delete(id);
      }
      for (const [id, blockId] of commentToBlockId) {
        commentBlockRef.current.set(`${mailId}::${id}`, `${prefix}${blockId}`);
      }
      if (pendingJumpRef.current?.mailId === mailId && pendingJumpRef.current.key === sourceKey) {
        const pendingId = pendingJumpRef.current.commentId;
        pendingJumpRef.current = null;
        const found = findTextCommentById(messages, comments, pendingId);
        if (found) focusMountedComment(found.comment, found.sent);
      }
    },
  );

  const reportSourceUnavailable = useStableCallback((sourceKey: string, unavailable: boolean) => {
    const key = `${mailId}::${sourceKey}`;
    if (unavailable) {
      unavailableSourcesRef.current.add(key);
      if (pendingJumpRef.current?.mailId === mailId && pendingJumpRef.current.key === sourceKey) {
        const pendingId = pendingJumpRef.current.commentId;
        pendingJumpRef.current = null;
        const found = findTextCommentById(messages, comments, pendingId);
        if (found && !found.sent && canComment) openEdit(found.comment);
      }
    } else {
      unavailableSourcesRef.current.delete(key);
    }
  });

  const value: MailTextCommentsContextValue = {
    mailId,
    messages,
    comments,
    canComment,
    activeCommentId,
    hasPendingComment,
    settleBeforeSend,
    saveNew,
    update,
    remove,
    putBack,
    startNew,
    startPassageSelection,
    openEdit,
    openComment,
    selectedDocuments,
    documentScrollRequest,
    selectDocument,
    scrollToElement: scrollNode,
    scrollToBlock,
    consumeScrollRequest,
    registerBlockNode,
    registerSourceComments,
    reportSourceUnavailable,
  };

  return (
    <MailTextCommentsContext value={value}>
      {children}
      {passageChoices !== null ? (
        <PassageChoiceSheet
          request={passageChoices}
          onPick={(anchor) => startNew(passageChoices.target, anchor)}
          onClose={() => setPassageChoices(null)}
        />
      ) : null}
      {editor !== null ? (
        <CommentEditorSheet
          key={editor.kind === "edit" ? `edit:${editor.comment.id}` : `new:${editor.id}`}
          editor={editor}
          messages={messages}
          comments={comments}
          canComment={canComment}
          onDraftChange={handleDraftChange}
          onSave={(text) =>
            editor.kind === "edit"
              ? update(editor.comment.id, text)
              : saveNew(editor.target, editor.anchor, text, editor.id)
          }
          onDelete={editor.kind === "edit" ? () => remove([editor.comment.id]) : undefined}
          onOutsideDismiss={settleBeforeSend}
          onDone={closeEditor}
          onCancel={cancelEditor}
        />
      ) : null}
    </MailTextCommentsContext>
  );
}

function PassageChoiceSheet(props: {
  readonly request: PassageChoiceRequest;
  readonly onPick: (anchor: MailTextAnchor) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { request, onPick, onClose } = props;
  const total = request.choices.length;

  return (
    <Sheet title={gt`Choose passage`} onClose={onClose}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, gap: 12 }}
      >
        <ListSection>
          {request.choices.map((choice, position) => {
            const prefix = choice.anchor.prefix.trim();
            const suffix = choice.anchor.suffix.trim();
            const snippet = [
              prefix ? `…${prefix}` : "",
              choice.anchor.quote,
              suffix ? `${suffix}…` : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <ListActionRow
                key={`${choice.anchor.start}-${choice.anchor.end}`}
                label={snippet}
                detail={gt`${{ current: position + 1 }} / ${{ total }}`}
                onPress={() => onPick(choice.anchor)}
              />
            );
          })}
        </ListSection>
      </ScrollView>
    </Sheet>
  );
}

function CommentEditorSheet(props: {
  readonly editor: ActiveMobileTextEditor;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly onDraftChange: (text: string, validPendingNew: boolean) => void;
  readonly onSave: (text: string) => boolean;
  readonly onDelete?: (() => boolean) | undefined;
  readonly onOutsideDismiss: () => boolean;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const {
    editor,
    messages,
    comments,
    canComment,
    onDraftChange,
    onSave,
    onDelete,
    onOutsideDismiss,
    onDone,
  } = props;
  const [text, setText] = useState(editor.kind === "edit" ? editor.comment.text : "");
  const [removedOnSave, setRemovedOnSave] = useState(false);
  const isEdit = editor.kind === "edit";
  const target: MailTextTarget = isEdit
    ? { seq: editor.comment.seq, file: editor.comment.on.file }
    : editor.target;
  const anchor: MailTextAnchor = isEdit ? editor.comment.on : editor.anchor;
  const contextLabel = formatTargetContext(gt, messages, target, anchor);
  const trimmed = text.trim();
  const savedText = isEdit ? editor.comment.text.trim() : "";
  const hasUnsavedChange = trimmed.length > 0 && trimmed !== savedText;
  const commentExists = !isEdit || comments.some((comment) => comment.id === editor.comment.id);
  const alreadyPresent = !isEdit && comments.some((comment) => comment.id === editor.id);
  const tooLong = text.length > MAIL_COMMENT_MAX_CHARS;
  const atLimit = !isEdit && !alreadyPresent && comments.length >= MAIL_REPLY_MAX_COMMENTS;
  const showRemovedAlert = isEdit && (!commentExists || removedOnSave);
  const saveDisabled = !canComment || trimmed.length === 0 || tooLong || atLimit;
  const dismissDisabled =
    tooLong || atLimit || showRemovedAlert || (!canComment && hasUnsavedChange);
  const nearLimit = text.length > MAIL_COMMENT_MAX_CHARS - 200;
  const inputDirection = textDirection(text);
  const labelDirection = textDirection(contextLabel);

  const handleTextChange = (next: string) => {
    setText(next);
    if (removedOnSave && commentExists) setRemovedOnSave(false);
    const validPendingNew =
      !isEdit &&
      next.trim().length > 0 &&
      next.length <= MAIL_COMMENT_MAX_CHARS &&
      (alreadyPresent || comments.length < MAIL_REPLY_MAX_COMMENTS);
    onDraftChange(next, validPendingNew);
  };

  const handleSave = () => {
    if (saveDisabled) return;
    if (onSave(trimmed)) {
      onDone();
    } else if (isEdit) {
      setRemovedOnSave(true);
    }
  };

  return (
    <Sheet
      title={isEdit ? gt`Edit comment` : gt`Add comment`}
      dismissDisabled={dismissDisabled}
      onClose={() => {
        onOutsideDismiss();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1"
      >
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, gap: 14 }}
        >
          <View className="flex-row items-center gap-2 rounded-xl border border-border bg-card px-3 py-2">
            <View accessible={false} importantForAccessibility="no-hide-descendants">
              <SymbolView name="bubble.left" size={14} tintColorClassName="accent-primary" />
            </View>
            <Text
              textRole="footnote"
              numberOfLines={2}
              className="min-w-0 flex-1 font-t3-medium text-foreground"
              style={labelDirection ? { writingDirection: labelDirection } : undefined}
            >
              {contextLabel}
            </Text>
          </View>

          <View className="gap-1.5">
            <TextInput
              autoFocus
              multiline
              maxLength={MAIL_COMMENT_MAX_CHARS + 50}
              accessibilityLabel={gt`Comment on ${{ label: contextLabel }}`}
              placeholder={gt`Add a comment…`}
              placeholderTextColorClassName="accent-placeholder"
              selectionColorClassName="accent-focus/32"
              cursorColorClassName="accent-focus"
              selectionHandleColorClassName="accent-focus"
              value={text}
              onChangeText={handleTextChange}
              className="max-h-48 min-h-[104px] rounded-xl border border-input-border bg-input px-3.5 py-3 text-base text-foreground"
              style={
                inputDirection
                  ? { writingDirection: inputDirection, textAlignVertical: "top" }
                  : { textAlignVertical: "top" }
              }
            />
            {tooLong ? (
              <Text accessibilityRole="alert" textRole="caption" className="text-danger-foreground">
                <T>
                  Comments can contain up to{" "}
                  <Var>{MAIL_COMMENT_MAX_CHARS.toLocaleString(locale)}</Var> characters.
                </T>
              </Text>
            ) : nearLimit ? (
              <Text textRole="caption" className="text-right tabular-nums text-foreground-muted">
                {`${text.length.toLocaleString(locale)} / ${MAIL_COMMENT_MAX_CHARS.toLocaleString(locale)}`}
              </Text>
            ) : null}
            {atLimit ? (
              <Text accessibilityRole="alert" textRole="caption" className="text-danger-foreground">
                <T>
                  You can attach up to <Var>{MAIL_REPLY_MAX_COMMENTS}</Var> comments per reply.
                </T>
              </Text>
            ) : null}
            {showRemovedAlert ? (
              <Text accessibilityRole="alert" textRole="caption" className="text-danger-foreground">
                <T>This comment was removed elsewhere. Your text is still here.</T>
              </Text>
            ) : null}
          </View>

          <View className="flex-row items-center justify-between gap-2 pt-1">
            {onDelete ? (
              <Button
                label={gt`Delete`}
                accessibilityLabel={gt`Delete comment`}
                icon="trash"
                tone="danger"
                size="compact"
                disabled={!canComment || !commentExists}
                onPress={() => {
                  if (onDelete()) onDone();
                }}
              />
            ) : (
              <View />
            )}
            <View className="flex-row items-center gap-2">
              <Button label={gt`Cancel`} tone="secondary" size="compact" onPress={props.onCancel} />
              <Button
                label={gt({ context: "verb, saves the comment" })`Save`}
                tone="primary"
                size="compact"
                disabled={saveDisabled}
                onPress={handleSave}
              />
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Sheet>
  );
}

interface TableMarkdownCallbacks {
  readonly onLinkPress?: ((href: string) => void) | undefined;
  readonly renderImage?: MarkdownImageRenderer | undefined;
  readonly fileContextMenu?: ((href: string) => MarkdownFileContextMenu | undefined) | undefined;
  readonly onFileContextMenuAction?: ((href: string, actionId: string) => void) | undefined;
  readonly onImagePress?: ((href: string) => void) | undefined;
}

export function MailCommentableMarkdown(props: {
  readonly seq: number;
  readonly file: string | null;
  readonly message?: AgentMailMessage | undefined;
  readonly hasDocumentOpener?: boolean | undefined;
  readonly markdown: string;
  readonly onLinkPress?: (href: string) => void;
  readonly renderImage?: MarkdownImageRenderer;
  readonly fileContextMenu?: (href: string) => MarkdownFileContextMenu | undefined;
  readonly onFileContextMenuAction?: (href: string, actionId: string) => void;
  readonly onImagePress?: (href: string) => void;
  readonly onHashNotFound?: () => void;
}) {
  const ctx = useContext(MailTextCommentsContext);
  const {
    seq,
    file,
    message,
    hasDocumentOpener,
    markdown,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
    onHashNotFound,
  } = props;
  const styles = useMarkdownPreviewStyles();
  const { themeAppearance } = useAppearancePreferences();
  const sourceKey = mailTextSourceKey({ seq, file });
  const target: MailTextTarget = { seq, file };

  const omitLinkLabel = useMemo(() => {
    if (message === undefined) return undefined;
    const opener = hasDocumentOpener ?? true;
    return (href: string) => isWebButtonMailFileHref(message, href, opener);
  }, [hasDocumentOpener, message]);

  const doc = useMemo(
    () => parseMailCommentDocument(markdown, omitLinkLabel ? { omitLinkLabel } : undefined),
    [markdown, omitLinkLabel],
  );
  const entries = useMemo<ReadonlyArray<MailCommentEntry>>(() => {
    if (!ctx) return [];
    const region = mailTextCommentsOn(ctx.messages, ctx.comments, { seq, file });
    return [
      ...region.sent.map((comment) => ({ comment, sent: true })),
      ...region.waiting.map((comment) => ({ comment, sent: false })),
    ];
  }, [ctx, file, seq]);

  const resolved = useMemo(() => resolveMobileTextComments(doc, entries), [doc, entries]);

  const bindBlockNode = (blockId: string) => (node: ViewInstance | null) => {
    ctx?.registerBlockNode(sourceKey, blockId, node);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers resolved comment-to-block locations so tapping the comment strip scrolls straight to the block
  useEffect(() => {
    if (!ctx) return;
    ctx.registerSourceComments(sourceKey, resolved.commentBlockId);
  }, [ctx, resolved.commentBlockId, sourceKey]);

  const onHashFallback = useStableCallback(() => onHashNotFound?.());
  const scrollRequest = ctx?.documentScrollRequest ?? null;
  const scrollToBlock = ctx?.scrollToBlock;
  const consumeScrollRequest = ctx?.consumeScrollRequest;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls to the requested heading anchor when a document hash link opens
  useEffect(() => {
    if (
      scrollRequest === null ||
      scrollRequest.seq !== seq ||
      scrollRequest.file !== file ||
      scrollRequest.hash === null ||
      !consumeScrollRequest?.(scrollRequest.nonce)
    ) {
      return;
    }
    const heading = findMobileHeadingByHash(doc.blocks, scrollRequest.hash);
    if (!heading || !scrollToBlock?.(sourceKey, heading.id)) {
      onHashFallback();
    }
  }, [
    consumeScrollRequest,
    doc.blocks,
    file,
    onHashFallback,
    scrollRequest,
    scrollToBlock,
    seq,
    sourceKey,
  ]);

  const highlightColors = MAIL_COMMENT_TINT[themeAppearance === "dark" ? "dark" : "light"];

  if (doc.blocks.length === 0) {
    return (
      <View ref={bindBlockNode("source")} collapsable={false}>
        <SelectableMarkdownText
          markdown={markdown}
          textStyle={styles.nativeTextStyle}
          writingDirection={markdownProseDirection(markdown)}
          onLinkPress={onLinkPress}
          renderImage={renderImage}
          fileContextMenu={fileContextMenu}
          onFileContextMenuAction={onFileContextMenuAction}
          onImagePress={onImagePress}
        />
        {resolved.unresolved.length > 0 ? (
          <InlineCommentList
            entries={resolved.unresolved}
            showLabel
            canComment={ctx?.canComment === true}
            activeCommentId={ctx?.activeCommentId ?? null}
            onEdit={ctx?.openEdit}
            onRemove={ctx ? (id) => ctx.remove([id]) : undefined}
          />
        ) : null}
      </View>
    );
  }

  return (
    <View ref={bindBlockNode("source")} collapsable={false} className="gap-2">
      {doc.blocks.map((block) => {
        if (block.kind === "heading") {
          return (
            <HeadingBlockView
              key={block.id}
              block={block}
              target={target}
              entries={resolved.headingComments.get(block.id) ?? []}
              canComment={ctx?.canComment === true}
              activeCommentId={ctx?.activeCommentId ?? null}
              nodeRef={bindBlockNode(block.id)}
              onLinkPress={onLinkPress}
              renderImage={renderImage}
              fileContextMenu={fileContextMenu}
              onFileContextMenuAction={onFileContextMenuAction}
              onImagePress={onImagePress}
              onStartComment={ctx ? (anchor) => ctx.startNew(target, anchor) : undefined}
              onEdit={ctx?.openEdit}
              onRemove={ctx ? (id) => ctx.remove([id]) : undefined}
            />
          );
        }
        if (block.kind === "table") {
          return (
            <TableBlockView
              key={block.id}
              block={block}
              rowComments={resolved.rowComments}
              tableComments={resolved.tableComments.get(block.id) ?? []}
              canComment={ctx?.canComment === true}
              activeCommentId={ctx?.activeCommentId ?? null}
              bindNode={bindBlockNode}
              onLinkPress={onLinkPress}
              renderImage={renderImage}
              fileContextMenu={fileContextMenu}
              onFileContextMenuAction={onFileContextMenuAction}
              onImagePress={onImagePress}
              onStartComment={ctx ? (anchor) => ctx.startNew(target, anchor) : undefined}
              onEdit={ctx?.openEdit}
              onRemove={ctx ? (id) => ctx.remove([id]) : undefined}
            />
          );
        }
        return (
          <ProseBlockView
            key={block.id}
            doc={doc}
            block={block}
            entries={resolved.proseComments.get(block.id) ?? []}
            canComment={ctx?.canComment === true}
            activeCommentId={ctx?.activeCommentId ?? null}
            highlightColors={highlightColors}
            nodeRef={bindBlockNode(block.id)}
            onLinkPress={onLinkPress}
            renderImage={renderImage}
            fileContextMenu={fileContextMenu}
            onFileContextMenuAction={onFileContextMenuAction}
            onImagePress={onImagePress}
            onSelectPassage={
              ctx
                ? (quote, choices) => ctx.startPassageSelection(target, quote, choices)
                : undefined
            }
            onEdit={ctx?.openEdit}
            onRemove={ctx ? (id) => ctx.remove([id]) : undefined}
          />
        );
      })}
      {resolved.unresolved.length > 0 ? (
        <View className="pt-1">
          <InlineCommentList
            entries={resolved.unresolved}
            showLabel
            canComment={ctx?.canComment === true}
            activeCommentId={ctx?.activeCommentId ?? null}
            onEdit={ctx?.openEdit}
            onRemove={ctx ? (id) => ctx.remove([id]) : undefined}
          />
        </View>
      ) : null}
    </View>
  );
}

function HeadingBlockView(
  props: TableMarkdownCallbacks & {
    readonly block: MailCommentHeadingBlock;
    readonly target: MailTextTarget;
    readonly entries: ReadonlyArray<MailCommentEntry>;
    readonly canComment: boolean;
    readonly activeCommentId: string | null;
    readonly nodeRef: (node: ViewInstance | null) => void;
    readonly onStartComment?: ((anchor: MailTextAnchor) => void) | undefined;
    readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
    readonly onRemove?: ((id: string) => void) | undefined;
  },
) {
  const gt = useGT();
  const styles = useMarkdownPreviewStyles();
  const {
    block,
    entries,
    canComment,
    activeCommentId,
    nodeRef,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
    onStartComment,
    onEdit,
    onRemove,
  } = props;
  const headingSize =
    styles.nativeTextStyle.headingFontSizes?.[block.depth - 1] ??
    styles.nativeTextStyle.fontSize * (1.5 - block.depth * 0.08);
  const labelText = block.displayText || block.text || gt`Section`;
  const direction = textDirection(block.displayText || block.text);
  const headingTextStyle = useMemo(
    () => ({
      ...styles.nativeTextStyle,
      color: styles.nativeTextStyle.strongColor,
      fontFamily: styles.nativeTextStyle.headingFontFamily,
      fontSize: headingSize,
      lineHeight: headingSize * 1.32,
    }),
    [headingSize, styles.nativeTextStyle],
  );
  const waitingCount = entries.filter(({ sent }) => !sent).length;
  const totalCount = entries.length;
  const isHighlighted = entries.some(({ comment }) => comment.id === activeCommentId);

  const startComment = () => {
    if (!canComment || !onStartComment) return;
    onStartComment(block.anchor);
  };

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    if (event.nativeEvent.actionName === "comment") startComment();
  };

  return (
    <View ref={nodeRef} collapsable={false} className="gap-2 pt-2">
      <Pressable
        accessibilityRole="header"
        accessibilityLabel={
          totalCount > 0
            ? `${labelText}, ${gt`${plural(
                { count: totalCount },
                {
                  one: part`${{ count: totalCount }} section comment`,
                  other: part`${{ count: totalCount }} section comments`,
                },
              )}`}`
            : labelText
        }
        accessibilityHint={canComment ? gt`Long press to comment on this section` : undefined}
        accessibilityActions={
          canComment ? [{ name: "comment", label: gt`Comment on section` }] : undefined
        }
        onAccessibilityAction={canComment ? handleAccessibilityAction : undefined}
        onLongPress={
          canComment
            ? () => {
                triggerLongPressHaptic();
                startComment();
              }
            : undefined
        }
        className={cn(
          "flex-row flex-wrap items-center justify-between gap-x-2.5 gap-y-1 rounded-lg py-0.5",
          isHighlighted && "bg-primary/12 px-1.5",
          canComment && "active:opacity-75",
        )}
      >
        {block.hasRichContent && block.markdown.length > 0 ? (
          <View className="min-w-0 flex-1">
            <SelectableMarkdownText
              markdown={block.markdown}
              textStyle={headingTextStyle}
              writingDirection={direction ?? markdownProseDirection(block.markdown)}
              onLinkPress={onLinkPress}
              renderImage={renderImage}
              fileContextMenu={fileContextMenu}
              onFileContextMenuAction={onFileContextMenuAction}
              onImagePress={onImagePress}
            />
          </View>
        ) : (
          <Text
            selectable
            className="min-w-0 shrink font-t3-bold"
            style={{
              color: styles.nativeTextStyle.strongColor,
              fontFamily: styles.nativeTextStyle.headingFontFamily,
              fontSize: headingSize,
              lineHeight: headingSize * 1.32,
              ...(direction ? { writingDirection: direction } : {}),
            }}
          >
            {block.text}
          </Text>
        )}
        {totalCount > 0 ? (
          <View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            className={cn(
              "shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5",
              waitingCount > 0 ? "bg-primary/14" : "bg-subtle",
            )}
          >
            <SymbolView
              name="bubble.left"
              size={11}
              tintColorClassName={waitingCount > 0 ? "accent-primary" : "accent-icon-muted"}
            />
            <Text
              textRole="caption"
              numberOfLines={1}
              className={cn(
                "font-t3-semibold tabular-nums",
                waitingCount > 0 ? "text-primary-text" : "text-foreground-muted",
              )}
            >
              {gt`${plural(
                { count: totalCount },
                {
                  one: part`${{ count: totalCount }} section comment`,
                  other: part`${{ count: totalCount }} section comments`,
                },
              )}`}
            </Text>
          </View>
        ) : null}
      </Pressable>

      {totalCount > 0 ? (
        <InlineCommentList
          entries={entries}
          showLabel={false}
          canComment={canComment}
          activeCommentId={activeCommentId}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ) : null}
    </View>
  );
}

function ProseBlockView(props: {
  readonly doc: MailCommentDocument;
  readonly block: MailCommentProseBlock;
  readonly entries: ReadonlyArray<MailCommentEntry>;
  readonly canComment: boolean;
  readonly activeCommentId: string | null;
  readonly highlightColors: {
    readonly passive: string;
    readonly active: string;
    readonly sent: string;
  };
  readonly nodeRef: (node: ViewInstance | null) => void;
  readonly onLinkPress?: (href: string) => void;
  readonly renderImage?: MarkdownImageRenderer;
  readonly fileContextMenu?: (href: string) => MarkdownFileContextMenu | undefined;
  readonly onFileContextMenuAction?: (href: string, actionId: string) => void;
  readonly onImagePress?: (href: string) => void;
  readonly onSelectPassage?:
    | ((quote: string, choices: ReadonlyArray<PassageMatchCandidate>) => void)
    | undefined;
  readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
  readonly onRemove?: ((id: string) => void) | undefined;
}) {
  const styles = useMarkdownPreviewStyles();
  const {
    doc,
    block,
    entries,
    canComment,
    activeCommentId,
    highlightColors,
    nodeRef,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
    onSelectPassage,
    onEdit,
    onRemove,
  } = props;
  const [rendered, setRendered] = useState<RenderedTextChangeEvent | null>(null);
  const highlights = useMemo(
    () =>
      rendered
        ? highlightsForRenderedText(rendered.text, entries, activeCommentId, highlightColors, block)
        : undefined,
    [activeCommentId, block, entries, highlightColors, rendered],
  );

  const handleCommentSelection = (selection: {
    readonly text: string;
    readonly start: number;
    readonly end: number;
  }) => {
    if (!canComment || !onSelectPassage) return;
    const choices = resolveSelectionInProseBlock(doc, block, selection, rendered);
    onSelectPassage(selection.text.trim(), choices);
  };

  return (
    <View ref={nodeRef} collapsable={false} className="gap-1.5">
      <SelectableMarkdownText
        markdown={block.markdown}
        textStyle={styles.nativeTextStyle}
        writingDirection={markdownProseDirection(block.markdown)}
        onLinkPress={onLinkPress}
        renderImage={renderImage}
        fileContextMenu={fileContextMenu}
        onFileContextMenuAction={onFileContextMenuAction}
        onImagePress={onImagePress}
        onCommentSelection={canComment ? handleCommentSelection : undefined}
        highlights={highlights}
        onRenderedTextChange={setRendered}
      />
      {entries.length > 0 ? (
        <InlineCommentList
          entries={entries}
          showLabel
          canComment={canComment}
          activeCommentId={activeCommentId}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ) : null}
    </View>
  );
}

function TableCellContent(
  props: TableMarkdownCallbacks & {
    readonly cell: MailCommentTableCell;
    readonly textRole: "caption" | "footnote";
    readonly className?: string | undefined;
    readonly textAlign?: "left" | "center" | "right" | undefined;
    readonly numberOfLines?: number | undefined;
    readonly bold?: boolean | undefined;
    readonly suffix?: string | undefined;
  },
) {
  const styles = useMarkdownPreviewStyles();
  const {
    cell,
    textRole,
    className,
    textAlign,
    numberOfLines,
    bold,
    suffix,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
  } = props;
  const direction = textDirection(cell.displayPlain || cell.plain);
  const cellTextStyle = useMemo(() => {
    const size = textRole === "caption" ? 12 : 13;
    return {
      ...styles.nativeTextStyle,
      fontSize: size,
      lineHeight: Math.round(size * 1.4),
      ...(bold ? { color: styles.nativeTextStyle.strongColor } : {}),
    };
  }, [bold, styles.nativeTextStyle, textRole]);

  if (cell.hasRichContent && cell.sourceMarkdown.length > 0) {
    return (
      <View className={cn("min-w-0", className)}>
        <SelectableMarkdownText
          markdown={cell.sourceMarkdown}
          textStyle={cellTextStyle}
          writingDirection={direction ?? markdownProseDirection(cell.sourceMarkdown)}
          onLinkPress={onLinkPress}
          renderImage={renderImage}
          fileContextMenu={fileContextMenu}
          onFileContextMenuAction={onFileContextMenuAction}
          onImagePress={onImagePress}
        />
      </View>
    );
  }

  const text = suffix && cell.plain ? `${cell.plain}${suffix}` : cell.plain;
  return (
    <Text
      selectable
      textRole={textRole}
      numberOfLines={numberOfLines}
      className={className}
      style={{
        ...(textAlign ? { textAlign } : {}),
        ...(direction ? { writingDirection: direction } : {}),
      }}
    >
      {text}
    </Text>
  );
}

function TableBlockView(
  props: TableMarkdownCallbacks & {
    readonly block: MailCommentTableBlock;
    readonly rowComments: ReadonlyMap<string, ReadonlyArray<MailCommentEntry>>;
    readonly tableComments: ReadonlyArray<MailCommentEntry>;
    readonly canComment: boolean;
    readonly activeCommentId: string | null;
    readonly bindNode: (blockId: string) => (node: ViewInstance | null) => void;
    readonly onStartComment?: ((anchor: MailTextAnchor) => void) | undefined;
    readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
    readonly onRemove?: ((id: string) => void) | undefined;
  },
) {
  const { width: windowWidth } = useWindowDimensions();
  const [containerWidth, setContainerWidth] = useState(0);
  const {
    block,
    rowComments,
    tableComments,
    canComment,
    activeCommentId,
    bindNode,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
    onStartComment,
    onEdit,
    onRemove,
  } = props;
  const effectiveWidth =
    containerWidth > 0 ? containerWidth : Math.max(240, Math.min(windowWidth - 32, 720));
  const useGrid = tableFitsAsGrid(block, effectiveWidth);

  return (
    <View
      ref={bindNode(block.id)}
      collapsable={false}
      className="my-1 gap-2.5"
      onLayout={(event) => {
        const nextWidth = event.nativeEvent.layout.width;
        if (nextWidth > 0 && Math.abs(nextWidth - containerWidth) >= 1) {
          setContainerWidth(nextWidth);
        }
      }}
    >
      {useGrid ? (
        <CompactTableGrid
          block={block}
          rowComments={rowComments}
          canComment={canComment}
          activeCommentId={activeCommentId}
          bindNode={bindNode}
          onLinkPress={onLinkPress}
          renderImage={renderImage}
          fileContextMenu={fileContextMenu}
          onFileContextMenuAction={onFileContextMenuAction}
          onImagePress={onImagePress}
          onStartComment={onStartComment}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ) : block.rows.length === 0 && block.headers.length > 0 ? (
        <View className="flex-row flex-wrap gap-x-3 gap-y-1.5 rounded-xl border border-border bg-subtle/70 px-3.5 py-2.5">
          {block.headers.map((header) => (
            <TableCellContent
              key={header.key}
              cell={header}
              textRole="caption"
              bold
              className="font-t3-semibold text-foreground"
              onLinkPress={onLinkPress}
              renderImage={renderImage}
              fileContextMenu={fileContextMenu}
              onFileContextMenuAction={onFileContextMenuAction}
              onImagePress={onImagePress}
            />
          ))}
        </View>
      ) : (
        <View className="gap-2.5">
          {block.rows.map((row) => (
            <StackedTableRowCard
              key={row.id}
              headers={block.headers}
              row={row}
              entries={rowComments.get(row.id) ?? []}
              canComment={canComment}
              activeCommentId={activeCommentId}
              nodeRef={bindNode(row.id)}
              onLinkPress={onLinkPress}
              renderImage={renderImage}
              fileContextMenu={fileContextMenu}
              onFileContextMenuAction={onFileContextMenuAction}
              onImagePress={onImagePress}
              onStartComment={onStartComment}
              onEdit={onEdit}
              onRemove={onRemove}
            />
          ))}
        </View>
      )}

      {tableComments.length > 0 ? (
        <InlineCommentList
          entries={tableComments}
          showLabel
          canComment={canComment}
          activeCommentId={activeCommentId}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ) : null}
    </View>
  );
}

function CompactTableGrid(
  props: TableMarkdownCallbacks & {
    readonly block: MailCommentTableBlock;
    readonly rowComments: ReadonlyMap<string, ReadonlyArray<MailCommentEntry>>;
    readonly canComment: boolean;
    readonly activeCommentId: string | null;
    readonly bindNode: (blockId: string) => (node: ViewInstance | null) => void;
    readonly onStartComment?: ((anchor: MailTextAnchor) => void) | undefined;
    readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
    readonly onRemove?: ((id: string) => void) | undefined;
  },
) {
  const gt = useGT();
  const {
    block,
    rowComments,
    canComment,
    activeCommentId,
    bindNode,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
    onStartComment,
    onEdit,
    onRemove,
  } = props;

  return (
    <View className="overflow-hidden rounded-xl border border-border bg-card">
      <View className="flex-row bg-subtle/70 px-3 py-2">
        {block.headers.map((header, colIndex) => (
          <TableCellContent
            key={header.key}
            cell={header}
            textRole="caption"
            numberOfLines={1}
            bold
            className="min-w-0 flex-1 px-1 font-t3-semibold text-foreground"
            textAlign={
              block.alignments[colIndex] === "right"
                ? "right"
                : block.alignments[colIndex] === "center"
                  ? "center"
                  : undefined
            }
            onLinkPress={onLinkPress}
            renderImage={renderImage}
            fileContextMenu={fileContextMenu}
            onFileContextMenuAction={onFileContextMenuAction}
            onImagePress={onImagePress}
          />
        ))}
      </View>

      {block.rows.map((row) => {
        const entries = rowComments.get(row.id) ?? [];
        const waitingCount = entries.filter(({ sent }) => !sent).length;
        const isActive = entries.some(({ comment }) => comment.id === activeCommentId);
        const rowSummary = row.cells
          .map((cell, colIndex) => {
            const header = block.headers[colIndex]?.displayPlain || block.headers[colIndex]?.plain;
            const value = cell.displayPlain || cell.plain;
            return header ? `${header}: ${value}` : value;
          })
          .filter(Boolean)
          .join(", ");

        const startComment = () => {
          if (!canComment || !onStartComment) return;
          onStartComment(row.anchor);
        };

        return (
          <View
            key={row.id}
            ref={bindNode(row.id)}
            collapsable={false}
            style={{ borderTopWidth: StyleSheet.hairlineWidth }}
            className="border-border"
          >
            <Pressable
              accessibilityRole={canComment ? "button" : "text"}
              accessibilityLabel={rowSummary}
              accessibilityHint={canComment ? gt`Long press to comment on this row` : undefined}
              accessibilityActions={
                canComment ? [{ name: "comment", label: gt`Comment on row` }] : undefined
              }
              onAccessibilityAction={
                canComment
                  ? (event) => {
                      if (event.nativeEvent.actionName === "comment") startComment();
                    }
                  : undefined
              }
              onLongPress={
                canComment
                  ? () => {
                      triggerLongPressHaptic();
                      startComment();
                    }
                  : undefined
              }
              className={cn(
                "flex-row items-center px-3 py-2.5",
                isActive
                  ? "bg-primary/14"
                  : waitingCount > 0
                    ? "bg-primary/[0.06]"
                    : entries.length > 0
                      ? "bg-subtle/40"
                      : undefined,
                canComment && "active:bg-subtle/60",
              )}
            >
              {row.cells.map((cell, colIndex) => (
                <TableCellContent
                  key={cell.key}
                  cell={cell}
                  textRole="footnote"
                  bold={colIndex === 0}
                  className={cn(
                    "min-w-0 flex-1 px-1",
                    colIndex === 0 ? "font-t3-medium text-foreground" : "text-foreground-secondary",
                  )}
                  textAlign={
                    block.alignments[colIndex] === "right"
                      ? "right"
                      : block.alignments[colIndex] === "center"
                        ? "center"
                        : undefined
                  }
                  onLinkPress={onLinkPress}
                  renderImage={renderImage}
                  fileContextMenu={fileContextMenu}
                  onFileContextMenuAction={onFileContextMenuAction}
                  onImagePress={onImagePress}
                />
              ))}
            </Pressable>
            {entries.length > 0 ? (
              <EmbeddedCommentBand
                entries={entries}
                canComment={canComment}
                activeCommentId={activeCommentId}
                onEdit={onEdit}
                onRemove={onRemove}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function StackedTableRowCard(
  props: TableMarkdownCallbacks & {
    readonly headers: MailCommentTableBlock["headers"];
    readonly row: MailCommentTableRow;
    readonly entries: ReadonlyArray<MailCommentEntry>;
    readonly canComment: boolean;
    readonly activeCommentId: string | null;
    readonly nodeRef: (node: ViewInstance | null) => void;
    readonly onStartComment?: ((anchor: MailTextAnchor) => void) | undefined;
    readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
    readonly onRemove?: ((id: string) => void) | undefined;
  },
) {
  const gt = useGT();
  const {
    headers,
    row,
    entries,
    canComment,
    activeCommentId,
    nodeRef,
    onLinkPress,
    renderImage,
    fileContextMenu,
    onFileContextMenuAction,
    onImagePress,
    onStartComment,
    onEdit,
    onRemove,
  } = props;
  const firstHeader = headers[0];
  const firstCell = row.cells[0];
  const detailPairs = row.cells.slice(1).map((cell, offset) => ({
    key: cell.key,
    header: headers[offset + 1],
    cell,
  }));
  const waitingCount = entries.filter(({ sent }) => !sent).length;
  const totalCount = entries.length;
  const isActive = entries.some(({ comment }) => comment.id === activeCommentId);
  const firstHeaderLabel = firstHeader?.displayPlain || firstHeader?.plain || "";
  const firstValueLabel = firstCell?.displayPlain || firstCell?.plain || "";
  const titleSummary =
    firstHeaderLabel && firstValueLabel
      ? `${firstHeaderLabel}: ${firstValueLabel}`
      : firstValueLabel || firstHeaderLabel;
  const rowLabel = [
    titleSummary,
    ...detailPairs.map(({ header, cell }) => {
      const headerLabel = header?.displayPlain || header?.plain || "";
      const valueLabel = cell.displayPlain || cell.plain;
      return headerLabel ? `${headerLabel}: ${valueLabel}` : valueLabel;
    }),
    totalCount > 0
      ? gt`${plural(
          { count: totalCount },
          {
            one: part`${{ count: totalCount }} comment`,
            other: part`${{ count: totalCount }} comments`,
          },
        )}`
      : "",
  ]
    .filter(Boolean)
    .join(", ");

  const startComment = () => {
    if (!canComment || !onStartComment) return;
    onStartComment(row.anchor);
  };

  return (
    <View
      ref={nodeRef}
      collapsable={false}
      className={cn(
        "overflow-hidden rounded-xl border bg-card",
        isActive ? "border-primary" : waitingCount > 0 ? "border-primary/45" : "border-border",
      )}
    >
      <Pressable
        accessibilityRole={canComment ? "button" : "text"}
        accessibilityLabel={rowLabel}
        accessibilityHint={canComment ? gt`Long press to comment on this row` : undefined}
        accessibilityActions={
          canComment ? [{ name: "comment", label: gt`Comment on row` }] : undefined
        }
        onAccessibilityAction={
          canComment
            ? (event) => {
                if (event.nativeEvent.actionName === "comment") startComment();
              }
            : undefined
        }
        onLongPress={
          canComment
            ? () => {
                triggerLongPressHaptic();
                startComment();
              }
            : undefined
        }
        className={cn("gap-1.5 px-3.5 py-3", canComment && "active:bg-subtle/50")}
      >
        <View className="flex-row items-start justify-between gap-2">
          <View className="min-w-0 flex-1 gap-0.5">
            {firstHeader && (firstHeader.plain || firstHeader.hasRichContent) ? (
              <TableCellContent
                cell={firstHeader}
                textRole="caption"
                className="font-t3-medium text-foreground-muted"
                onLinkPress={onLinkPress}
                renderImage={renderImage}
                fileContextMenu={fileContextMenu}
                onFileContextMenuAction={onFileContextMenuAction}
                onImagePress={onImagePress}
              />
            ) : null}
            {firstCell ? (
              <TableCellContent
                cell={firstCell}
                textRole="footnote"
                bold
                className="font-t3-semibold text-foreground"
                onLinkPress={onLinkPress}
                renderImage={renderImage}
                fileContextMenu={fileContextMenu}
                onFileContextMenuAction={onFileContextMenuAction}
                onImagePress={onImagePress}
              />
            ) : null}
          </View>
          {totalCount > 0 ? (
            <View
              accessible={false}
              importantForAccessibility="no-hide-descendants"
              className={cn(
                "shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5",
                waitingCount > 0 ? "bg-primary/14" : "bg-subtle",
              )}
            >
              <SymbolView
                name="bubble.left"
                size={11}
                tintColorClassName={waitingCount > 0 ? "accent-primary" : "accent-icon-muted"}
              />
              <Text
                textRole="caption"
                numberOfLines={1}
                className={cn(
                  "font-t3-semibold tabular-nums",
                  waitingCount > 0 ? "text-primary-text" : "text-foreground-muted",
                )}
              >
                {gt`${plural(
                  { count: totalCount },
                  {
                    one: part`${{ count: totalCount }} comment`,
                    other: part`${{ count: totalCount }} comments`,
                  },
                )}`}
              </Text>
            </View>
          ) : null}
        </View>

        {detailPairs.length > 0 ? (
          <View className="gap-1 pt-0.5">
            {detailPairs.map(({ key, header, cell }) => {
              const hasHeader = Boolean(header && (header.plain || header.hasRichContent));
              const hasValue = Boolean(cell.plain || cell.hasRichContent);
              if (!hasHeader && !hasValue) return null;
              const stackVertically = cell.hasImage || Boolean(header?.hasRichContent);
              return (
                <View
                  key={key}
                  className={stackVertically ? "gap-1" : "flex-row items-baseline gap-1.5"}
                >
                  {hasHeader && header ? (
                    <TableCellContent
                      cell={header}
                      textRole="caption"
                      suffix={stackVertically ? undefined : ":"}
                      className="shrink-0 font-t3-medium text-foreground-muted"
                      onLinkPress={onLinkPress}
                      renderImage={renderImage}
                      fileContextMenu={fileContextMenu}
                      onFileContextMenuAction={onFileContextMenuAction}
                      onImagePress={onImagePress}
                    />
                  ) : null}
                  {hasValue ? (
                    <TableCellContent
                      cell={cell}
                      textRole="caption"
                      className="min-w-0 flex-1 text-foreground-secondary"
                      onLinkPress={onLinkPress}
                      renderImage={renderImage}
                      fileContextMenu={fileContextMenu}
                      onFileContextMenuAction={onFileContextMenuAction}
                      onImagePress={onImagePress}
                    />
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}
      </Pressable>

      {totalCount > 0 ? (
        <EmbeddedCommentBand
          entries={entries}
          canComment={canComment}
          activeCommentId={activeCommentId}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ) : null}
    </View>
  );
}

function EmbeddedCommentBand(props: {
  readonly entries: ReadonlyArray<MailCommentEntry>;
  readonly canComment: boolean;
  readonly activeCommentId: string | null;
  readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
  readonly onRemove?: ((id: string) => void) | undefined;
}) {
  const { entries, canComment, activeCommentId, onEdit, onRemove } = props;
  return (
    <View>
      {entries.map(({ comment, sent }) => (
        <InlineCommentRow
          key={comment.id}
          comment={comment}
          sent={sent}
          showLabel={false}
          embedded
          active={activeCommentId === comment.id}
          onEdit={!sent && canComment && onEdit ? () => onEdit(comment) : undefined}
          onRemove={!sent && canComment && onRemove ? () => onRemove(comment.id) : undefined}
        />
      ))}
    </View>
  );
}

function InlineCommentList(props: {
  readonly entries: ReadonlyArray<MailCommentEntry>;
  readonly showLabel: boolean;
  readonly canComment: boolean;
  readonly activeCommentId: string | null;
  readonly onEdit?: ((comment: MailTextComment) => void) | undefined;
  readonly onRemove?: ((id: string) => void) | undefined;
}) {
  const { entries, showLabel, canComment, activeCommentId, onEdit, onRemove } = props;
  if (entries.length === 0) return null;
  return (
    <View className="gap-1.5">
      {entries.map(({ comment, sent }) => (
        <InlineCommentRow
          key={comment.id}
          comment={comment}
          sent={sent}
          showLabel={showLabel}
          embedded={false}
          active={activeCommentId === comment.id}
          onEdit={!sent && canComment && onEdit ? () => onEdit(comment) : undefined}
          onRemove={!sent && canComment && onRemove ? () => onRemove(comment.id) : undefined}
        />
      ))}
    </View>
  );
}

function InlineCommentRow(props: {
  readonly comment: MailTextComment;
  readonly sent: boolean;
  readonly showLabel: boolean;
  readonly embedded: boolean;
  readonly active: boolean;
  readonly onEdit?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { comment, sent, showLabel, embedded, active, onEdit, onRemove } = props;
  const label = formatAnchorLabel(gt, comment.on);
  const textDir = textDirection(comment.text);
  const labelDir = textDirection(label);

  const body = (
    <View className="min-w-0 flex-1 gap-0.5">
      {showLabel && label ? (
        <Text
          textRole="caption"
          numberOfLines={1}
          className="font-t3-semibold text-foreground"
          style={labelDir ? { writingDirection: labelDir } : undefined}
        >
          {label}
        </Text>
      ) : null}
      <Text
        textRole="footnote"
        className={cn(sent ? "text-foreground-muted" : "text-foreground")}
        style={textDir ? { writingDirection: textDir } : undefined}
      >
        {comment.text}
      </Text>
    </View>
  );

  return (
    <View
      style={embedded ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
      className={cn(
        "flex-row items-start gap-2 px-3 py-2.5",
        embedded
          ? sent
            ? "border-border bg-subtle/55"
            : active
              ? "border-primary/40 bg-primary/14"
              : "border-primary/25 bg-primary/[0.08]"
          : cn(
              "rounded-xl border",
              sent
                ? "border-border bg-subtle/55"
                : active
                  ? "border-primary bg-primary/14"
                  : "border-primary/35 bg-primary/[0.08]",
            ),
      )}
    >
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        className="mt-0.5 shrink-0"
      >
        <SymbolView
          name="bubble.left"
          size={13}
          tintColorClassName={sent ? "accent-icon-muted" : "accent-primary"}
        />
      </View>
      {onEdit ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Edit comment: ${{ text: comment.text }}`}
          onPress={onEdit}
          className="min-w-0 flex-1 active:opacity-75"
        >
          {body}
        </Pressable>
      ) : (
        body
      )}
      {onRemove ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove comment on ${{ label }}`}
          onPress={onRemove}
          hitSlop={8}
          className="size-6 shrink-0 items-center justify-center rounded-full active:bg-subtle"
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
    </View>
  );
}
