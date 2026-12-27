import { withoutMailComments } from "@t3tools/client-runtime/mail-pins";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import {
  mailCardOf,
  mailCardOpens,
  type MailComment,
  type MailDetail,
  type MailId,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { createContext, type ReactNode, use, useState } from "react";

import type { MailRef } from "../mailDraft";
import { useMailPins } from "../MailPins";
import { useMailTextComments } from "../MailTextComments";
import { type CardFocusTarget, MailCardOverlay } from "./MailCardFullView";
import { withMailHtmlComment, withMailResultComment } from "./mailCards.logic";

export interface MailCardOverlayActions {
  readonly flush: () => void;
  readonly dismissActive?: () => boolean;
}

interface MailCardsContextValue {
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly isTextCommentOpen: boolean;
  readonly isCardOpen: boolean;
  readonly openCard: (seq: number, cardId: string, focus?: CardFocusTarget) => void;
  readonly saveResultComment: (input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly row: string;
    readonly text: string;
  }) => void;
  readonly saveHtmlComment: (input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly part?: string | undefined;
    readonly quote?: string | undefined;
    readonly text: string;
  }) => void;
  readonly removeComments: (ids: ReadonlyArray<string>) => void;
}

interface OpenedCard {
  readonly mailId: MailId;
  readonly seq: number;
  readonly cardId: string;
  readonly mode: "modal" | "screen";
  readonly opening: number;
  readonly focus?: CardFocusTarget | undefined;
}

const MailCardsContext = createContext<MailCardsContextValue | null>(null);

export function useOptionalMailCards(): MailCardsContextValue | null {
  return use(MailCardsContext);
}

export function findMailCardForComment(
  messages: ReadonlyArray<MailMessageView>,
  { seq, on }: Pick<MailComment, "seq" | "on">,
): { readonly cardId: string; readonly focus?: CardFocusTarget | undefined } | null {
  if (on.what === "result") return { cardId: on.card, focus: { rowId: on.row } };
  if (on.what === "html") return { cardId: on.card };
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
  return { cardId, ...(pairIndex >= 0 ? { focus: { pairIndex } } : {}) };
}

export function useOpenMailComment(comment: MailComment) {
  const { open } = useMailPins();
  const cards = useOptionalMailCards();
  if (comment.on.what === "picture") {
    const file = comment.on.file;
    return () => open(comment.seq, file, comment.id);
  }
  if (cards === null) return null;
  const target = findMailCardForComment(cards.messages, comment);
  return target === null ? null : () => cards.openCard(comment.seq, target.cardId, target.focus);
}

export function useMailCards(): MailCardsContextValue {
  const value = use(MailCardsContext);
  if (value === null) throw new Error("useMailCards needs a MailCardsProvider around it.");
  return value;
}

export function MailCardsProvider({
  mail,
  mailRef,
  machine,
  messages,
  comments,
  canComment,
  onChange,
  children,
}: {
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly onChange: (update: (reply: MailReply) => MailReply) => boolean;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const textComments = useMailTextComments();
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

  const openCard = (seq: number, cardId: string, focus?: CardFocusTarget) => {
    const found = findCard(seq, cardId);
    if (found === null) return;
    const mode = mailCardOpens(found.card);
    if (mode === "workspace") {
      setOpened(null);
      void router.navigate({
        to: "/mailbox/$mailId/$seq/$cardId",
        params: { mailId: mail.id, seq: String(seq), cardId },
      });
      return;
    }
    setOpened((last) => ({
      mailId: mail.id,
      seq,
      cardId,
      mode,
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
    isTextCommentOpen: textComments.activeComposer !== null,
    isCardOpen: opened !== null,
    openCard,
    saveResultComment: (input) =>
      void onChange((reply) => withMailResultComment(messages, reply, input)),
    saveHtmlComment: (input) =>
      void onChange((reply) => withMailHtmlComment(messages, reply, input)),
    removeComments: (ids) => void onChange((reply) => withoutMailComments(messages, reply, ids)),
  };

  const active = opened?.mailId === mail.id ? findCard(opened.seq, opened.cardId) : null;

  return (
    <MailCardsContext value={value}>
      {children}
      {opened !== null && active !== null ? (
        <MailCardOverlay
          key={opened.opening}
          message={active.message}
          cardId={opened.cardId}
          card={active.card}
          mode={opened.mode}
          focus={opened.focus}
          onClose={() => setOpened(null)}
        />
      ) : null}
    </MailCardsContext>
  );
}
