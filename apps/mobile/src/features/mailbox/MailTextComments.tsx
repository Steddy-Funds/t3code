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
  withoutMailTextComments,
  withUpdatedMailTextComment,
} from "@t3tools/client-runtime/state/mailTextComments";
import {
  type AssistantCitation,
  isMarkdownDocumentName,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_DOCUMENT_MAX_BYTES,
  MAIL_REPLY_MAX_COMMENTS,
  type MailComment,
  type MailId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { markdownProseDirection, textDirection } from "@t3tools/shared/textDirection";
import * as Haptics from "expo-haptics";
import { part, plural, useGT } from "gt-react-native";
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
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as RNText,
  TextInput,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
  type TextStyle,
  type ViewInstance,
} from "react-native";
import type { RenderedTextChangeEvent } from "react-native-enriched-markdown";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AssistantCitationSheet } from "../../components/AssistantCitationSheet";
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
  mailImageDisplayText,
  mailImageQuoteText,
  parseMailCommentDocument,
  resolveMobileTextComments,
  resolveSelectionInProseBlock,
  tableFitsAsGrid,
  type MailCommentDocument,
  type MailCommentEntry,
  type MailCommentHeadingBlock,
  type MailCommentInlineLink,
  type MailCommentInlineRun,
  type MailCommentProseBlock,
  type MailCommentTableBlock,
  type MailCommentTableCell,
  type MailCommentTableRow,
  type ParseMailCommentOptions,
  type PassageMatchCandidate,
} from "./mailCommentBlocks";
import {
  isMailCommentSent,
  sentMailCommentText,
  useAutosavedCommentEditor,
  useCommentEditorProblemMessage,
  type CommentEditorProblem,
} from "./mailCommentEditor";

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
      readonly isNew: true;
      readonly id: string;
      readonly target: MailTextTarget;
      readonly anchor: MailTextAnchor;
      readonly text: string;
      readonly openedWith: "";
    }
  | {
      readonly kind: "edit";
      readonly isNew: false;
      readonly id: string;
      readonly comment: MailTextComment;
      readonly text: string;
      readonly openedWith: string;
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
  readonly isSheetOpen: boolean;
  readonly activeCommentId: string | null;
  readonly remove: (ids: ReadonlyArray<string>) => boolean;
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

interface MailTextCommentOverlayContextValue {
  readonly registerModalHost: () => () => void;
  readonly dismissActiveOverlay: () => boolean;
  readonly renderOverlay: (embedded: boolean) => ReactNode;
}

const MailTextCommentOverlayContext = createContext<MailTextCommentOverlayContextValue | null>(
  null,
);

export function useMailTextCommentModalDismiss(): (() => boolean) | null {
  return useContext(MailTextCommentOverlayContext)?.dismissActiveOverlay ?? null;
}

export function MailTextCommentModalHost() {
  const overlay = useContext(MailTextCommentOverlayContext);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this modal overlay host while mounted so comment sheets render inside the active card modal
  useEffect(() => {
    if (overlay === null) return;
    return overlay.registerModalHost();
  }, [overlay]);
  if (overlay === null) return null;
  return <>{overlay.renderOverlay(true)}</>;
}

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
  readonly sending?: boolean | undefined;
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
    sending = false,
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
  const [modalHostCount, setModalHostCount] = useState(0);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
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
    setSelectedDocuments(new Map());
    setDocumentScrollRequest(null);
  }
  if (!canComment && passageChoices !== null) {
    setPassageChoices(null);
  }

  const scrollNonceRef = useRef(0);
  const handledScrollNonceRef = useRef(0);
  const blockNodesRef = useRef<Map<string, ViewInstance>>(new Map());
  const commentBlockRef = useRef<Map<string, string>>(new Map());
  const unavailableSourcesRef = useRef<Set<string>>(new Set());
  const pendingJumpRef = useRef<{ mailId: MailId; key: string; commentId: string } | null>(null);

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

  const writeNew = (
    target: MailTextTarget,
    anchor: MailTextAnchor,
    text: string,
    id = uuidv4(),
  ): boolean => {
    if (sending || isMailCommentSent(messages, id)) return false;
    if (!canCommentOnMailTextTarget(messages, target)) return false;
    const trimmed = text.trim();
    if (trimmed.length === 0 || text.length > MAIL_COMMENT_MAX_CHARS) return false;
    let ran = false;
    let wrote = false;
    const applied = onChange((reply) => {
      ran = true;
      if (isMailCommentSent(messages, id)) return reply;
      const next = withMailTextComment(messages, reply, {
        id,
        ...target,
        ...anchor,
        text: trimmed,
      });
      wrote = next !== reply;
      return next;
    });
    return applied && (!ran || wrote);
  };

  const writeUpdate = (id: string, text: string): boolean => {
    if (sending || isMailCommentSent(messages, id)) return false;
    const trimmed = text.trim();
    if (trimmed.length === 0 || text.length > MAIL_COMMENT_MAX_CHARS) return false;
    let ran = false;
    let found = false;
    const applied = onChange((reply) => {
      ran = true;
      if (isMailCommentSent(messages, id)) return reply;
      if (!reply.comments.some((comment) => comment.id === id)) return reply;
      found = true;
      return withUpdatedMailTextComment(reply, id, trimmed);
    });
    return applied && (!ran || found);
  };

  const writeRemove = (ids: ReadonlyArray<string>): boolean =>
    !sending && onChange((reply) => withoutMailTextComments(reply, ids));

  const remove = (ids: ReadonlyArray<string>): boolean =>
    canComment && !sending ? writeRemove(ids) : false;

  const editorTarget = (draft: ActiveMobileTextEditor): MailTextTarget =>
    draft.kind === "edit" ? { seq: draft.comment.seq, file: draft.comment.on.file } : draft.target;

  const editorAnchor = (draft: ActiveMobileTextEditor): MailTextAnchor =>
    draft.kind === "edit" ? draft.comment.on : draft.anchor;

  const commentEditor = useAutosavedCommentEditor({
    mailId,
    draft: editor,
    sending,
    atLimit: comments.length >= MAIL_REPLY_MAX_COMMENTS,
    storedText: (id) => comments.find((comment) => comment.id === id)?.text,
    sentText: (id) => sentMailCommentText(messages, id),
    canSaveDraft: (draft) =>
      !draft.isNew || canCommentOnMailTextTarget(messages, editorTarget(draft)),
    save: (draft, trimmed, options) =>
      options.updateOnly
        ? writeUpdate(draft.id, trimmed)
        : writeNew(editorTarget(draft), editorAnchor(draft), trimmed, draft.id),
    remove: (draft) => writeRemove([draft.id]),
    onClose: () => {
      setEditor(null);
    },
    flushDraft: onFlushDraft,
    registerEditor: onRegisterEditor,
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
    if (!commentEditor.saveAndClose()) return;
    pendingJumpRef.current = null;
    setPassageChoices(null);
    setActiveCommentId(null);
    setEditor({
      kind: "new",
      isNew: true,
      id: uuidv4(),
      target,
      anchor,
      text: "",
      openedWith: "",
    });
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
    if (!commentEditor.saveAndClose()) return;
    setPassageChoices({ target, quote, choices });
  };

  const openEdit = (comment: MailTextComment) => {
    if (!canComment) return;
    if (!commentEditor.saveAndClose()) return;
    pendingJumpRef.current = null;
    setPassageChoices(null);
    setActiveCommentId(comment.id);
    setEditor({
      kind: "edit",
      isNew: false,
      id: comment.id,
      comment,
      text: comment.text,
      openedWith: comment.text,
    });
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
    isSheetOpen: editor !== null || passageChoices !== null,
    activeCommentId,
    remove,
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

  const registerModalHost = useStableCallback(() => {
    setModalHostCount((count) => count + 1);
    return () => {
      setModalHostCount((count) => Math.max(0, count - 1));
    };
  });

  const dismissActiveOverlay = useStableCallback(() => {
    if (editor !== null) {
      commentEditor.saveAndClose();
      return true;
    }
    if (passageChoices !== null) {
      setPassageChoices(null);
      return true;
    }
    return false;
  });

  const renderOverlay = (embedded: boolean) => (
    <>
      {passageChoices !== null ? (
        <PassageChoiceSheet
          embedded={embedded}
          request={passageChoices}
          onPick={(anchor) => startNew(passageChoices.target, anchor)}
          onClose={() => setPassageChoices(null)}
        />
      ) : null}
      {editor !== null ? (
        <CommentEditorSheet
          key={editor.kind === "edit" ? `edit:${editor.id}` : `new:${editor.id}`}
          embedded={embedded}
          editor={editor}
          messages={messages}
          canComment={canComment}
          sending={sending}
          canSave={commentEditor.canSave}
          cannotDismiss={commentEditor.cannotDismiss}
          problem={commentEditor.problem}
          removedElsewhere={commentEditor.removedElsewhere}
          sentElsewhere={commentEditor.sentElsewhere}
          onChangeText={(nextText) => {
            setEditor((current) =>
              current !== null && current.id === editor.id
                ? { ...current, text: nextText }
                : current,
            );
          }}
          onSave={() => {
            if (!commentEditor.canSave) return;
            commentEditor.save();
          }}
          onDelete={
            editor.kind === "edit"
              ? () => {
                  if (remove([editor.id])) commentEditor.discard();
                }
              : undefined
          }
          onOutsideDismiss={() => {
            commentEditor.saveAndClose();
          }}
          onCancel={() => {
            commentEditor.cancel();
          }}
        />
      ) : null}
    </>
  );

  const overlayValue: MailTextCommentOverlayContextValue = {
    registerModalHost,
    dismissActiveOverlay,
    renderOverlay,
  };

  return (
    <MailTextCommentsContext value={value}>
      <MailTextCommentOverlayContext value={overlayValue}>
        {children}
        {modalHostCount === 0 ? renderOverlay(false) : null}
      </MailTextCommentOverlayContext>
    </MailTextCommentsContext>
  );
}

function EmbeddedModalSheet(props: {
  readonly title: string;
  readonly dismissDisabled?: boolean | undefined;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardState((keyboard) => (keyboard.isVisible ? keyboard.height : 0));

  return (
    <View style={[StyleSheet.absoluteFill, { zIndex: 100 }]} className="justify-end">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Close ${{ title: props.title }}`}
        disabled={props.dismissDisabled}
        onPress={props.dismissDisabled ? undefined : props.onClose}
        style={StyleSheet.absoluteFill}
        className="bg-black/45"
      />
      <View
        className="max-h-[88%] overflow-hidden rounded-t-3xl border-t border-border bg-sheet"
        style={{ paddingBottom: Math.max(insets.bottom, keyboardHeight, 12) }}
      >
        <View
          style={{ borderBottomWidth: StyleSheet.hairlineWidth }}
          className="flex-row items-center justify-between gap-2 border-border px-4 py-3"
        >
          <Text
            accessibilityRole="header"
            textRole="headline"
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-semibold text-foreground"
          >
            {props.title}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Close ${{ title: props.title }}`}
            disabled={props.dismissDisabled}
            onPress={props.dismissDisabled ? undefined : props.onClose}
            hitSlop={8}
            className="size-8 shrink-0 items-center justify-center rounded-full active:bg-subtle"
          >
            <SymbolView name="xmark" size={14} tintColorClassName="accent-icon" />
          </Pressable>
        </View>
        {props.children}
      </View>
    </View>
  );
}

function PassageChoiceSheet(props: {
  readonly embedded?: boolean | undefined;
  readonly request: PassageChoiceRequest;
  readonly onPick: (anchor: MailTextAnchor) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { embedded = false, request, onPick, onClose } = props;
  const total = request.choices.length;
  const content = (
    <ScrollView
      contentInsetAdjustmentBehavior={embedded ? "never" : "automatic"}
      keyboardShouldPersistTaps="always"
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
  );

  if (embedded) {
    return (
      <EmbeddedModalSheet title={gt`Choose passage`} onClose={onClose}>
        {content}
      </EmbeddedModalSheet>
    );
  }

  return (
    <Sheet title={gt`Choose passage`} onClose={onClose}>
      {content}
    </Sheet>
  );
}

function CommentEditorSheet(props: {
  readonly embedded?: boolean | undefined;
  readonly editor: ActiveMobileTextEditor;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly canComment: boolean;
  readonly sending: boolean;
  readonly canSave: boolean;
  readonly cannotDismiss: boolean;
  readonly problem: CommentEditorProblem | null;
  readonly removedElsewhere: boolean;
  readonly sentElsewhere: boolean;
  readonly onChangeText: (text: string) => void;
  readonly onSave: () => void;
  readonly onDelete?: (() => void) | undefined;
  readonly onOutsideDismiss: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const {
    embedded = false,
    editor,
    messages,
    canComment,
    sending,
    canSave,
    cannotDismiss,
    problem,
    removedElsewhere,
    sentElsewhere,
    onChangeText,
    onSave,
    onDelete,
    onOutsideDismiss,
    onCancel,
  } = props;
  const { text } = editor;
  const isEdit = editor.kind === "edit";
  const target: MailTextTarget = isEdit
    ? { seq: editor.comment.seq, file: editor.comment.on.file }
    : editor.target;
  const anchor: MailTextAnchor = isEdit ? editor.comment.on : editor.anchor;
  const contextLabel = formatTargetContext(gt, messages, target, anchor);
  const problemMessage = useCommentEditorProblemMessage(problem);
  const saveDisabled = !canSave;
  const dismissDisabled = cannotDismiss || problem === "refused";
  const nearLimit = text.length > MAIL_COMMENT_MAX_CHARS - 200;
  const inputDirection = textDirection(text);
  const labelDirection = textDirection(contextLabel);
  const title = isEdit ? gt`Edit comment` : gt`Add comment`;
  const formContent = (
    <ScrollView
      contentInsetAdjustmentBehavior={embedded ? "never" : "automatic"}
      keyboardShouldPersistTaps="always"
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
          onChangeText={onChangeText}
          className="max-h-48 min-h-[104px] rounded-xl border border-input-border bg-input px-3.5 py-3 text-base text-foreground"
          style={
            inputDirection
              ? { writingDirection: inputDirection, textAlignVertical: "top" }
              : { textAlignVertical: "top" }
          }
        />
        {problemMessage !== null ? (
          <Text accessibilityRole="alert" textRole="caption" className="text-danger-foreground">
            {problemMessage}
          </Text>
        ) : nearLimit ? (
          <Text textRole="caption" className="text-right tabular-nums text-foreground-muted">
            {`${text.length.toLocaleString(locale)} / ${MAIL_COMMENT_MAX_CHARS.toLocaleString(locale)}`}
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
            disabled={!canComment || sending || removedElsewhere || sentElsewhere}
            onPress={onDelete}
          />
        ) : (
          <View />
        )}
        <View className="flex-row items-center gap-2">
          <Button label={gt`Cancel`} tone="secondary" size="compact" onPress={onCancel} />
          <Button
            label={gt({ context: "verb, saves the comment" })`Save`}
            tone="primary"
            size="compact"
            disabled={saveDisabled}
            onPress={onSave}
          />
        </View>
      </View>
    </ScrollView>
  );

  if (embedded) {
    return (
      <EmbeddedModalSheet
        title={title}
        dismissDisabled={dismissDisabled}
        onClose={onOutsideDismiss}
      >
        {formContent}
      </EmbeddedModalSheet>
    );
  }

  return (
    <Sheet title={title} dismissDisabled={dismissDisabled} onClose={onOutsideDismiss}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        className="flex-1"
      >
        {formContent}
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

  const parseOptions = useMemo<ParseMailCommentOptions | undefined>(() => {
    if (message === undefined) return undefined;
    const opener = hasDocumentOpener ?? true;
    return {
      omitLinkLabel: (href) => isWebButtonMailFileHref(message, href, opener),
      imageQuoteText: (href) => mailImageQuoteText(message, href, opener),
      imageDisplayText: (href) => mailImageDisplayText(message, href),
    };
  }, [hasDocumentOpener, message]);

  const doc = useMemo(
    () => parseMailCommentDocument(markdown, parseOptions),
    [markdown, parseOptions],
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
          selectable={ctx?.isSheetOpen ? false : undefined}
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

function InlineCommentableText(props: {
  readonly runs: ReadonlyArray<MailCommentInlineRun>;
  readonly textRole?: "caption" | "footnote";
  readonly numberOfLines?: number | undefined;
  readonly className?: string | undefined;
  readonly style?: TextStyle | undefined;
  readonly suffix?: string | undefined;
  readonly onLinkPress?: ((href: string) => void) | undefined;
  readonly onLongPress?: (() => void) | undefined;
}) {
  const styles = useMarkdownPreviewStyles();
  const isSheetOpen = useOptionalMailTextComments()?.isSheetOpen === true;
  const longPressedRef = useRef(false);
  const [citation, setCitation] = useState<AssistantCitation | null>(null);
  const { runs, textRole, numberOfLines, className, style, suffix, onLinkPress, onLongPress } =
    props;

  const renderRuns = (
    items: ReadonlyArray<MailCommentInlineRun>,
    prefix: string,
  ): Array<ReactNode> =>
    items.map((run, index) => {
      const key = `${prefix}${index}`;
      if (run.kind === "link") {
        const hasCitation = run.href.includes("t3-citation:");
        return (
          <RNText
            key={key}
            accessibilityRole="link"
            style={{
              color: styles.nativeTextStyle.linkColor,
              textDecorationLine: "underline",
            }}
            onPressIn={
              onLongPress
                ? () => {
                    longPressedRef.current = false;
                  }
                : undefined
            }
            onLongPress={
              onLongPress
                ? () => {
                    longPressedRef.current = true;
                    onLongPress();
                  }
                : undefined
            }
            onPress={
              onLinkPress || hasCitation
                ? () => {
                    if (longPressedRef.current || isSheetOpen) {
                      longPressedRef.current = false;
                      return;
                    }
                    const quote = hasCitation ? parseAssistantCitationHref(run.href) : null;
                    if (quote) {
                      setCitation(quote);
                      return;
                    }
                    onLinkPress?.(run.href);
                  }
                : undefined
            }
          >
            {renderRuns(run.runs, `${key}-`)}
          </RNText>
        );
      }
      if (!run.bold && !run.italic && !run.strike && !run.code) return run.text;
      return (
        <RNText
          key={key}
          style={{
            ...(run.bold ? { fontWeight: "700" } : {}),
            ...(run.italic ? { fontStyle: "italic" } : {}),
            ...(run.strike ? { textDecorationLine: "line-through" } : {}),
            ...(run.code
              ? {
                  fontFamily: styles.nativeTextStyle.monoFontFamily,
                  color: styles.nativeTextStyle.inlineCodeColor,
                }
              : {}),
          }}
        >
          {run.text}
        </RNText>
      );
    });

  return (
    <>
      <Text textRole={textRole} numberOfLines={numberOfLines} className={className} style={style}>
        {renderRuns(runs, "r-")}
        {suffix}
      </Text>
      {citation ? (
        <AssistantCitationSheet citation={citation} onClose={() => setCitation(null)} />
      ) : null}
    </>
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
  const isSheetOpen = useOptionalMailTextComments()?.isSheetOpen === true;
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
  const safeOnLinkPress =
    onLinkPress === undefined
      ? undefined
      : (href: string) => {
          if (!isSheetOpen) onLinkPress(href);
        };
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

  const handleLongPress = () => {
    triggerLongPressHaptic();
    startComment();
  };

  const accessibleLinks = onLinkPress ? block.links : [];
  const accessibilityActions = [
    ...(canComment ? [{ name: "comment", label: gt`Comment on section` }] : []),
    ...accessibleLinks.map((link, index) => ({
      name: `open-link-${index}`,
      label: gt`Open ${{ name: link.label }}`,
    })),
  ];

  const handleAccessibilityAction = (event: AccessibilityActionEvent) => {
    const { actionName } = event.nativeEvent;
    if (actionName === "comment") {
      startComment();
      return;
    }
    if (actionName.startsWith("open-link-")) {
      const link = accessibleLinks[Number(actionName.slice("open-link-".length))];
      if (link !== undefined) onLinkPress?.(link.href);
    }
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
        accessibilityActions={accessibilityActions.length > 0 ? accessibilityActions : undefined}
        onAccessibilityAction={
          accessibilityActions.length > 0 ? handleAccessibilityAction : undefined
        }
        onLongPress={canComment ? handleLongPress : undefined}
        className={cn(
          "flex-row flex-wrap items-center justify-between gap-x-2.5 gap-y-1 rounded-lg py-0.5",
          isHighlighted && "bg-primary/12 px-1.5",
          canComment && "active:opacity-75",
        )}
      >
        {block.hasRichContent && !block.hasImage && block.runs.length > 0 ? (
          <View className="min-w-0 flex-1">
            <InlineCommentableText
              runs={block.runs}
              className="min-w-0 shrink font-t3-bold"
              style={{
                color: styles.nativeTextStyle.strongColor,
                fontFamily: styles.nativeTextStyle.headingFontFamily,
                fontSize: headingSize,
                lineHeight: headingSize * 1.32,
                ...(direction ? { writingDirection: direction } : {}),
              }}
              onLinkPress={onLinkPress}
              onLongPress={canComment ? handleLongPress : undefined}
            />
          </View>
        ) : block.hasRichContent && block.markdown.length > 0 ? (
          <View className="min-w-0 flex-1">
            <SelectableMarkdownText
              markdown={block.markdown}
              selectable={false}
              textStyle={headingTextStyle}
              writingDirection={direction ?? markdownProseDirection(block.markdown)}
              onLinkPress={safeOnLinkPress}
              onLinkLongPress={canComment ? handleLongPress : undefined}
              renderImage={renderImage}
              fileContextMenu={fileContextMenu}
              onFileContextMenuAction={onFileContextMenuAction}
              onImagePress={onImagePress}
            />
          </View>
        ) : (
          <Text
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
  const isSheetOpen = useOptionalMailTextComments()?.isSheetOpen === true;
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
        selectable={isSheetOpen ? false : undefined}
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
    readonly onLongPress?: (() => void) | undefined;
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
    onLongPress,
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

  if (cell.hasRichContent && !cell.hasImage && cell.runs.length > 0) {
    return (
      <InlineCommentableText
        runs={cell.runs}
        textRole={textRole}
        numberOfLines={numberOfLines}
        suffix={suffix}
        className={className}
        style={{
          ...(textAlign ? { textAlign } : {}),
          ...(direction ? { writingDirection: direction } : {}),
        }}
        onLinkPress={onLinkPress}
        onLongPress={onLongPress}
      />
    );
  }

  if (cell.hasRichContent && cell.sourceMarkdown.length > 0) {
    return (
      <View className={cn("min-w-0", className)}>
        <SelectableMarkdownText
          markdown={cell.sourceMarkdown}
          selectable={false}
          textStyle={cellTextStyle}
          writingDirection={direction ?? markdownProseDirection(cell.sourceMarkdown)}
          onLinkPress={onLinkPress}
          onLinkLongPress={onLongPress}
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

function uniqueRowLinks(
  cells: ReadonlyArray<MailCommentTableCell>,
): ReadonlyArray<MailCommentInlineLink> {
  const seen = new Set<string>();
  const out: MailCommentInlineLink[] = [];
  for (const cell of cells) {
    for (const link of cell.links) {
      if (seen.has(link.href)) continue;
      seen.add(link.href);
      out.push(link);
    }
  }
  return out;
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
  const isSheetOpen = useOptionalMailTextComments()?.isSheetOpen === true;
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
  const safeOnLinkPress =
    onLinkPress === undefined
      ? undefined
      : (href: string) => {
          if (!isSheetOpen) onLinkPress(href);
        };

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

        const handleRowLongPress = () => {
          triggerLongPressHaptic();
          startComment();
        };

        const rowLinks = onLinkPress ? uniqueRowLinks(row.cells) : [];
        const accessibilityActions = [
          ...(canComment ? [{ name: "comment", label: gt`Comment on row` }] : []),
          ...rowLinks.map((link, index) => ({
            name: `open-link-${index}`,
            label: gt`Open ${{ name: link.label }}`,
          })),
        ];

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
                accessibilityActions.length > 0 ? accessibilityActions : undefined
              }
              onAccessibilityAction={
                accessibilityActions.length > 0
                  ? (event) => {
                      const { actionName } = event.nativeEvent;
                      if (actionName === "comment") {
                        startComment();
                        return;
                      }
                      if (actionName.startsWith("open-link-")) {
                        const link = rowLinks[Number(actionName.slice("open-link-".length))];
                        if (link !== undefined) onLinkPress?.(link.href);
                      }
                    }
                  : undefined
              }
              onLongPress={canComment ? handleRowLongPress : undefined}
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
                  onLinkPress={safeOnLinkPress}
                  onLongPress={canComment ? handleRowLongPress : undefined}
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
  const isSheetOpen = useOptionalMailTextComments()?.isSheetOpen === true;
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
  const safeOnLinkPress =
    onLinkPress === undefined
      ? undefined
      : (href: string) => {
          if (!isSheetOpen) onLinkPress(href);
        };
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

  const handleRowLongPress = () => {
    triggerLongPressHaptic();
    startComment();
  };

  const rowLinks = onLinkPress ? uniqueRowLinks([...headers, ...row.cells]) : [];
  const accessibilityActions = [
    ...(canComment ? [{ name: "comment", label: gt`Comment on row` }] : []),
    ...rowLinks.map((link, index) => ({
      name: `open-link-${index}`,
      label: gt`Open ${{ name: link.label }}`,
    })),
  ];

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
        accessibilityActions={accessibilityActions.length > 0 ? accessibilityActions : undefined}
        onAccessibilityAction={
          accessibilityActions.length > 0
            ? (event) => {
                const { actionName } = event.nativeEvent;
                if (actionName === "comment") {
                  startComment();
                  return;
                }
                if (actionName.startsWith("open-link-")) {
                  const link = rowLinks[Number(actionName.slice("open-link-".length))];
                  if (link !== undefined) onLinkPress?.(link.href);
                }
              }
            : undefined
        }
        onLongPress={canComment ? handleRowLongPress : undefined}
        className={cn("gap-1.5 px-3.5 py-3", canComment && "active:bg-subtle/50")}
      >
        <View className="flex-row items-start justify-between gap-2">
          <View className="min-w-0 flex-1 gap-0.5">
            {firstHeader && (firstHeader.plain || firstHeader.hasRichContent) ? (
              <TableCellContent
                cell={firstHeader}
                textRole="caption"
                className="font-t3-medium text-foreground-muted"
                onLinkPress={safeOnLinkPress}
                onLongPress={canComment ? handleRowLongPress : undefined}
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
                onLinkPress={safeOnLinkPress}
                onLongPress={canComment ? handleRowLongPress : undefined}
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
                      onLinkPress={safeOnLinkPress}
                      onLongPress={canComment ? handleRowLongPress : undefined}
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
                      onLinkPress={safeOnLinkPress}
                      onLongPress={canComment ? handleRowLongPress : undefined}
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
