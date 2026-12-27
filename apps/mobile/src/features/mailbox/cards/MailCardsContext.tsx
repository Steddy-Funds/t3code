import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";
import type {
  MailCard,
  MailComment,
  MailDetail,
  MailId,
  MailMessageView,
} from "@t3tools/contracts";
import { createContext, use } from "react";

import type { CommentSaveOptions } from "../mailCommentEditor";
import type { MailRef } from "../mailDraft";
import { useMailPins } from "../MailPins";
import { hasMailHtmlCard, hasMailResultRow } from "./mailCardsLogic";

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

export const MailCardsContext = createContext<MailCardsContextValue | null>(null);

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
