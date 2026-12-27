import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { MailFileReference } from "./mailFile.ts";

const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(300));
const Markdown = Schema.NonEmptyString;

export const MailCardId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, {
    expected: "a card id of letters, digits, - and _",
  }),
);
export type MailCardId = typeof MailCardId.Type;

const underTheTitle = {
  note: Schema.optionalKey(Schema.String),
  badge: Schema.optionalKey(Title),
};

export const MailPreview = Schema.Union([
  Schema.Struct({
    ...underTheTitle,
    show: Schema.Literal("bullets"),
    bullets: Schema.NonEmptyArray(Markdown).check(Schema.isMaxLength(5)),
  }),
  Schema.Struct({
    ...underTheTitle,
    show: Schema.Literal("pictures"),
    pictures: Schema.NonEmptyArray(MailFileReference).check(Schema.isMaxLength(3)),
  }),
  Schema.Struct({ ...underTheTitle, show: Schema.Literal("drawing"), html: MailFileReference }),
]);
export type MailPreview = typeof MailPreview.Type;

export const MailResultRow = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Title,
  state: Schema.Literals(["passed", "failed", "warning", "info"]),
  group: Schema.optionalKey(Title),
  note: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Markdown),
});
export type MailResultRow = typeof MailResultRow.Type;

export const MailFull = Schema.Union([
  Schema.Struct({
    preset: Schema.Literal("gallery"),
    pictures: Schema.optionalKey(Schema.NonEmptyArray(MailFileReference)),
  }),
  Schema.Struct({ preset: Schema.Literal("document"), file: MailFileReference }),
  Schema.Struct({ preset: Schema.Literal("results"), rows: Schema.NonEmptyArray(MailResultRow) }),
  Schema.Struct({
    preset: Schema.Literal("before_after"),
    pairs: Schema.NonEmptyArray(
      Schema.Struct({
        title: Schema.optionalKey(Title),
        before: MailFileReference,
        after: MailFileReference,
      }),
    ),
  }),
  Schema.Struct({ preset: Schema.Literal("html"), file: MailFileReference }),
]);
export type MailFull = typeof MailFull.Type;

export const MailCard = Schema.Struct({
  title: Title,
  preview: MailPreview,
  full: MailFull,
  opens: Schema.optionalKey(Schema.Literals(["modal", "workspace", "screen"])),
});
export type MailCard = typeof MailCard.Type;

const OPENS = {
  gallery: "screen",
  document: "workspace",
  results: "modal",
  before_after: "modal",
  html: "modal",
} as const satisfies Record<MailFull["preset"], NonNullable<MailCard["opens"]>>;

/** @public */
export const mailCardOpens = (card: Pick<MailCard, "full" | "opens">) =>
  card.opens ?? OPENS[card.full.preset];

export const MailCards = Schema.Record(MailCardId, MailCard);
export type MailCards = typeof MailCards.Type;

export const mailCardOf = (cards: MailCards | undefined, id: string): MailCard | undefined =>
  cards !== undefined && Object.hasOwn(cards, id) ? cards[id] : undefined;

export const MailDocument = Schema.Struct({ title: Title, file: MailFileReference });
export type MailDocument = typeof MailDocument.Type;

const previewFiles = (preview: MailPreview): ReadonlyArray<string> => {
  switch (preview.show) {
    case "bullets":
      return [];
    case "pictures":
      return preview.pictures;
    case "drawing":
      return [preview.html];
  }
};

const fullFiles = (full: MailFull): ReadonlyArray<string> => {
  switch (full.preset) {
    case "gallery":
      return full.pictures ?? [];
    case "document":
    case "html":
      return [full.file];
    case "results":
      return [];
    case "before_after":
      return full.pairs.flatMap(({ before, after }) => [before, after]);
  }
};

export const mailCardFiles = ({
  preview,
  full,
}: Pick<MailCard, "preview" | "full">): ReadonlyArray<string> => [
  ...previewFiles(preview),
  ...fullFiles(full),
];

const CODE_OR_LINK =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)|\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+"[^"\n]*")?\s*\)/g;
const CARD_LINK = /^card:([A-Za-z0-9][A-Za-z0-9_-]{0,99})$/;

const isEscaped = (text: string, index: number): boolean => {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
};

const isCardLinkClose = (body: string, closeBracket: number): boolean => {
  if (isEscaped(body, closeBracket)) return false;
  let depth = 0;
  for (let i = closeBracket - 1; i >= 0; i -= 1) {
    const char = body[i];
    if (isEscaped(body, i)) continue;
    if (char === "]") depth += 1;
    else if (char === "[") {
      if (depth > 0) {
        depth -= 1;
        continue;
      }
      return i === 0 || body[i - 1] !== "!" || isEscaped(body, i - 1);
    }
  }
  return false;
};

/** @public */
export const linkedMailCardIds = (body: string): ReadonlySet<string> => {
  const ids = new Set<string>();
  for (const match of body.matchAll(CODE_OR_LINK)) {
    if (match[1] !== undefined) continue;
    const target = (match[2] ?? match[3] ?? "").trim();
    const card = CARD_LINK.exec(target);
    if (card?.[1] === undefined) continue;
    if (isCardLinkClose(body, match.index)) ids.add(card[1]);
  }
  return ids;
};
