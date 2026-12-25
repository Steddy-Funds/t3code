import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { MailFileName } from "./mailFile.ts";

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
    pictures: Schema.NonEmptyArray(MailFileName).check(Schema.isMaxLength(3)),
  }),
  Schema.Struct({ ...underTheTitle, show: Schema.Literal("drawing"), html: MailFileName }),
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
    pictures: Schema.optionalKey(Schema.NonEmptyArray(MailFileName)),
  }),
  Schema.Struct({ preset: Schema.Literal("document"), file: MailFileName }),
  Schema.Struct({ preset: Schema.Literal("results"), rows: Schema.NonEmptyArray(MailResultRow) }),
  Schema.Struct({
    preset: Schema.Literal("before_after"),
    pairs: Schema.NonEmptyArray(
      Schema.Struct({
        title: Schema.optionalKey(Title),
        before: MailFileName,
        after: MailFileName,
      }),
    ),
  }),
  Schema.Struct({ preset: Schema.Literal("html"), file: MailFileName }),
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

export const MailDocument = Schema.Struct({ title: Title, file: MailFileName });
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
