import { useIsFocused } from "@react-navigation/native";
import { withoutMailComments } from "@t3tools/client-runtime/mail-pins";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  mailCardOf,
  type MailComment,
  type MailDetail,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { use, useEffect, useRef, useState, type ReactNode } from "react";

import { useStableCallback } from "../../../lib/useStableCallback";
import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import { isMailCommentSent } from "../mailCommentEditor";
import type { MailRef } from "../mailDraft";
import { MailCardStackModal } from "./MailCardFullView";
import {
  MailCardsContext,
  type CardFocusTarget,
  type MailCardOverlayActions,
  type MailCardsContextValue,
  type OpenedCard,
  type ResolvedCardLayer,
} from "./MailCardsContext";
import {
  hasMailHtmlCard,
  hasMailResultRow,
  withMailHtmlComment,
  withMailResultComment,
} from "./mailCardsLogic";

interface CardOverlayState {
  readonly nextOpening: number;
  readonly stack: ReadonlyArray<OpenedCard>;
}

const EMPTY_OVERLAY: CardOverlayState = { nextOpening: 0, stack: [] };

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
