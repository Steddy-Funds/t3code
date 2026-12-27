import * as Schema from "effect/Schema";

import { MailFileHash, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const FILE_NAME = { expected: "a file name without a folder" };

const isNameOfAFile = (value: string) =>
  value !== "" &&
  value !== "." &&
  value !== ".." &&
  ![...value].some((char) => char === "/" || char === "\\" || char < " " || char === "\u007f");

const lastPartOf = (path: string) => path.split(/[\\/]/).at(-1) ?? "";

const isFileName = Schema.makeFilter(isNameOfAFile, FILE_NAME);

const isNameRatherThanPath = Schema.makeFilter((value: string) => {
  if (isNameOfAFile(value)) return true;
  const name = lastPartOf(value);
  return (
    isNameOfAFile(name) &&
    `${JSON.stringify(value)} is a path. Put the path of every file into \`files\`, such as ${JSON.stringify({ path: value })}, and only its name here: ${JSON.stringify(name)}.`
  );
}, FILE_NAME);

export const MailFileName = TrimmedNonEmptyString.check(Schema.isMaxLength(255), isFileName);
export type MailFileName = typeof MailFileName.Type;

export const MailFileReference = TrimmedNonEmptyString.check(
  isNameRatherThanPath,
  Schema.isMaxLength(255),
).pipe(Schema.annotateEncoded({ description: "Its `name` in `files`, not its path." }));

export const MAIL_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;
export const isMarkdownDocumentName = (name: string): boolean => /\.(?:md|markdown)$/i.test(name);

const MailFileCaption = Schema.String.check(Schema.isMaxLength(2_000));
const MailFileHeading = TrimmedNonEmptyString.check(Schema.isMaxLength(300));

const shownAs = { group: Schema.optionalKey(MailFileHeading) };

export const MailDraftFile = Schema.Union([
  Schema.Struct({
    path: TrimmedNonEmptyString,
    name: Schema.optionalKey(MailFileName),
    caption: Schema.optionalKey(MailFileCaption),
    mobile: Schema.optionalKey(MailFileReference),
    ...shownAs,
  }),
  Schema.Struct({
    html: Schema.NonEmptyString,
    name: Schema.optionalKey(MailFileName),
    title: MailFileHeading,
    height: PositiveInt,
    ...shownAs,
  }),
]);
export type MailDraftFile = typeof MailDraftFile.Type;

export const mailDraftFileName = (file: MailDraftFile): string | undefined =>
  file.name ?? ("path" in file ? lastPartOf(file.path) : undefined);

export const MailFile = Schema.Struct({
  sha256: MailFileHash,
  name: MailFileName,
  mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  bytes: NonNegativeInt,
  caption: Schema.optionalKey(MailFileCaption),
  page: Schema.optionalKey(Schema.Struct({ title: MailFileHeading, height: PositiveInt })),
  mobile: Schema.optionalKey(MailFileReference),
  ...shownAs,
});
export type MailFile = typeof MailFile.Type;
