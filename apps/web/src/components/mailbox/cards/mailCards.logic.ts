import {
  COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS,
  COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS,
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  type MailCard,
  type MailComment,
  type MailDetail,
  type MailFileView,
  type MailMessageView,
  type MailPreview,
  type MailReply,
  type MailResultRow,
} from "@t3tools/contracts";
import {
  type MailPicture,
  mailPictures,
  withoutMarkedCopies,
} from "@t3tools/client-runtime/mail-pins";
import { mailFileShows, phoneVersions } from "@t3tools/client-runtime/state/mailFiles";
import type { AgentMailMessage } from "@t3tools/client-runtime/state/mailReply";

const MAIL_CARD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const MAIL_CARD_HREF = /^card:([A-Za-z0-9][A-Za-z0-9_-]{0,99})$/;

export const RESULT_STATE_ORDER = ["failed", "warning", "passed", "info"] as const;
export type MailResultState = MailResultRow["state"];

export type ResultComment = MailComment & { readonly on: { readonly what: "result" } };
export type HtmlComment = MailComment & { readonly on: { readonly what: "html" } };

export const isMailCardHref = (href: string): boolean => /^card:/i.test(href);

export const parseMailCardHref = (href: string): string | null =>
  MAIL_CARD_HREF.exec(href)?.[1] ?? null;

export function decodeWorkspaceCardParams(
  seqParam: string,
  cardIdParam: string,
): { readonly seq: number; readonly cardId: string } | null {
  if (!POSITIVE_INT.test(seqParam) || !MAIL_CARD_ID.test(cardIdParam)) return null;
  const seq = Number(seqParam);
  return Number.isSafeInteger(seq) ? { seq, cardId: cardIdParam } : null;
}

export function mailCardPreviewBullets(
  mail: {
    readonly messages: ReadonlyArray<Pick<MailMessageView, "seq">>;
    readonly written?: MailDetail["written"] | undefined;
  },
  message: Pick<AgentMailMessage, "seq">,
  cardId: string,
  preview: Extract<MailPreview, { readonly show: "bullets" }>,
): ReadonlyArray<string> {
  const firstSeq = mail.messages[0]?.seq;
  const written =
    message.seq === firstSeq &&
    mail.written?.previews !== undefined &&
    Object.hasOwn(mail.written.previews, cardId)
      ? mail.written.previews[cardId]
      : undefined;
  return written !== undefined && written.length > 0 ? written : preview.bullets;
}

export function mailCardGalleryPictures(
  message: Pick<AgentMailMessage, "files">,
  pictures?: ReadonlyArray<string>,
): ReadonlyArray<MailPicture> {
  if (pictures === undefined) return mailPictures(message.files);
  const byName = new Map(message.files.map((file) => [file.name, file]));
  const phoneOf = phoneVersions(message.files);
  const included = new Set<string>();
  const result: Array<MailPicture> = [];
  for (const name of pictures) {
    if (included.has(name)) continue;
    const file = byName.get(name);
    if (file === undefined || mailFileShows(file) === "download") continue;
    const mobile = phoneOf.get(name);
    included.add(name);
    if (mobile !== undefined) included.add(mobile.name);
    result.push(mobile === undefined ? { file } : { file, mobile });
  }
  return result;
}

export interface MailResultCounts {
  readonly total: number;
  readonly byState: Readonly<Record<MailResultState, number>>;
  readonly states: ReadonlyArray<MailResultState>;
  readonly groups: ReadonlyArray<{ readonly name: string; readonly count: number }>;
}

export function mailCardResultCounts(rows: ReadonlyArray<MailResultRow>): MailResultCounts {
  const byState: Record<MailResultState, number> = {
    passed: 0,
    failed: 0,
    warning: 0,
    info: 0,
  };
  const groupCounts = new Map<string, number>();
  for (const row of rows) {
    byState[row.state] += 1;
    if (row.group !== undefined) {
      groupCounts.set(row.group, (groupCounts.get(row.group) ?? 0) + 1);
    }
  }
  return {
    total: rows.length,
    byState,
    states: RESULT_STATE_ORDER.filter((state) => byState[state] > 0),
    groups: [...groupCounts].map(([name, count]) => ({ name, count })),
  };
}

export function filterMailResultRows(
  rows: ReadonlyArray<MailResultRow>,
  state: "all" | MailResultState,
  group: string | null,
): ReadonlyArray<MailResultRow> {
  return rows.filter(
    (row) => (state === "all" || row.state === state) && (group === null || row.group === group),
  );
}

const isLikelyTextFile = (file: Pick<MailFileView, "name" | "mimeType">): boolean => {
  const mime = file.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") {
    return true;
  }
  return /\.(?:md|markdown|txt|json|yaml|yml|toml|csv|xml|ts|tsx|js|jsx|py|rs|go|sql|sh|css|html|diff|patch)$/i.test(
    file.name,
  );
};

export function mailCardBeforeAfterKind(
  message: Pick<AgentMailMessage, "files">,
  pair: { readonly before: string; readonly after: string },
): "pictures" | "text" | "download" {
  const before = message.files.find(({ name }) => name === pair.before);
  const after = message.files.find(({ name }) => name === pair.after);
  if (before === undefined || after === undefined) return "download";
  if (mailFileShows(before) === "image" && mailFileShows(after) === "image") return "pictures";
  if (
    mailFileShows(before) === "download" &&
    mailFileShows(after) === "download" &&
    isLikelyTextFile(before) &&
    isLikelyTextFile(after)
  ) {
    return "text";
  }
  return "download";
}

const sentCommentsOf = (messages: ReadonlyArray<MailMessageView>): ReadonlyArray<MailComment> =>
  messages.flatMap((said) => (said.by === "user" ? said.reply.comments : []));

const isResultComment = (comment: MailComment): comment is ResultComment =>
  comment.on.what === "result";

const isHtmlComment = (comment: MailComment): comment is HtmlComment => comment.on.what === "html";

export function mailResultCommentsOn(
  messages: ReadonlyArray<MailMessageView>,
  comments: ReadonlyArray<MailComment>,
  target: { readonly seq: number; readonly card: string; readonly row?: string },
): {
  readonly sent: ReadonlyArray<ResultComment>;
  readonly waiting: ReadonlyArray<ResultComment>;
} {
  const matches = (comment: MailComment): comment is ResultComment =>
    isResultComment(comment) &&
    comment.seq === target.seq &&
    comment.on.card === target.card &&
    (target.row === undefined || comment.on.row === target.row);
  return {
    sent: sentCommentsOf(messages).filter(matches),
    waiting: comments.filter(matches),
  };
}

export function mailHtmlCommentsOn(
  messages: ReadonlyArray<MailMessageView>,
  comments: ReadonlyArray<MailComment>,
  target: { readonly seq: number; readonly card: string },
): {
  readonly sent: ReadonlyArray<HtmlComment>;
  readonly waiting: ReadonlyArray<HtmlComment>;
} {
  const matches = (comment: MailComment): comment is HtmlComment =>
    isHtmlComment(comment) && comment.seq === target.seq && comment.on.card === target.card;
  return {
    sent: sentCommentsOf(messages).filter(matches),
    waiting: comments.filter(matches),
  };
}

export function withMailResultComment(
  messages: ReadonlyArray<MailMessageView>,
  reply: MailReply,
  input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly row: string;
    readonly text: string;
  },
): MailReply {
  const text = input.text.trim().slice(0, MAIL_COMMENT_MAX_CHARS);
  if (text === "" || sentCommentsOf(messages).some((comment) => comment.id === input.id)) {
    return reply;
  }
  const existing = reply.comments.some((comment) => comment.id === input.id);
  if (!existing && reply.comments.length >= MAIL_REPLY_MAX_COMMENTS) return reply;
  const nextComments = existing
    ? reply.comments.map((comment) => (comment.id === input.id ? { ...comment, text } : comment))
    : [
        ...reply.comments,
        {
          id: input.id,
          seq: input.seq,
          text,
          on: { what: "result" as const, card: input.card, row: input.row },
        },
      ];
  return withoutMarkedCopies(messages, { ...reply, comments: nextComments });
}

export function withMailHtmlComment(
  messages: ReadonlyArray<MailMessageView>,
  reply: MailReply,
  input: {
    readonly id: string;
    readonly seq: number;
    readonly card: string;
    readonly part?: string | undefined;
    readonly quote?: string | undefined;
    readonly text: string;
  },
): MailReply {
  const text = input.text.trim().slice(0, MAIL_COMMENT_MAX_CHARS);
  if (text === "" || sentCommentsOf(messages).some((comment) => comment.id === input.id)) {
    return reply;
  }
  const existing = reply.comments.some((comment) => comment.id === input.id);
  if (!existing && reply.comments.length >= MAIL_REPLY_MAX_COMMENTS) return reply;
  const part = input.part?.trim().slice(0, COMPOSER_CONTEXT_SHORT_STRING_MAX_CHARS) || undefined;
  const quote = input.quote?.trim().slice(0, COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS) || undefined;
  const nextComments = existing
    ? reply.comments.map((comment) => (comment.id === input.id ? { ...comment, text } : comment))
    : [
        ...reply.comments,
        {
          id: input.id,
          seq: input.seq,
          text,
          on: {
            what: "html" as const,
            card: input.card,
            ...(part === undefined ? {} : { part }),
            ...(quote === undefined ? {} : { quote }),
          },
        },
      ];
  return withoutMarkedCopies(messages, { ...reply, comments: nextComments });
}

export function mailCardWaitingCommentCount(
  comments: ReadonlyArray<MailComment>,
  seq: number,
  cardId: string,
  card: Pick<MailCard, "full">,
): number {
  const onSeq = comments.filter((comment) => comment.seq === seq);
  const { full } = card;
  switch (full.preset) {
    case "results":
      return onSeq.filter(({ on }) => on.what === "result" && on.card === cardId).length;
    case "html":
      return onSeq.filter(({ on }) => on.what === "html" && on.card === cardId).length;
    case "document": {
      const file = full.file;
      return onSeq.filter(({ on }) => on.what === "text" && on.file === file).length;
    }
    case "gallery": {
      const files = full.pictures === undefined ? null : new Set(full.pictures);
      return onSeq.filter(
        ({ on }) => on.what === "picture" && (files === null || files.has(on.file)),
      ).length;
    }
    case "before_after": {
      const files = new Set(full.pairs.flatMap(({ before, after }) => [before, after]));
      return onSeq.filter(
        ({ on }) =>
          (on.what === "picture" && files.has(on.file)) ||
          (on.what === "text" && on.file !== null && files.has(on.file)),
      ).length;
    }
  }
}
