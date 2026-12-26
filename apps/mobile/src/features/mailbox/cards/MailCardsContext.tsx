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
  readonly flush: () => void;
  readonly dismissActive?: () => boolean;
}

export interface CardFocusTarget {
  readonly rowId?: string | undefined;
  readonly pairIndex?: number | undefined;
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
  readonly saveHtmlComment: (input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly part?: string | undefined;
    readonly quote?: string | undefined;
    readonly text: string;
  }) => boolean;
  readonly removeComments: (ids: ReadonlyArray<string>) => boolean;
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
  return () => cards.openFull(seq, cardId, pairIndex >= 0 ? { pairIndex } : undefined);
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
  const [opened, setOpened] = useState<OpenedCard | null>(null);
  if (opened !== null && opened.mailId !== mail.id) setOpened(null);

  const findCard = (seq: number, cardId: string) => {
    const message = messages.find(
      (each): each is AgentMailMessage => each.by === "agent" && each.seq === seq,
    );
    if (message === undefined) return null;
    const card = mailCardOf(message.cards, cardId);
    return card === undefined ? null : { message, card };
  };

  const openPreview = (seq: number, cardId: string) => {
    if (findCard(seq, cardId) === null) return;
    setOpened((last) => ({
      stage: "preview",
      mailId: mail.id,
      seq,
      cardId,
      opening: (last?.opening ?? 0) + 1,
    }));
  };

  const openFull = (seq: number, cardId: string, focus?: CardFocusTarget) => {
    if (findCard(seq, cardId) === null) return;
    setOpened((last) => ({
      stage: "full",
      mailId: mail.id,
      seq,
      cardId,
      opening: (last?.opening ?? 0) + 1,
      focus,
    }));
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
    saveHtmlComment: (input) =>
      canComment &&
      hasMailHtmlCard(messages, input) &&
      onChange((reply) => withMailHtmlComment(messages, reply, input)),
    removeComments: (ids) =>
      canComment && onChange((reply) => withoutMailComments(messages, reply, ids)),
    flushDraft: () => onFlushDraft?.(),
    registerEditor: (flush) => onRegisterEditor?.(flush) ?? (() => {}),
  };

  const active = opened?.mailId === mail.id ? findCard(opened.seq, opened.cardId) : null;

  return (
    <MailCardsContext value={value}>
      {children}
      {opened !== null && active !== null ? (
        <MailCardOverlay
          stage={opened.stage}
          message={active.message}
          cardId={opened.cardId}
          card={active.card}
          opening={opened.opening}
          focus={opened.focus}
          onOpenFull={() => openFull(opened.seq, opened.cardId)}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </MailCardsContext>
  );
}
