import { withMailCommentsBack, withoutMailComments } from "@t3tools/client-runtime/mail-pins";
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
import { type CardFocusTarget, MailCardOverlay } from "./MailCardFullView";
import { withMailHtmlComment, withMailResultComment } from "./mailCards.logic";

export interface MailCardsContextValue {
  readonly mail: MailDetail;
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly openCard: (seq: number, cardId: string, focus?: CardFocusTarget) => void;
  readonly openCardForFile: (seq: number, file: string) => boolean;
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
  readonly putBackComments: (removed: ReadonlyArray<MailComment>) => boolean;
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

  const openCardForFile = (seq: number, file: string): boolean => {
    const message = messages.find(
      (each): each is AgentMailMessage => each.by === "agent" && each.seq === seq,
    );
    if (message?.cards === undefined) return false;
    const match = Object.entries(message.cards).find(([, card]) => {
      if (card.full.preset === "document") return card.full.file === file;
      if (card.full.preset === "before_after") {
        return card.full.pairs.some(({ before, after }) => before === file || after === file);
      }
      return false;
    });
    if (match === undefined) return false;
    openCard(seq, match[0]);
    return true;
  };

  const value: MailCardsContextValue = {
    mail,
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    openCard,
    openCardForFile,
    saveResultComment: (input) =>
      void onChange((reply) => withMailResultComment(messages, reply, input)),
    saveHtmlComment: (input) =>
      void onChange((reply) => withMailHtmlComment(messages, reply, input)),
    removeComments: (ids) => void onChange((reply) => withoutMailComments(messages, reply, ids)),
    putBackComments: (removed) =>
      onChange((reply) => withMailCommentsBack(messages, reply, removed)),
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
