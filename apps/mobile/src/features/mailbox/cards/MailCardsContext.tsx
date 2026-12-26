import { useIsFocused } from "@react-navigation/native";
import { withoutMailComments } from "@t3tools/client-runtime/mail-pins";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  mailCardOf,
  type MailCard,
  type MailComment,
  type MailDetail,
  type MailId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";

import { useStableCallback } from "../../../lib/useStableCallback";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { isMailCommentSent, type CommentSaveOptions } from "../mailCommentEditor";
import type { MailRef } from "../mailDraft";
import { useMailPins } from "../MailPins";
import { MailCardStackModal } from "./MailCardFullView";
import {
  hasMailHtmlCard,
  hasMailResultRow,
  withMailHtmlComment,
  withMailResultComment,
} from "./mailCardsLogic";

export interface MailCardOverlayActions {
  readonly flush: () => boolean;
  readonly dismissActive?: () => boolean;
}

export interface CardFocusTarget {
  readonly rowId?: string | undefined;
  readonly pairIndex?: number | undefined;
  readonly side?: "before" | "after" | undefined;
}

export interface MailCardsContextValue {
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly sending: boolean;
  readonly openPreview: (seq: number, cardId: string) => void;
  readonly openFull: (seq: number, cardId: string, focus?: CardFocusTarget) => void;
  readonly saveResultComment: (
    input: {
      readonly id: string;
      readonly seq: number;
      readonly card: string;
      readonly row: string;
      readonly text: string;
    },
    options?: CommentSaveOptions,
  ) => boolean;
  readonly saveHtmlComment: (
    input: {
      readonly id: string;
      readonly seq: number;
      readonly card: string;
      readonly part?: string | undefined;
      readonly quote?: string | undefined;
      readonly text: string;
    },
    options?: CommentSaveOptions,
  ) => boolean;
  readonly removeComments: (ids: ReadonlyArray<string>) => boolean;
  readonly flushDraft: () => void;
  readonly registerEditor: (flush: () => void) => () => void;
  readonly notifyEditorClosed: () => void;
}

export interface OpenedCard {
  readonly stage: "preview" | "full";
  readonly mailId: MailId;
  readonly seq: number;
  readonly cardId: string;
  readonly opening: number;
  readonly focus?: CardFocusTarget | undefined;
}

export interface ResolvedCardLayer {
  readonly entry: OpenedCard;
  readonly message: AgentMailMessage;
  readonly card: MailCard;
}

interface CardOverlayState {
  readonly nextOpening: number;
  readonly stack: ReadonlyArray<OpenedCard>;
}

const EMPTY_OVERLAY: CardOverlayState = { nextOpening: 0, stack: [] };

const MailCardsContext = createContext<MailCardsContextValue | null>(null);

export function useOptionalMailCards(): MailCardsContextValue | null {
  return use(MailCardsContext);
}

export function useMailCards(): MailCardsContextValue {
  const value = use(MailCardsContext);
  if (value === null) throw new Error("useMailCards needs a MailCardsProvider around it.");
  return value;
}

export function findMailCardForComment(
  messages: ReadonlyArray<MailMessageView>,
  { seq, on }: MailComment,
): { readonly cardId: string; readonly focus?: CardFocusTarget | undefined } | null {
  if (on.what === "result") {
    return hasMailResultRow(messages, { seq, card: on.card, row: on.row })
      ? { cardId: on.card, focus: { rowId: on.row } }
      : null;
  }
  if (on.what === "html") {
    return hasMailHtmlCard(messages, { seq, card: on.card }) ? { cardId: on.card } : null;
  }
  if (on.what !== "text" || on.file === null) return null;
  const message = messages.find((each) => each.seq === seq);
  if (message?.by !== "agent" || message.cards === undefined) return null;
  if (message.documents?.some(({ file }) => file === on.file)) return null;
  const match = Object.entries(message.cards).find(([, { full }]) =>
    full.preset === "document"
      ? full.file === on.file
      : full.preset === "before_after" &&
        full.pairs.some(({ before, after }) => before === on.file || after === on.file),
  );
  if (match === undefined) return null;
  const [cardId, card] = match;
  const pairIndex =
    card.full.preset === "before_after"
      ? card.full.pairs.findIndex(({ before, after }) => before === on.file || after === on.file)
      : -1;
  const side =
    card.full.preset === "before_after" && pairIndex >= 0
      ? card.full.pairs[pairIndex]?.after === on.file
        ? "after"
        : "before"
      : undefined;
  return { cardId, focus: pairIndex >= 0 ? { pairIndex, side } : undefined };
}

export function useOpenMailComment(comment: MailComment): (() => void) | null {
  const { open } = useMailPins();
  const cards = useOptionalMailCards();
  const { id, seq, on } = comment;
  if (on.what === "picture") return () => open(seq, on.file, id);
  if (cards === null) return null;
  const target = findMailCardForComment(cards.messages, comment);
  return target === null ? null : () => cards.openFull(seq, target.cardId, target.focus);
}

export function MailCardsProvider(props: {
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly sending?: boolean | undefined;
  readonly onChange: (update: (reply: MailReply) => MailReply) => boolean;
  readonly onFlushDraft?: (() => void) | undefined;
  readonly onRegisterEditor?: ((flush: () => void) => () => void) | undefined;
  readonly children: ReactNode;
}) {
  const {
    mail,
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    sending = false,
    onChange,
    onFlushDraft,
    onRegisterEditor,
    children,
  } = props;
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const screenActive = useIsFocused() && (tabActivity?.active ?? true);
  const [overlay, setOverlay] = useState<CardOverlayState>(EMPTY_OVERLAY);
  const topActionsRef = useRef<MailCardOverlayActions | null>(null);
  if (overlay.stack.length > 0 && overlay.stack.some((entry) => entry.mailId !== mail.id)) {
    setOverlay((current) => ({ nextOpening: current.nextOpening, stack: [] }));
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes card overlays on tab blur only after the active comment editor settles
  useEffect(() => {
    if (screenActive || overlay.stack.length === 0) return;
    if (topActionsRef.current !== null && !topActionsRef.current.flush()) return;
    onFlushDraft?.();
    setOverlay((current) => ({ nextOpening: current.nextOpening, stack: [] }));
  }, [onFlushDraft, overlay.stack.length, screenActive]);

  const findCard = (seq: number, cardId: string) => {
    const message = messages.find(
      (each): each is AgentMailMessage => each.by === "agent" && each.seq === seq,
    );
    if (message === undefined) return null;
    const card = mailCardOf(message.cards, cardId);
    return card === undefined ? null : { message, card };
  };

  const openPreview = (seq: number, cardId: string) => {
    if (!screenActive || findCard(seq, cardId) === null) return;
    setOverlay((current) => {
      const opening = current.nextOpening + 1;
      const nextEntry: OpenedCard = {
        stage: "preview",
        mailId: mail.id,
        seq,
        cardId,
        opening,
      };
      const base =
        current.stack.at(-1)?.stage === "preview" ? current.stack.slice(0, -1) : current.stack;
      const deduped = base.filter((entry) => !(entry.seq === seq && entry.cardId === cardId));
      return { nextOpening: opening, stack: [...deduped, nextEntry] };
    });
  };

  const openFull = (seq: number, cardId: string, focus?: CardFocusTarget) => {
    if (!screenActive || findCard(seq, cardId) === null) return;
    setOverlay((current) => {
      const opening = current.nextOpening + 1;
      const base =
        current.stack.at(-1)?.stage === "preview" ? current.stack.slice(0, -1) : current.stack;
      const deduped = base.filter((entry) => !(entry.seq === seq && entry.cardId === cardId));
      return {
        nextOpening: opening,
        stack: [...deduped, { stage: "full", mailId: mail.id, seq, cardId, opening, focus }],
      };
    });
  };

  const promoteTopToFull = () => {
    setOverlay((current) => {
      const top = current.stack.at(-1);
      if (top === undefined) return current;
      const opening = current.nextOpening + 1;
      return {
        nextOpening: opening,
        stack: [...current.stack.slice(0, -1), { ...top, stage: "full", opening }],
      };
    });
  };

  const closeTop = () => {
    setOverlay((current) =>
      current.stack.length === 0
        ? current
        : { nextOpening: current.nextOpening, stack: current.stack.slice(0, -1) },
    );
  };

  const notifyEditorClosed = useStableCallback(() => {
    if (screenActive || overlay.stack.length === 0) return;
    onFlushDraft?.();
    setOverlay((current) => ({ nextOpening: current.nextOpening, stack: [] }));
  });

  const value: MailCardsContextValue = {
    mail,
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    sending,
    openPreview,
    openFull,
    saveResultComment: (input, options) =>
      !sending &&
      hasMailResultRow(messages, input) &&
      onChange((reply) => {
        if (isMailCommentSent(messages, input.id)) return reply;
        if (options?.updateOnly && !reply.comments.some((comment) => comment.id === input.id)) {
          return reply;
        }
        return withMailResultComment(messages, reply, input);
      }),
    saveHtmlComment: (input, options) =>
      !sending &&
      hasMailHtmlCard(messages, input) &&
      onChange((reply) => {
        if (isMailCommentSent(messages, input.id)) return reply;
        if (options?.updateOnly && !reply.comments.some((comment) => comment.id === input.id)) {
          return reply;
        }
        return withMailHtmlComment(messages, reply, input);
      }),
    removeComments: (ids) =>
      !sending && onChange((reply) => withoutMailComments(messages, reply, ids)),
    flushDraft: () => onFlushDraft?.(),
    registerEditor: (flush) => onRegisterEditor?.(flush) ?? (() => {}),
    notifyEditorClosed,
  };

  const resolvedStack: ReadonlyArray<ResolvedCardLayer> = overlay.stack.flatMap((entry) => {
    if (entry.mailId !== mail.id) return [];
    const found = findCard(entry.seq, entry.cardId);
    return found === null ? [] : [{ entry, ...found }];
  });

  return (
    <MailCardsContext value={value}>
      {children}
      {resolvedStack.length > 0 ? (
        <MailCardStackModal
          stack={resolvedStack}
          topActionsRef={topActionsRef}
          onOpenFull={promoteTopToFull}
          onCloseTop={closeTop}
        />
      ) : null}
    </MailCardsContext>
  );
}
