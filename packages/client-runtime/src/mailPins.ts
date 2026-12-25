import {
  MAIL_COMMENT_MAX_CHARS,
  MAIL_REPLY_MAX_COMMENTS,
  mailCardOf,
  type MailComment,
  type MailFile,
  type MailFileView,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";
import { truncate } from "@t3tools/shared/String";

const SHOWN_AS_TITLE_CHARS = 48;

const SHOWN_PICTURE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

type MailMessages = ReadonlyArray<MailMessageView>;

export interface MailPicture<File extends MailFile = MailFileView> {
  readonly file: File;
  readonly mobile?: File;
}

export interface MailPicturePlace {
  readonly seq: number;
  readonly file: string;
}

export interface MailPin {
  readonly id: string;
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly pin: number;
}

export interface CommentedMailPicture extends MailPicturePlace {
  readonly source: MailFileView;
  readonly pins: ReadonlyArray<MailPin>;
}

type PictureComment = MailComment & { readonly on: { readonly what: "picture" } };

const isPictureComment = (comment: MailComment): comment is PictureComment =>
  comment.on.what === "picture";

const isOn =
  ({ seq, file }: MailPicturePlace) =>
  (comment: MailComment): comment is PictureComment =>
    isPictureComment(comment) && comment.seq === seq && comment.on.file === file;

const pinOf = ({ id, text, on: { x, y, pin } }: PictureComment): MailPin => ({
  id,
  text,
  x,
  y,
  pin,
});

const sentPinsOn = (messages: MailMessages, place: MailPicturePlace): ReadonlyArray<MailPin> =>
  messages.flatMap((said) =>
    said.by === "user" ? said.reply.comments.filter(isOn(place)).map(pinOf) : [],
  );

const highestPin = (pins: ReadonlyArray<MailPin>) => Math.max(0, ...pins.map(({ pin }) => pin));

export function mailPictures<File extends MailFile>(
  files: ReadonlyArray<File>,
): ReadonlyArray<MailPicture<File>> {
  const pictures = new Map(
    files
      .filter(({ mimeType }) => SHOWN_PICTURE_TYPES.has(mimeType))
      .map((file) => [file.name, file]),
  );
  const mobileOf = new Map<string, File>();
  const shownBeside = new Set<string>();
  for (const { name, mobile: mobileName } of pictures.values()) {
    const mobile = mobileName === undefined ? undefined : pictures.get(mobileName);
    if (
      mobile === undefined ||
      mobile.name === name ||
      shownBeside.has(name) ||
      shownBeside.has(mobile.name) ||
      mobileOf.has(mobile.name)
    ) {
      continue;
    }
    mobileOf.set(name, mobile);
    shownBeside.add(mobile.name);
  }
  return [...pictures.values()]
    .filter(({ name }) => !shownBeside.has(name))
    .map((file) => {
      const mobile = mobileOf.get(file.name);
      return mobile === undefined ? { file } : { file, mobile };
    });
}

export const mailPicturesOf = (messages: MailMessages, seq: number): ReadonlyArray<MailPicture> =>
  messages.flatMap((said) =>
    said.by === "agent" && said.seq === seq ? mailPictures(said.files) : [],
  );

const onOneLine = (text: string) =>
  truncate(text.replace(/\s+/g, " ").trim(), SHOWN_AS_TITLE_CHARS);

export const mailPictureTitle = ({ file }: MailPicture<MailFile>): string =>
  onOneLine(file.caption ?? "") || file.name;

export type MailCommentPlace =
  | {
      readonly on: "picture";
      readonly position: number;
      readonly title: string;
      readonly side: "only" | "desktop" | "mobile";
    }
  | { readonly on: "words"; readonly title: string };

export function mailCommentPlace(
  messages: MailMessages,
  { seq, on }: MailComment,
): MailCommentPlace {
  const said = messages.filter(({ by }) => by === "agent").find((each) => each.seq === seq);
  const cards = said?.by === "agent" ? said.cards : undefined;
  const words = (...titles: ReadonlyArray<string | undefined>): MailCommentPlace => ({
    on: "words",
    title: onOneLine(titles.find((title) => title?.trim()) ?? ""),
  });
  switch (on.what) {
    case "picture": {
      const pictures = mailPicturesOf(messages, seq);
      const index = pictures.findIndex(
        ({ file, mobile }) => file.name === on.file || mobile?.name === on.file,
      );
      const picture = pictures[index];
      if (picture === undefined) return words(on.file);
      return {
        on: "picture",
        position: index + 1,
        title: mailPictureTitle(picture),
        side:
          picture.mobile === undefined
            ? "only"
            : picture.mobile.name === on.file
              ? "mobile"
              : "desktop",
      };
    }
    case "text":
      return words(on.quote, on.heading);
    case "result": {
      const card = mailCardOf(cards, on.card);
      const row =
        card?.full.preset === "results"
          ? card.full.rows.find(({ id }) => id === on.row)
          : undefined;
      return words(row?.title, card?.title);
    }
    case "html":
      return words(on.part, mailCardOf(cards, on.card)?.title);
    case "question":
      return words(
        messages
          .flatMap((each) => (each.by === "agent" ? (each.questions ?? []) : []))
          .find(({ id }) => id === on.question)?.question,
      );
  }
}

export function numberMailPins(
  messages: MailMessages,
  comments: ReadonlyArray<MailComment>,
): ReadonlyArray<MailComment> {
  const latest = new Map<string, number>();
  return comments.map((comment) => {
    if (!isPictureComment(comment)) return comment;
    const place = { seq: comment.seq, file: comment.on.file };
    const key = JSON.stringify([place.seq, place.file]);
    const pin = (latest.get(key) ?? highestPin(sentPinsOn(messages, place))) + 1;
    latest.set(key, pin);
    return comment.on.pin === pin ? comment : { ...comment, on: { ...comment.on, pin } };
  });
}

export function mailPinsOn(
  messages: MailMessages,
  comments: ReadonlyArray<MailComment>,
  place: MailPicturePlace,
): { readonly sent: ReadonlyArray<MailPin>; readonly waiting: ReadonlyArray<MailPin> } {
  return {
    sent: sentPinsOn(messages, place),
    waiting: numberMailPins(messages, comments.filter(isOn(place)))
      .filter(isPictureComment)
      .map(pinOf),
  };
}

const markedCopyNames = (comments: ReadonlyArray<MailComment>): ReadonlySet<string> =>
  new Set(
    comments.flatMap(({ on }) =>
      on.what === "picture" && on.marked !== undefined ? [on.marked] : [],
    ),
  );

export function filesWithoutMarkedCopies({
  comments,
  files,
}: Pick<MailReply, "comments" | "files">): ReadonlyArray<MailFile> {
  const marked = markedCopyNames(comments);
  return files.filter(({ name }) => !marked.has(name));
}

const withoutMark = (comment: MailComment): MailComment => {
  if (!isPictureComment(comment) || comment.on.marked === undefined) return comment;
  const { marked: _marked, ...on } = comment.on;
  return { ...comment, on };
};

const withComments = (
  messages: MailMessages,
  reply: MailReply,
  comments: ReadonlyArray<MailComment>,
): MailReply => ({
  ...reply,
  files: filesWithoutMarkedCopies(reply),
  comments: numberMailPins(messages, comments.map(withoutMark)),
});

export const withoutMarkedCopies = (messages: MailMessages, reply: MailReply): MailReply =>
  withComments(messages, reply, reply.comments);

export function withMailPin(
  messages: MailMessages,
  reply: MailReply,
  pin: MailPicturePlace & Omit<MailPin, "pin">,
): MailReply {
  const { id, seq, file, x, y } = pin;
  const text = pin.text.trim().slice(0, MAIL_COMMENT_MAX_CHARS);
  if (text === "") return reply;
  if (reply.comments.some((comment) => comment.id === id)) {
    return withComments(
      messages,
      reply,
      reply.comments.map((comment) => (comment.id === id ? { ...comment, text } : comment)),
    );
  }
  if (reply.comments.length >= MAIL_REPLY_MAX_COMMENTS) return reply;
  return withComments(messages, reply, [
    ...reply.comments,
    { id, seq, text, on: { what: "picture", file, x, y, pin: 1 } },
  ]);
}

export const withoutMailComments = (
  messages: MailMessages,
  reply: MailReply,
  ids: ReadonlyArray<string>,
): MailReply =>
  withComments(
    messages,
    reply,
    reply.comments.filter(({ id }) => !ids.includes(id)),
  );

export function withMailCommentsBack(
  messages: MailMessages,
  reply: MailReply,
  removed: ReadonlyArray<MailComment>,
): MailReply {
  const present = new Set(reply.comments.map(({ id }) => id));
  return withComments(
    messages,
    reply,
    [...removed.filter(({ id }) => !present.has(id)), ...reply.comments].slice(
      0,
      MAIL_REPLY_MAX_COMMENTS,
    ),
  );
}

export function commentedMailPictures(
  messages: MailMessages,
  comments: ReadonlyArray<MailComment>,
): ReadonlyArray<CommentedMailPicture> {
  const pictures = new Map<string, CommentedMailPicture>();
  for (const comment of comments.filter(isPictureComment)) {
    const place = { seq: comment.seq, file: comment.on.file };
    const key = JSON.stringify([place.seq, place.file]);
    if (pictures.has(key)) continue;
    const source = messages
      .flatMap((said) => (said.by === "agent" && said.seq === place.seq ? said.files : []))
      .find(({ name }) => name === place.file);
    if (source === undefined) continue;
    const { sent, waiting } = mailPinsOn(messages, comments, place);
    pictures.set(key, { ...place, source, pins: [...sent, ...waiting] });
  }
  return [...pictures.values()];
}
