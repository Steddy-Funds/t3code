import { useIsFocused } from "@react-navigation/native";
import { withoutMailComments } from "@t3tools/client-runtime/mail-pins";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  mailCardOf,
  type MailComment,
  type MailDetail,
  type MailId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { createContext, use, useState, type ReactNode } from "react";

import { NativeWorkspaceTabActivityContext } from "../../../native/v5-workspace-context";
import type { MailRef } from "../mailDraft";
import { useMailPins } from "../MailPins";
import { MailCardOverlay } from "./MailCardFullView";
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
  readonly openPreview: (seq: number, cardId: string) => void;
  readonly openFull: (seq: number, cardId: string, focus?: CardFocusTarget) => void;
  readonly saveResultComment: (input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly row: string;
    readonly text: string;
  }) => boolean;
  readonly saveResultDraft: (input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly row: string;
    readonly text: string;
  }) => boolean;
  readonly saveHtmlComment: (input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly part?: string | undefined;
    readonly quote?: string | undefined;
    readonly text: string;
  }) => boolean;
  readonly removeComments: (ids: ReadonlyArray<string>) => boolean;
  readonly removeDraftComments: (ids: ReadonlyArray<string>) => boolean;
  readonly flushDraft: () => void;
  readonly registerEditor: (flush: () => void) => () => void;
}

interface OpenedCard {
  readonly stage: "preview" | "full";
  readonly mailId: MailId;
  readonly seq: number;
  readonly cardId: string;
  readonly opening: number;
  readonly focus?: CardFocusTarget | undefined;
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

export function useOpenMailComment({ id, seq, on }: MailComment): (() => void) | null {
  const { open } = useMailPins();
  const cards = useOptionalMailCards();
  if (on.what === "picture") return () => open(seq, on.file, id);
  if (cards === null) return null;
  if (on.what === "result") {
    return hasMailResultRow(cards.messages, { seq, card: on.card, row: on.row })
      ? () => cards.openFull(seq, on.card, { rowId: on.row })
      : null;
  }
  if (on.what === "html") {
    return hasMailHtmlCard(cards.messages, { seq, card: on.card })
      ? () => cards.openFull(seq, on.card)
      : null;
  }
  if (on.what !== "text" || on.file === null) return null;
  const message = cards.messages.find((each) => each.seq === seq);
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
  return () => cards.openFull(seq, cardId, pairIndex >= 0 ? { pairIndex, side } : undefined);
}

export function MailCardsProvider(props: {
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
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
    onChange,
    onFlushDraft,
    onRegisterEditor,
    children,
  } = props;
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const screenActive = useIsFocused() && (tabActivity?.active ?? true);
  const [overlay, setOverlay] = useState<CardOverlayState>(EMPTY_OVERLAY);
  if (
    overlay.stack.length > 0 &&
    (!screenActive || overlay.stack.some((entry) => entry.mailId !== mail.id))
  ) {
    setOverlay((current) => ({ nextOpening: current.nextOpening, stack: [] }));
  }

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

  const value: MailCardsContextValue = {
    mail,
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    openPreview,
    openFull,
    saveResultComment: (input) =>
      canComment &&
      hasMailResultRow(messages, input) &&
      onChange((reply) => withMailResultComment(messages, reply, input)),
    saveResultDraft: (input) =>
      hasMailResultRow(messages, input) &&
      onChange((reply) => withMailResultComment(messages, reply, input)),
    saveHtmlComment: (input) =>
      canComment &&
      hasMailHtmlCard(messages, input) &&
      onChange((reply) => withMailHtmlComment(messages, reply, input)),
    removeComments: (ids) =>
      canComment && onChange((reply) => withoutMailComments(messages, reply, ids)),
    removeDraftComments: (ids) => onChange((reply) => withoutMailComments(messages, reply, ids)),
    flushDraft: () => onFlushDraft?.(),
    registerEditor: (flush) => onRegisterEditor?.(flush) ?? (() => {}),
  };

  const resolvedStack = screenActive
    ? overlay.stack.flatMap((entry) => {
        if (entry.mailId !== mail.id) return [];
        const found = findCard(entry.seq, entry.cardId);
        return found === null ? [] : [{ entry, ...found }];
      })
    : [];
  const top = resolvedStack.at(-1);

  return (
    <MailCardsContext value={value}>
      {children}
      {top !== undefined ? (
        <MailCardOverlay
          stage={top.entry.stage}
          message={top.message}
          cardId={top.entry.cardId}
          card={top.card}
          opening={top.entry.opening}
          focus={top.entry.focus}
          onOpenFull={promoteTopToFull}
          onClose={closeTop}
        />
      ) : null}
    </MailCardsContext>
  );
}
