import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  type EnvironmentId,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailComment,
  type MailId,
  type MailMessageView,
  type MailReply,
  type MessageId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { MessageCircleIcon, MessageSquarePlusIcon, Trash2Icon, XIcon } from "lucide-react";
import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { resolveShortcutCommand } from "~/keybindings";
import { isEditableFocused } from "~/lib/editableFocus";
import { useOwnerWindow } from "~/lib/ownerWindow";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionToolbarMaxWidth,
  resolveSelectionToolbarPosition,
  type SelectionPoint,
} from "~/lib/selectionActions";
import { cn, randomUUID } from "~/lib/utils";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { textDirection } from "~/textDirection";

import { MessageSwipeReply, swipeableSectionsIn, swipeSectionAt } from "../chat/MessageSwipeReply";
import { Button } from "../ui/button";
import { Popover, PopoverPopup } from "../ui/popover";
import { usePortalContainer } from "../ui/portal-container";
import {
  canCommentOnMailTextTarget,
  captureMailSectionAnchor,
  captureMailSelectionAnchor,
  isMailTextComment,
  type MailTextAnchor,
  type MailTextComment,
  mailTextCommentLabel,
  mailTextCommentsOn,
  mailTextSourceKey,
  type MailTextTarget,
  parseMailTextSourceKey,
  type ResolvedMailTextComment,
  resolveMailTextComment,
  withMailTextComment,
  withMailTextCommentsBack,
  withoutMailTextComments,
  withUpdatedMailTextComment,
} from "./mailTextComments.logic";

const PASSIVE_HIGHLIGHT_NAME = "t3-mail-text-comment";
const PASSIVE_HIGHLIGHT_MARKER = "data-mail-text-comment-highlights";
const ACTIVE_HIGHLIGHT_NAME = "t3-mail-text-comment-active";
const ACTIVE_HIGHLIGHT_MARKER = "data-mail-text-comment-active-highlights";
const HOVER_HIDE_DELAY_MS = 140;
const HOVER_BUTTON_SIZE = 24;
const HOVER_BUTTON_GAP = 4;

type ActiveMailTextComposer =
  | {
      readonly kind: "new";
      readonly id: string;
      readonly target: MailTextTarget;
      readonly anchor: MailTextAnchor;
      readonly anchorElement: HTMLElement;
      readonly range: Range | null;
      readonly row: HTMLElement | null;
      readonly restoreFocus: HTMLElement | null;
    }
  | {
      readonly kind: "edit";
      readonly comment: MailTextComment;
      readonly anchorElement: HTMLElement;
      readonly range: Range | null;
      readonly row: HTMLElement | null;
      readonly restoreFocus: HTMLElement | null;
    };

/** @public */
export interface MailTextCommentsContextValue {
  readonly environmentId?: EnvironmentId | undefined;
  readonly mailId?: MailId | undefined;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly activeComposer: ActiveMailTextComposer | null;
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
  readonly startNew: (
    input: Omit<Extract<ActiveMailTextComposer, { kind: "new" }>, "kind" | "id">,
  ) => void;
  readonly openEdit: (
    comment: MailTextComment,
    anchorElement: HTMLElement,
    resolved?: ResolvedMailTextComment | null,
    restoreFocus?: HTMLElement | null,
  ) => void;
  readonly openComment: (commentId: string) => void;
  readonly selectedDocuments: ReadonlyMap<number, string>;
  readonly documentScrollRequest: {
    readonly seq: number;
    readonly file: string;
    readonly hash: string | null;
    readonly nonce: number;
  } | null;
  readonly selectDocument: (
    seq: number,
    file: string,
    options?: { readonly scroll?: boolean | undefined; readonly hash?: string | null | undefined },
  ) => void;
  readonly closeComposer: (restoreFocus?: boolean) => void;
  readonly registerSource: (key: string, element: HTMLElement | null) => void;
}

const MailTextCommentsContext = createContext<MailTextCommentsContextValue | null>(null);

/** @public */
export function useMailTextComments(): MailTextCommentsContextValue {
  const value = use(MailTextCommentsContext);
  if (value === null) {
    throw new Error("useMailTextComments needs a MailTextCommentsProvider around it.");
  }
  return value;
}

function addCssHighlights(
  doc: Document,
  name: string,
  marker: string,
  ranges: ReadonlyArray<Range>,
): () => void {
  const view = doc.defaultView;
  const registry = view?.CSS?.highlights;
  if (!view?.Highlight || !registry || ranges.length === 0) return () => {};
  const existing = registry.get(name);
  const highlight = existing ?? new view.Highlight();
  for (const range of ranges) highlight.add(range);
  if (!existing) {
    registry.set(name, highlight);
    doc.body.setAttribute(marker, "");
  }
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (highlight.size === 0 && registry.get(name) === highlight) {
      registry.delete(name);
      doc.body.removeAttribute(marker);
    }
  };
}

function resolveComposerAnchorRect(composer: ActiveMailTextComposer): DOMRect {
  const bounds = composer.anchorElement.getBoundingClientRect();
  if (composer.range && !composer.range.collapsed) {
    const rects = composer.range.getClientRects();
    const last = rects.item(rects.length - 1) ?? composer.range.getBoundingClientRect();
    if (last.width > 0 || last.height > 0) {
      const left = Math.min(Math.max(last.left, bounds.left), bounds.right);
      const right = Math.max(Math.min(last.right, bounds.right), left);
      return new DOMRect(left, last.top, Math.max(1, right - left), Math.max(1, last.height));
    }
  }
  return bounds;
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

function documentTitleForComment(
  messages: ReadonlyArray<MailMessageView>,
  comment: MailTextComment,
): string | null {
  const file = comment.on.file;
  if (file === null) return null;
  const message = messages.find((entry) => entry.by === "agent" && entry.seq === comment.seq);
  if (message?.by !== "agent") return null;
  return (
    message.documents?.find((document) => document.file === file)?.title ??
    Object.values(message.cards ?? {}).find(({ full }) =>
      full.preset === "document"
        ? full.file === file
        : full.preset === "before_after" &&
          full.pairs.some(({ before, after }) => before === file || after === file),
    )?.title ??
    null
  );
}

export function useMailTextCommentLabel(
  comment: MailComment,
  fallbackMessages?: ReadonlyArray<MailMessageView>,
): string | null {
  const ctx = use(MailTextCommentsContext);
  const gt = useGT();
  if (!isMailTextComment(comment)) return null;
  const base = formatAnchorLabel(gt, comment.on, true);
  const messages = ctx?.messages ?? fallbackMessages;
  const docTitle = messages ? documentTitleForComment(messages, comment) : null;
  if (!docTitle) return base;
  if (!base || base.trim() === docTitle.trim()) return docTitle;
  return `${docTitle} · ${base}`;
}

export function useMailTextCommentsSettlement(): {
  readonly hasPendingComment: boolean;
  readonly settleBeforeSend: () => boolean;
} {
  const ctx = use(MailTextCommentsContext);
  if (!ctx) return { hasPendingComment: false, settleBeforeSend: () => true };
  return {
    hasPendingComment: ctx.hasPendingComment,
    settleBeforeSend: ctx.settleBeforeSend,
  };
}

export function useWaitingTextComment(comment: MailComment) {
  const ctx = use(MailTextCommentsContext);
  const label = useMailTextCommentLabel(comment);
  if (!ctx || label === null) return null;
  return {
    label,
    open: () => ctx.openComment(comment.id),
  };
}

/** @public */
export function MailTextCommentsProvider({
  environmentId,
  mailId,
  messages,
  comments,
  canComment = true,
  onChange,
  children,
}: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly mailId?: MailId | undefined;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment?: boolean | undefined;
  readonly onChange: (update: (reply: MailReply) => MailReply) => boolean | void;
  readonly children: ReactNode;
}) {
  const [activeComposer, setActiveComposer] = useState<ActiveMailTextComposer | null>(null);
  const [hasPendingComment, setHasPendingComment] = useState(false);
  const pendingRef = useRef<{
    composer: ActiveMailTextComposer | null;
    text: string;
  }>({ composer: null, text: "" });
  const sourcesRef = useRef<Map<string, HTMLElement>>(new Map());
  const [selectedDocuments, setSelectedDocuments] = useState<ReadonlyMap<number, string>>(
    new Map(),
  );
  const [documentScrollRequest, setDocumentScrollRequest] =
    useState<MailTextCommentsContextValue["documentScrollRequest"]>(null);
  const scrollNonceRef = useRef(0);
  const pendingJump = useRef<{ key: string; id: string } | null>(null);

  const selectDocument = (
    seq: number,
    file: string,
    options?: { readonly scroll?: boolean | undefined; readonly hash?: string | null | undefined },
  ) => {
    pendingJump.current = null;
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

  const closeComposer = (restoreFocus = true) => {
    const current = pendingRef.current.composer;
    pendingRef.current = { composer: null, text: "" };
    if (restoreFocus && current?.restoreFocus?.isConnected) {
      current.restoreFocus.focus({ preventScroll: true });
    }
    setActiveComposer(null);
    setHasPendingComment(false);
  };

  const handleComposerDraftChange = (text: string, valid: boolean) => {
    pendingRef.current = { ...pendingRef.current, text };
    setHasPendingComment(valid);
  };

  const saveNew = (
    target: MailTextTarget,
    anchor: MailTextAnchor,
    text: string,
    id = randomUUID(),
  ): boolean => {
    if (!canComment || !canCommentOnMailTextTarget(messages, target)) return false;
    const trimmed = text.trim();
    if (
      trimmed.length === 0 ||
      text.length > MAIL_COMMENT_MAX_CHARS ||
      comments.length >= MAIL_REPLY_MAX_COMMENTS
    ) {
      return false;
    }
    return (
      onChange((reply) =>
        withMailTextComment(messages, reply, { id, ...target, ...anchor, text }),
      ) !== false
    );
  };

  const update = (id: string, text: string): boolean => {
    if (!canComment) return false;
    const trimmed = text.trim();
    if (trimmed.length === 0 || text.length > MAIL_COMMENT_MAX_CHARS) return false;
    return onChange((reply) => withUpdatedMailTextComment(reply, id, text)) !== false;
  };

  const remove = (ids: ReadonlyArray<string>): boolean => {
    if (!canComment) return false;
    return onChange((reply) => withoutMailTextComments(reply, ids)) !== false;
  };

  const putBack = (removed: ReadonlyArray<MailComment>): boolean => {
    if (!canComment) return false;
    return onChange((reply) => withMailTextCommentsBack(reply, removed)) !== false;
  };

  const settleBeforeSend = useStableCallback((): boolean => {
    const { composer, text } = pendingRef.current;
    if (!composer) return true;
    const savedText = composer.kind === "edit" ? composer.comment.text : "";
    const trimmed = text.trim();
    const changed = trimmed !== savedText.trim();
    if (!changed || trimmed.length === 0) {
      closeComposer(false);
      return true;
    }
    const tooLong = text.length > MAIL_COMMENT_MAX_CHARS;
    const atLimit = composer.kind === "new" && comments.length >= MAIL_REPLY_MAX_COMMENTS;
    if (tooLong || atLimit) return false;
    const saved =
      composer.kind === "edit"
        ? update(composer.comment.id, trimmed)
        : saveNew(composer.target, composer.anchor, trimmed, composer.id);
    if (!saved) return false;
    closeComposer(false);
    return true;
  });

  const openEdit = (
    comment: MailTextComment,
    anchorElement: HTMLElement,
    resolved: ResolvedMailTextComment | null = null,
    restoreFocus: HTMLElement | null = null,
  ) => {
    if (!canComment) return;
    if (!settleBeforeSend()) return;
    pendingJump.current = null;
    const next: ActiveMailTextComposer = {
      kind: "edit",
      comment,
      anchorElement,
      range: resolved?.range ?? null,
      row: resolved?.row ?? null,
      restoreFocus,
    };
    pendingRef.current = { composer: next, text: comment.text };
    setActiveComposer(next);
    setHasPendingComment(false);
  };

  const openComment = (commentId: string) => {
    const comment = comments.find(
      (candidate): candidate is MailTextComment =>
        isMailTextComment(candidate) && candidate.id === commentId,
    );
    pendingJump.current = null;
    if (!comment) return;
    const { seq } = comment;
    const { file } = comment.on;
    const key = mailTextSourceKey({ seq, file });
    const source = sourcesRef.current.get(key);
    if (!source) {
      const message = messages.find((entry) => entry.seq === seq);
      if (file && message?.by === "agent" && message.documents?.some((doc) => doc.file === file)) {
        selectDocument(seq, file);
        pendingJump.current = { key, id: commentId };
      }
      return;
    }
    const resolved = resolveMailTextComment(source, comment.on);
    const targetElement = resolved?.row ?? resolved?.anchorBlock ?? source;
    targetElement.scrollIntoView({ block: "center", inline: "nearest" });
    openEdit(comment, targetElement, resolved);
  };

  const value: MailTextCommentsContextValue = {
    environmentId,
    mailId,
    messages,
    comments,
    canComment,
    activeComposer,
    hasPendingComment,
    settleBeforeSend,
    saveNew,
    update,
    remove,
    putBack,
    startNew: (input) => {
      if (!canComment || !canCommentOnMailTextTarget(messages, input.target)) return;
      if (!settleBeforeSend()) return;
      pendingJump.current = null;
      const next: ActiveMailTextComposer = { kind: "new", id: randomUUID(), ...input };
      pendingRef.current = { composer: next, text: "" };
      setActiveComposer(next);
      setHasPendingComment(false);
    },
    openEdit,
    openComment,
    selectedDocuments,
    documentScrollRequest,
    selectDocument,
    closeComposer,
    registerSource: (key, element) => {
      if (!element) {
        sourcesRef.current.delete(key);
        return;
      }
      sourcesRef.current.set(key, element);
      if (pendingJump.current?.key === key) openComment(pendingJump.current.id);
    },
  };

  return (
    <MailTextCommentsContext value={value}>
      {children}
      {activeComposer ? (
        <MailTextCommentEditorPopover
          key={
            activeComposer.kind === "edit"
              ? `edit:${activeComposer.comment.id}`
              : `new:${activeComposer.id}`
          }
          composer={activeComposer}
          commentCount={comments.length}
          onDraftChange={handleComposerDraftChange}
          onSave={(text) =>
            activeComposer.kind === "edit"
              ? update(activeComposer.comment.id, text)
              : saveNew(activeComposer.target, activeComposer.anchor, text, activeComposer.id)
          }
          onOutsideClose={settleBeforeSend}
          onDelete={
            activeComposer.kind === "edit" ? () => remove([activeComposer.comment.id]) : undefined
          }
          onClose={closeComposer}
        />
      ) : null}
    </MailTextCommentsContext>
  );
}

function MailTextCommentEditorPopover({
  composer,
  commentCount,
  onDraftChange,
  onSave,
  onOutsideClose,
  onDelete,
  onClose,
}: {
  readonly composer: ActiveMailTextComposer;
  readonly commentCount: number;
  readonly onDraftChange: (text: string, validPendingNew: boolean) => void;
  readonly onSave: (text: string) => boolean;
  readonly onOutsideClose: () => boolean;
  readonly onDelete?: (() => boolean) | undefined;
  readonly onClose: (restoreFocus?: boolean) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [text, setText] = useState(composer.kind === "edit" ? composer.comment.text : "");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const on = composer.kind === "edit" ? composer.comment.on : composer.anchor;
  const label = formatAnchorLabel(gt, on);
  const trimmed = text.trim();
  const tooLong = text.length > MAIL_COMMENT_MAX_CHARS;
  const atLimit = composer.kind === "new" && commentCount >= MAIL_REPLY_MAX_COMMENTS;
  const saveDisabled = trimmed.length === 0 || tooLong || atLimit;

  const handleTextChange = (next: string) => {
    setText(next);
    const nextPendingNew =
      composer.kind === "new" &&
      next.trim().length > 0 &&
      next.length <= MAIL_COMMENT_MAX_CHARS &&
      commentCount < MAIL_REPLY_MAX_COMMENTS;
    onDraftChange(next, nextPendingNew);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the comment textarea when the popover opens
  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- highlights the targeted passage or table row while the comment editor is open
  useEffect(() => {
    const { row, range, anchorElement } = composer;
    if (row) {
      row.setAttribute("data-mail-comment-active-row", "");
      return () => row.removeAttribute("data-mail-comment-active-row");
    }
    if (!range) return;
    return addCssHighlights(
      anchorElement.ownerDocument,
      ACTIVE_HIGHLIGHT_NAME,
      ACTIVE_HIGHLIGHT_MARKER,
      [range],
    );
  }, [composer]);

  const popupAnchor = {
    contextElement: composer.anchorElement,
    getBoundingClientRect: () => resolveComposerAnchorRect(composer),
  };

  const submit = () => {
    if (!saveDisabled && onSave(trimmed)) onClose(true);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <Popover
      open
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        if (eventDetails.reason === "escape-key") {
          onClose(true);
          return;
        }
        if (!onOutsideClose()) eventDetails.cancel();
      }}
    >
      <PopoverPopup
        anchor={popupAnchor}
        initialFocus={textareaRef}
        side="bottom"
        align="start"
        sideOffset={8}
        width="md"
        padding="none"
      >
        <div
          data-mail-text-comment-editor=""
          data-citation-exclude="true"
          data-swipe-reply-ignore=""
          className="flex flex-col"
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              onClose(true);
            }
          }}
        >
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
            <MessageCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
            <span
              className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
              dir={textDirection(label)}
            >
              {label}
            </span>
            {onDelete ? (
              <Button
                variant="ghost-muted"
                size="icon-xs"
                aria-label={gt`Delete comment`}
                onClick={() => {
                  if (onDelete()) onClose(true);
                }}
              >
                <Trash2Icon className="size-3" />
              </Button>
            ) : null}
          </div>
          <div className="p-2.5">
            <textarea
              ref={textareaRef}
              rows={2}
              aria-label={gt`Comment on ${{ label }}`}
              aria-invalid={tooLong || atLimit || undefined}
              placeholder={gt`Add a comment…`}
              dir={textDirection(text)}
              className="field-sizing-content block max-h-40 min-h-14 w-full resize-none bg-transparent px-1 py-1 text-base text-foreground outline-none placeholder:text-muted-foreground sm:text-sm"
              value={text}
              onChange={(event) => handleTextChange(event.currentTarget.value)}
              onKeyDown={handleKeyDown}
            />
            {tooLong ? (
              <p role="status" className="pt-1 text-xs text-destructive">
                <T>
                  Comments can contain up to{" "}
                  <Var>{MAIL_COMMENT_MAX_CHARS.toLocaleString(locale)}</Var> characters.
                </T>
              </p>
            ) : null}
            {atLimit ? (
              <p role="status" className="pt-1 text-xs text-destructive">
                <T>
                  You can attach up to <Var>{MAIL_REPLY_MAX_COMMENTS}</Var> comments per reply.
                </T>
              </p>
            ) : null}
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <Button variant="ghost-muted" size="xs" onClick={() => onClose(true)}>
                <T>Cancel</T>
              </Button>
              <Button size="xs" disabled={saveDisabled} onClick={submit}>
                {gt({ context: "verb, saves the comment" })`Save`}
              </Button>
            </div>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

interface ActiveTextSelection {
  readonly source: HTMLElement;
  readonly target: MailTextTarget;
  readonly anchor: MailTextAnchor;
  readonly range: Range;
  readonly placement: Pick<
    Parameters<typeof resolveSelectionToolbarPosition>[0],
    "bounds" | "selection" | "anchorLeft" | "release"
  >;
}

interface HoveredSection {
  readonly source: HTMLElement;
  readonly target: MailTextTarget;
  readonly section: HTMLElement;
  readonly top: number;
  readonly left: number;
}

function rectsOverlap(
  a: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  },
  b: DOMRect,
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function resolveHoverButtonPosition(
  section: HTMLElement,
  source: HTMLElement,
  viewport: HTMLElement,
  view: Window,
): { readonly top: number; readonly left: number } | null {
  const rect = section.getBoundingClientRect();
  const viewportRect = viewport.getBoundingClientRect();
  if (!isSelectionRectVisible(rect, [viewportRect])) return null;
  const sourceRect = source.getBoundingClientRect();
  const top = Math.max(
    viewportRect.top + HOVER_BUTTON_GAP,
    Math.min(rect.top, viewportRect.bottom - HOVER_BUTTON_SIZE - HOVER_BUTTON_GAP),
  );
  const rightEdge = Math.min(rect.right, sourceRect.right);
  const outsideLeft = rightEdge + HOVER_BUTTON_GAP;
  const maxWindowLeft = view.innerWidth - HOVER_BUTTON_SIZE - HOVER_BUTTON_GAP;
  let left =
    outsideLeft <= maxWindowLeft
      ? outsideLeft
      : Math.min(Math.min(rightEdge, viewportRect.right) - HOVER_BUTTON_SIZE, maxWindowLeft);
  const controls = [...section.querySelectorAll<HTMLElement>('[role="toolbar"], button')]
    .map((control) => control.getBoundingClientRect())
    .filter((controlRect) => controlRect.width > 0 && controlRect.height > 0)
    .toSorted((a, b) => b.right - a.right);
  for (const controlRect of controls) {
    const box = {
      left,
      top,
      right: left + HOVER_BUTTON_SIZE,
      bottom: top + HOVER_BUTTON_SIZE,
    };
    if (rectsOverlap(box, controlRect)) {
      left = Math.max(
        rect.left + HOVER_BUTTON_GAP,
        controlRect.left - HOVER_BUTTON_SIZE - HOVER_BUTTON_GAP,
      );
    }
  }
  return { top, left };
}

/** @public */
export function MailTextCommentViewport({
  viewport: externalViewport,
  className,
  children,
}: {
  readonly viewport?: HTMLElement | null | undefined;
  readonly className?: string | undefined;
  readonly children?: ReactNode;
}) {
  const ctx = use(MailTextCommentsContext);
  const [ownViewport, setOwnViewport] = useState<HTMLDivElement | null>(null);
  const viewport = externalViewport !== undefined ? externalViewport : ownViewport;

  const [selection, setSelection] = useState<ActiveTextSelection | null>(null);
  const [hovered, setHovered] = useState<HoveredSection | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const commentButtonRef = useRef<HTMLButtonElement>(null);
  const hoverButtonRef = useRef<HTMLDivElement>(null);
  const hoverHideTimerRef = useRef<number | null>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const gt = useGT();
  const view = useOwnerWindow();
  const portalContainer = usePortalContainer();

  const canComment = ctx?.canComment === true;
  const composerOpen = ctx?.activeComposer !== null;

  const handleSwipeReply = useStableCallback((sourceId: MessageId, section: HTMLElement | null) => {
    if (!ctx || !canComment || !viewport) return;
    const target = parseMailTextSourceKey(sourceId);
    if (!target || !canCommentOnMailTextTarget(ctx.messages, target)) return;
    const source = viewport.querySelector<HTMLElement>(
      `[data-assistant-citation-source="${CSS.escape(sourceId)}"]`,
    );
    if (!source) return;
    const element = section && source.contains(section) ? section : source;
    const anchor = captureMailSectionAnchor(source, element);
    if (!anchor) return;
    const range = source.ownerDocument.createRange();
    range.selectNodeContents(element);
    setSelection(null);
    setHovered(null);
    ctx.startNew({
      target,
      anchor,
      anchorElement: element,
      range: element.tagName === "TR" ? null : range,
      row: element.tagName === "TR" ? element : null,
      restoreFocus: null,
    });
  });

  const handleSelectionKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const toolbar = toolbarRef.current;
    if (!toolbar || event.isComposing || event.defaultPrevented) return;
    const button = commentButtonRef.current;
    if (button && !button.disabled) {
      const context = { editableFocus: isEditableFocused(event.target) };
      if (
        resolveShortcutCommand(event, keybindings, { context }) === "chat.citeSelection" &&
        (!context.editableFocus ||
          (viewport !== null && captureMailSelectionAnchor(viewport, view.getSelection()) !== null))
      ) {
        event.preventDefault();
        event.stopPropagation();
        button.click();
        return;
      }
    }
    if (
      toolbar.contains(event.target as Node) ||
      event.key !== "Tab" ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    if (!button || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    button.focus({ preventScroll: true });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures and positions the floating selection toolbar beside the active selection
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const viewportSize = { width: view.innerWidth, height: view.innerHeight };
    toolbar.style.left = "0px";
    toolbar.style.maxWidth = `${resolveSelectionToolbarMaxWidth({ bounds: selection.placement.bounds, viewport: viewportSize })}px`;
    const position = resolveSelectionToolbarPosition({
      ...selection.placement,
      release: selection.placement.release ?? null,
      size: { width: toolbar.offsetWidth, height: toolbar.offsetHeight },
      viewport: viewportSize,
    });
    toolbar.style.left = `${position.x}px`;
    toolbar.style.top = `${position.y}px`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks text selections inside the mail viewport to show the floating Comment toolbar
  useEffect(() => {
    if (!viewport || !canComment || !ctx) return;
    const clear = () => setSelection(null);
    const update = (release: SelectionPoint | null) => {
      const captured = captureMailSelectionAnchor(viewport, view.getSelection());
      if (!captured || !canCommentOnMailTextTarget(ctx.messages, captured.target)) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      setHovered(null);
      setSelection({
        source: captured.source,
        target: captured.target,
        anchor: captured.anchor,
        range: captured.range,
        placement: {
          bounds: viewportRect,
          selection: rect,
          anchorLeft: captured.source.getBoundingClientRect().left,
          release,
        },
      });
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    view.document.addEventListener("keydown", handleSelectionKeyDown, true);
    view.document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      view.document.removeEventListener("keydown", handleSelectionKeyDown, true);
      view.document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [canComment, ctx, view, viewport]);

  const clearHoverTimer = () => {
    if (hoverHideTimerRef.current !== null) {
      view.clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
  };

  const scheduleHoverHide = () => {
    clearHoverTimer();
    hoverHideTimerRef.current = view.setTimeout(() => {
      hoverHideTimerRef.current = null;
      setHovered(null);
    }, HOVER_HIDE_DELAY_MS);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks hovered sections and table rows for mouse users without mutating rendered Markdown DOM
  useEffect(() => {
    if (!viewport || !canComment || !ctx || composerOpen) return;
    const cancelHide = () => {
      if (hoverHideTimerRef.current !== null) {
        view.clearTimeout(hoverHideTimerRef.current);
        hoverHideTimerRef.current = null;
      }
    };
    const hideLater = () => {
      cancelHide();
      hoverHideTimerRef.current = view.setTimeout(() => {
        hoverHideTimerRef.current = null;
        setHovered(null);
      }, HOVER_HIDE_DELAY_MS);
    };
    let checkedSection: HTMLElement | null = null;
    let checkedCommentable = false;
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.buttons !== 0) return;
      if (toolbarRef.current) return;
      const hit = event.target instanceof Element ? event.target : null;
      if (hit && hoverButtonRef.current?.contains(hit)) {
        cancelHide();
        return;
      }
      const section = swipeSectionAt(event.target, viewport, event.clientY);
      const source = section?.closest<HTMLElement>("[data-assistant-citation-source]");
      const rawKey = source?.dataset.assistantCitationSource;
      const target = rawKey ? parseMailTextSourceKey(rawKey) : null;
      if (!section || !source || !target || !canCommentOnMailTextTarget(ctx.messages, target)) {
        checkedSection = null;
        checkedCommentable = false;
        hideLater();
        return;
      }
      if (
        section !== checkedSection ||
        (!checkedCommentable && (section.textContent?.trim() ?? "") !== "")
      ) {
        checkedSection = section;
        checkedCommentable = captureMailSectionAnchor(source, section) !== null;
      }
      if (!checkedCommentable) {
        hideLater();
        return;
      }
      cancelHide();
      const position = resolveHoverButtonPosition(section, source, viewport, view);
      if (!position) {
        setHovered(null);
        return;
      }
      const { top, left } = position;
      setHovered((previous) =>
        previous?.section === section &&
        Math.abs(previous.top - top) < 2 &&
        Math.abs(previous.left - left) < 2
          ? previous
          : { source, target, section, top, left },
      );
    };
    const onPointerLeave = () => {
      checkedSection = null;
      checkedCommentable = false;
      hideLater();
    };
    const onScroll = () => setHovered(null);
    viewport.addEventListener("pointermove", onPointerMove, { passive: true });
    viewport.addEventListener("pointerleave", onPointerLeave);
    viewport.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      cancelHide();
      viewport.removeEventListener("pointermove", onPointerMove);
      viewport.removeEventListener("pointerleave", onPointerLeave);
      viewport.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [canComment, composerOpen, ctx, view, viewport]);

  const visibleSelection = canComment && !composerOpen ? selection : null;
  const visibleHovered = canComment && !composerOpen && !visibleSelection ? hovered : null;
  const selectionTooLong =
    visibleSelection !== null &&
    visibleSelection.anchor.quote.length > COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS;

  const openFromSelection = () => {
    if (!ctx || !visibleSelection || selectionTooLong) return;
    const { source, target, anchor, range } = visibleSelection;
    view.getSelection()?.removeAllRanges();
    actionsRef.current?.cancel();
    setSelection(null);
    ctx.startNew({
      target,
      anchor,
      anchorElement: source,
      range,
      row: null,
      restoreFocus: null,
    });
  };

  const openFromHover = () => {
    if (!ctx || !visibleHovered) return;
    const { source, target, section } = visibleHovered;
    const anchor = captureMailSectionAnchor(source, section);
    setHovered(null);
    if (!anchor) return;
    const range = source.ownerDocument.createRange();
    range.selectNodeContents(section);
    ctx.startNew({
      target,
      anchor,
      anchorElement: section,
      range: section.tagName === "TR" ? null : range,
      row: section.tagName === "TR" ? section : null,
      restoreFocus: null,
    });
  };

  const overlays = (
    <>
      {canComment && viewport ? (
        <MessageSwipeReply viewport={viewport} swipeTarget="section" onReply={handleSwipeReply} />
      ) : null}
      {visibleSelection
        ? createPortal(
            <div
              ref={toolbarRef}
              role="toolbar"
              aria-label={gt`Selection actions`}
              data-mail-text-selection-toolbar=""
              data-citation-exclude="true"
              data-swipe-reply-ignore=""
              className="fixed z-[120] flex flex-wrap gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
              onPointerDown={(event) => event.preventDefault()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  actionsRef.current?.cancel();
                  setSelection(null);
                }
              }}
            >
              <Button
                ref={commentButtonRef}
                type="button"
                size="sm"
                variant="ghost"
                disabled={selectionTooLong}
                aria-label={
                  selectionTooLong
                    ? gt`Selection is too long to comment on`
                    : gt`Comment on selected text`
                }
                onClick={openFromSelection}
              >
                <MessageSquarePlusIcon aria-hidden="true" />
                {selectionTooLong
                  ? gt`Shorten selection`
                  : gt({ context: "verb, adds a comment on selected text" })`Comment`}
              </Button>
            </div>,
            portalContainer ?? document.body,
          )
        : null}
      {visibleHovered
        ? createPortal(
            <div
              ref={hoverButtonRef}
              data-mail-section-comment-trigger=""
              data-citation-exclude="true"
              data-swipe-reply-ignore=""
              className="fixed z-[120]"
              style={{ top: `${visibleHovered.top}px`, left: `${visibleHovered.left}px` }}
              onPointerEnter={clearHoverTimer}
              onPointerLeave={scheduleHoverHide}
            >
              <Button
                type="button"
                size="icon-xs"
                variant="outline"
                aria-label={
                  visibleHovered.section.tagName === "TR"
                    ? gt`Comment on table row`
                    : gt`Comment on section`
                }
                onClick={openFromHover}
              >
                <MessageSquarePlusIcon aria-hidden="true" />
              </Button>
            </div>,
            portalContainer ?? document.body,
          )
        : null}
    </>
  );

  if (externalViewport !== undefined) {
    return (
      <>
        {children}
        {overlays}
      </>
    );
  }

  return (
    <div ref={setOwnViewport} className={className}>
      {children}
      {overlays}
    </div>
  );
}

interface PlacedComment {
  readonly comment: MailTextComment;
  readonly sent: boolean;
  readonly resolved: ResolvedMailTextComment;
}

interface CommentSlot {
  readonly key: string;
  readonly host: HTMLDivElement;
  readonly items: ReadonlyArray<PlacedComment>;
}

/** @public */
export function MailCommentableText({
  seq,
  file,
  className,
  children,
}: {
  readonly seq: number;
  readonly file: string | null;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  const ctx = use(MailTextCommentsContext);
  const gt = useGT();
  const portalContainer = usePortalContainer();
  const sourceRef = useRef<HTMLDivElement>(null);
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  const slotsRef = useRef<Map<HTMLElement, HTMLDivElement>>(new Map());
  const [slots, setSlots] = useState<ReadonlyArray<CommentSlot>>([]);
  const [unresolved, setUnresolved] = useState<
    ReadonlyArray<{ readonly comment: MailTextComment; readonly sent: boolean }>
  >([]);
  const [pickingIndex, setPickingIndex] = useState<number | null>(null);
  const [pickingSections, setPickingSections] = useState<ReadonlyArray<HTMLElement>>([]);

  const sourceKey = mailTextSourceKey({ seq, file });
  const canComment = ctx?.canComment === true;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this text region so clicks from the comment strip can focus its comments
  useEffect(() => {
    if (!ctx) return;
    const source = sourceRef.current;
    ctx.registerSource(sourceKey, source);
    return () => ctx.registerSource(sourceKey, null);
  }, [ctx, sourceKey]);

  const ctxMessages = ctx?.messages;
  const ctxComments = ctx?.comments;

  const syncDomComments = useEffectEvent(
    (
      source: HTMLElement,
      messages: ReadonlyArray<MailMessageView>,
      comments: ReadonlyArray<MailComment>,
      target: MailTextTarget,
    ) => {
      const region = mailTextCommentsOn(messages, comments, target);
      const all: Array<{ readonly comment: MailTextComment; readonly sent: boolean }> = [
        ...region.sent.map((comment) => ({ comment, sent: true })),
        ...region.waiting.map((comment) => ({ comment, sent: false })),
      ];

      const ranges: Range[] = [];
      const rows = new Set<HTMLElement>();
      const grouped = new Map<HTMLElement, Array<PlacedComment>>();
      const missing: Array<{ readonly comment: MailTextComment; readonly sent: boolean }> = [];

      for (const entry of all) {
        const resolved = resolveMailTextComment(source, entry.comment.on);
        if (!resolved) {
          missing.push(entry);
          continue;
        }
        if (resolved.row) {
          rows.add(resolved.row);
        } else if (resolved.kind === "range") {
          ranges.push(resolved.range);
        }
        const list = grouped.get(resolved.anchorBlock) ?? [];
        list.push({ ...entry, resolved });
        grouped.set(resolved.anchorBlock, list);
      }

      for (const previous of source.querySelectorAll<HTMLElement>("[data-mail-commented-row]")) {
        if (!rows.has(previous)) previous.removeAttribute("data-mail-commented-row");
      }
      for (const row of rows) row.setAttribute("data-mail-commented-row", "");

      const activeHosts = slotsRef.current;
      for (const [anchor, host] of activeHosts) {
        if (!grouped.has(anchor) || !anchor.isConnected || !source.contains(anchor)) {
          host.remove();
          activeHosts.delete(anchor);
        }
      }

      const nextSlots: CommentSlot[] = [];
      let slotNumber = 0;
      for (const [anchorBlock, items] of grouped) {
        let host = activeHosts.get(anchorBlock);
        if (!host) {
          host = source.ownerDocument.createElement("div");
          host.setAttribute("data-mail-comment-slot", "");
          host.setAttribute("data-citation-exclude", "true");
          host.setAttribute("data-swipe-reply-ignore", "");
          host.className = "select-none";
          activeHosts.set(anchorBlock, host);
        }
        if (host.previousElementSibling !== anchorBlock) {
          anchorBlock.after(host);
        }
        slotNumber += 1;
        nextSlots.push({ key: `${sourceKey}:${slotNumber}`, host, items });
      }

      setSlots(nextSlots);
      setUnresolved(missing);
      return addCssHighlights(
        source.ownerDocument,
        PASSIVE_HIGHLIGHT_NAME,
        PASSIVE_HIGHLIGHT_MARKER,
        ranges,
      );
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves comment anchors against rendered Markdown and re-resolves when the DOM is redrawn
  useEffect(() => {
    const source = sourceRef.current;
    if (!source || !ctxMessages || !ctxComments) return;
    const target = { seq, file };
    let disposeHighlights = syncDomComments(source, ctxMessages, ctxComments, target);
    const observer = new MutationObserver((records) => {
      const relevant = records.some((record) => {
        const targetNode =
          record.target.nodeType === Node.ELEMENT_NODE
            ? (record.target as Element)
            : record.target.parentElement;
        if (targetNode?.closest("[data-mail-comment-slot]")) return false;
        if (record.type === "attributes") {
          return (
            record.attributeName !== "data-mail-commented-row" &&
            record.attributeName !== "data-mail-comment-active-row" &&
            record.attributeName !== "data-swipe-reply-section" &&
            record.attributeName !== "data-swipe-reply-release"
          );
        }
        const changedNodes = [...record.addedNodes, ...record.removedNodes];
        return changedNodes.some(
          (node) => !(node instanceof Element && node.hasAttribute("data-mail-comment-slot")),
        );
      });
      if (!relevant) return;
      disposeHighlights();
      disposeHighlights = syncDomComments(source, ctxMessages, ctxComments, target);
    });
    observer.observe(source, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      disposeHighlights();
      for (const row of source.querySelectorAll<HTMLElement>("[data-mail-commented-row]")) {
        row.removeAttribute("data-mail-commented-row");
      }
      for (const host of slotsRef.current.values()) host.remove();
      slotsRef.current.clear();
    };
  }, [ctxComments, ctxMessages, file, seq]);

  const activePickedSection =
    pickingIndex !== null ? (pickingSections[pickingIndex] ?? null) : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the section or table row currently focused during keyboard section-picking mode
  useEffect(() => {
    if (!activePickedSection) return;
    activePickedSection.setAttribute("data-swipe-reply-section", "");
    activePickedSection.scrollIntoView({ block: "nearest" });
    return () => {
      activePickedSection.removeAttribute("data-swipe-reply-section");
    };
  }, [activePickedSection]);

  const stopPicking = () => {
    setPickingIndex(null);
    setPickingSections([]);
  };

  const startPicking = () => {
    const source = sourceRef.current;
    if (!source || !canComment) return;
    const sections = swipeableSectionsIn(source).filter(
      (section) => captureMailSectionAnchor(source, section) !== null,
    );
    if (sections.length === 0) return;
    setPickingSections(sections);
    setPickingIndex(0);
  };

  const openPickedSection = () => {
    const source = sourceRef.current;
    if (!ctx || !source || !activePickedSection) return;
    const anchor = captureMailSectionAnchor(source, activePickedSection);
    const picked = activePickedSection;
    stopPicking();
    if (!anchor) return;
    const range = source.ownerDocument.createRange();
    range.selectNodeContents(picked);
    ctx.startNew({
      target: { seq, file },
      anchor,
      anchorElement: picked,
      range: picked.tagName === "TR" ? null : range,
      row: picked.tagName === "TR" ? picked : null,
      restoreFocus: pickerButtonRef.current,
    });
  };

  const onPickerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (pickingIndex === null) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      setPickingIndex((current) =>
        current === null ? 0 : (current + 1) % Math.max(1, pickingSections.length),
      );
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      setPickingIndex((current) =>
        current === null
          ? 0
          : (current - 1 + pickingSections.length) % Math.max(1, pickingSections.length),
      );
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      setPickingIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      setPickingIndex(Math.max(0, pickingSections.length - 1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      openPickedSection();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      stopPicking();
    }
  };

  if (!ctx) {
    return <div className={className}>{children}</div>;
  }

  return (
    <div
      data-message-role="agent"
      data-message-id={sourceKey}
      data-mail-comment-seq={seq}
      data-mail-comment-file={file ?? undefined}
      className={cn("relative", className)}
    >
      {canComment ? (
        <button
          ref={pickerButtonRef}
          type="button"
          data-citation-exclude="true"
          data-swipe-reply-ignore=""
          data-mail-section-picker=""
          className="sr-only focus:not-sr-only focus:mb-2 focus:inline-flex focus:items-center focus:gap-1.5 focus:rounded-md focus:border focus:border-border focus:bg-popover focus:px-2.5 focus:py-1 focus:text-xs focus:font-medium focus:text-popover-foreground focus:outline-2 focus:outline-ring"
          onClick={() => {
            if (pickingIndex === null) startPicking();
            else openPickedSection();
          }}
          onKeyDown={onPickerKeyDown}
          onBlur={() => {
            if (pickingIndex !== null) stopPicking();
          }}
        >
          <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
          {pickingIndex === null
            ? gt`Comment on a section or table row`
            : activePickedSection?.tagName === "TR"
              ? gt`Row ${{ current: pickingIndex + 1 }} of ${{ total: pickingSections.length }}: arrows to move, Enter to comment`
              : gt`Section ${{ current: pickingIndex + 1 }} of ${{ total: pickingSections.length }}: arrows to move, Enter to comment`}
        </button>
      ) : null}
      <div
        ref={sourceRef}
        data-swipe-reply-surface={canComment ? "true" : undefined}
        data-assistant-citation-source={sourceKey}
      >
        {children}
      </div>
      {slots.map((slot) =>
        createPortal(
          <InlineCommentList
            items={slot.items.map(({ comment, sent, resolved }) => ({
              comment,
              sent,
              onEdit:
                !sent && canComment
                  ? (trigger) =>
                      ctx.openEdit(comment, resolved.row ?? resolved.anchorBlock, resolved, trigger)
                  : undefined,
              onRemove: !sent && canComment ? () => ctx.remove([comment.id]) : undefined,
            }))}
          />,
          slot.host,
          slot.key,
        ),
      )}
      {unresolved.length > 0 ? (
        <div
          data-mail-unresolved-comments=""
          data-citation-exclude="true"
          data-swipe-reply-ignore=""
          className="mt-2 select-none"
        >
          <InlineCommentList
            items={unresolved.map(({ comment, sent }) => ({
              comment,
              sent,
              onEdit:
                !sent && canComment
                  ? (trigger) => ctx.openEdit(comment, trigger, null, trigger)
                  : undefined,
              onRemove: !sent && canComment ? () => ctx.remove([comment.id]) : undefined,
            }))}
          />
        </div>
      ) : null}
      {pickingIndex !== null && activePickedSection
        ? createPortal(
            <div
              role="status"
              aria-live="polite"
              data-citation-exclude="true"
              data-swipe-reply-ignore=""
              className="pointer-events-none fixed bottom-4 left-1/2 z-[120] -translate-x-1/2 rounded-full border border-border bg-popover px-3 py-1 text-xs text-popover-foreground shadow-md"
            >
              {activePickedSection.tagName === "TR"
                ? gt`Table row (${{ current: pickingIndex + 1 }}/${{ total: pickingSections.length }}) · ↑↓ move · Enter to comment · Esc cancel`
                : gt`Section (${{ current: pickingIndex + 1 }}/${{ total: pickingSections.length }}) · ↑↓ move · Enter to comment · Esc cancel`}
            </div>,
            portalContainer ?? document.body,
          )
        : null}
    </div>
  );
}

function InlineCommentList({
  items,
}: {
  readonly items: ReadonlyArray<{
    readonly comment: MailTextComment;
    readonly sent: boolean;
    readonly onEdit?: ((trigger: HTMLElement) => void) | undefined;
    readonly onRemove?: (() => void) | undefined;
  }>;
}) {
  return (
    <div className="my-1.5 flex flex-col gap-1.5">
      {items.map(({ comment, sent, onEdit, onRemove }) => (
        <InlineCommentCard
          key={comment.id}
          comment={comment}
          sent={sent}
          onEdit={onEdit}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
}

function InlineCommentCard({
  comment,
  sent,
  onEdit,
  onRemove,
}: {
  readonly comment: MailTextComment;
  readonly sent: boolean;
  readonly onEdit?: ((trigger: HTMLElement) => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
}) {
  const gt = useGT();
  const label = formatAnchorLabel(gt, comment.on);
  const body = (
    <>
      <span className="font-semibold text-foreground" dir={textDirection(label)}>
        {label}
      </span>
      <span className="text-muted-foreground">: </span>
      <span className="whitespace-pre-wrap wrap-anywhere" dir={textDirection(comment.text)}>
        {comment.text}
      </span>
    </>
  );

  return (
    <div
      data-mail-inline-comment={comment.id}
      data-mail-inline-comment-state={sent ? "sent" : "waiting"}
      className={cn(
        "group/inline-comment flex items-start gap-2 rounded-lg border px-2.5 py-2 text-xs leading-relaxed",
        sent
          ? "border-border bg-muted/40 text-muted-foreground"
          : "border-primary/35 bg-primary/[0.08] text-foreground/90",
      )}
    >
      <MessageCircleIcon
        aria-hidden="true"
        className={cn("mt-0.5 size-3.5 shrink-0", sent ? "text-muted-foreground" : "text-primary")}
      />
      {onEdit ? (
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={(event) => onEdit(event.currentTarget)}
        >
          {body}
        </button>
      ) : (
        <div className="min-w-0 flex-1">{body}</div>
      )}
      {onRemove ? (
        <span className="-my-0.5 -me-1 shrink-0 opacity-0 transition-opacity group-hover/inline-comment:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          <Button
            variant="ghost-muted"
            size="icon-xs"
            aria-label={gt`Remove comment on ${{ label }}`}
            onClick={onRemove}
          >
            <XIcon className="size-3" />
          </Button>
        </span>
      ) : null}
    </div>
  );
}
