import {
  type MailCards,
  MAIL_DOCUMENT_MAX_BYTES,
  type MailDraft,
  type MailDraftFile,
  mailDraftFileName,
  type MailFile,
  type MailFileHash,
  MailFileName,
  type MailMessageId,
  type MailQuestion,
  type MailSaidDraft,
} from "@t3tools/contracts";
import { clampComposerPanelHeight } from "@t3tools/shared/composerPanel";
import { HTML_RENDER_MAX_TITLE_LENGTH } from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import { fileHeaderMimeType } from "../workspace/fileHeaderMimeType.ts";
import * as OutboxFiles from "./OutboxFiles.ts";

export class MailDraftRefusedError extends Schema.TaggedError<MailDraftRefusedError>()(
  "MailDraftRefusedError",
  { problem: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return this.problem;
  }
}

export class MailFileUnreadableError extends Schema.TaggedError<MailFileUnreadableError>()(
  "MailFileUnreadableError",
  { path: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message() {
    return `The file ${this.path} couldn't be read, so the mail wasn't sent.`;
  }
}

const NAME_MAX_CHARS = 255;
const HTML_CARD_MAX_BYTES = 25 * 1024 * 1024;
const INLINE_IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);
const BINARY_CONTENT_MIME = new Set([
  "application/pdf",
  "application/zip",
  "application/vnd.sqlite3",
]);
const READABLE_TEXT_MIME = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-yaml",
  "application/toml",
]);
const READABLE_TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".xml",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rs",
  ".go",
  ".sql",
  ".sh",
  ".css",
  ".html",
  ".diff",
  ".patch",
  ".log",
  ".ini",
  ".conf",
]);

const splitName = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.length - dot <= 20 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
};

const acceptable = (name: string) => {
  const plain = [...name]
    .map((char) => (char < " " || char === "\u007f" || char === "/" || char === "\\" ? "_" : char))
    .join("")
    .trim();
  const [stem = "", extension = ""] = splitName(plain === "." || plain === ".." ? "" : plain);
  return `${stem.slice(0, NAME_MAX_CHARS - extension.length) || "file"}${extension}`;
};

const namesOf = (files: ReadonlyArray<MailDraftFile>): ReadonlyArray<MailFileName> => {
  const taken = new Set(files.map(mailDraftFileName));
  return files.map((file) => {
    const given = mailDraftFileName(file);
    const wanted = acceptable(given ?? "page.html");
    if (given === wanted) return MailFileName.make(wanted);
    const [stem = "", extension = ""] = splitName(wanted);
    let name = wanted;
    for (let count = 2; taken.has(name); count++) {
      const ending = `-${count}${extension}`;
      name = `${stem.slice(0, NAME_MAX_CHARS - ending.length)}${ending}`;
    }
    taken.add(name);
    return MailFileName.make(name);
  });
};

const typeOf = (header: Uint8Array, name: string) => {
  const byContent = fileHeaderMimeType(header);
  if (byContent?.startsWith("image/")) return byContent;
  return Option.getOrElse(Mime.getType(name), () => byContent ?? "application/octet-stream");
};

const hasBinaryHeader = (header: Uint8Array): boolean => {
  const byContent = fileHeaderMimeType(header);
  if (
    byContent !== undefined &&
    (byContent.startsWith("image/") || BINARY_CONTENT_MIME.has(byContent))
  ) {
    return true;
  }
  return header.includes(0);
};

const isInlineImage = (file: Pick<MailFile, "mimeType">): boolean =>
  INLINE_IMAGE_MIME.has(file.mimeType);

const isGalleryMedia = (file: Pick<MailFile, "mimeType">): boolean =>
  isInlineImage(file) || file.mimeType.startsWith("video/");

const isHtmlFile = (file: Pick<MailFile, "mimeType">, header: Uint8Array | null): boolean =>
  file.mimeType === "text/html" && (header === null || !hasBinaryHeader(header));

const isReadableTextFile = (
  file: Pick<MailFile, "name" | "mimeType">,
  header: Uint8Array | null,
): boolean => {
  if (header !== null && hasBinaryHeader(header)) return false;
  if (
    file.mimeType.startsWith("image/") ||
    file.mimeType.startsWith("video/") ||
    file.mimeType.startsWith("audio/") ||
    BINARY_CONTENT_MIME.has(file.mimeType)
  ) {
    return false;
  }
  if (file.mimeType.startsWith("text/") || READABLE_TEXT_MIME.has(file.mimeType)) return true;
  const [, extension = ""] = splitName(file.name.toLowerCase());
  return READABLE_TEXT_EXTENSIONS.has(extension);
};

const cardHtmlFileNames = (cards: MailCards | undefined): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const card of Object.values(cards ?? {})) {
    if (card.preview.show === "drawing") names.add(card.preview.html);
    if (card.full.preset === "html") names.add(card.full.file);
  }
  return names;
};

interface PackedEntry {
  readonly file: MailFile;
  readonly header: Uint8Array | null;
  readonly superseded?: MailFileHash;
}

const cardTypesProblem = (
  packed: ReadonlyArray<PackedEntry>,
  cards: MailCards | undefined,
  questions: ReadonlyArray<MailQuestion> | undefined,
): string | null => {
  const byName = new Map(packed.map((entry) => [entry.file.name, entry]));
  for (const [id, { preview, full }] of Object.entries(cards ?? {})) {
    if (preview.show === "pictures") {
      for (const name of preview.pictures) {
        const entry = byName.get(name);
        if (entry === undefined || !isInlineImage(entry.file)) {
          return `The card "${id}" preview names "${name}", which isn't a picture (PNG, JPEG, GIF, WebP, or AVIF).`;
        }
      }
    } else if (preview.show === "drawing") {
      const entry = byName.get(preview.html);
      if (entry === undefined || !isHtmlFile(entry.file, entry.header)) {
        return `The card "${id}" preview names "${preview.html}", which isn't an HTML file.`;
      }
    }

    switch (full.preset) {
      case "gallery": {
        if (full.pictures !== undefined) {
          for (const name of full.pictures) {
            const entry = byName.get(name);
            if (entry === undefined || !isGalleryMedia(entry.file)) {
              return `The card "${id}" gallery names "${name}", which isn't a picture or video.`;
            }
          }
        } else if (!packed.some(({ file }) => isGalleryMedia(file))) {
          return `The card "${id}" is a gallery, but this message has no pictures or videos.`;
        }
        break;
      }
      case "html": {
        const entry = byName.get(full.file);
        if (entry === undefined || !isHtmlFile(entry.file, entry.header)) {
          return `The card "${id}" names "${full.file}", which isn't an HTML file.`;
        }
        break;
      }
      case "document": {
        const entry = byName.get(full.file);
        if (entry === undefined || !isReadableTextFile(entry.file, entry.header)) {
          return `The card "${id}" names "${full.file}", which isn't a readable text file.`;
        }
        break;
      }
      case "before_after": {
        for (const { before, after } of full.pairs) {
          const left = byName.get(before);
          const right = byName.get(after);
          const bothPictures =
            left !== undefined &&
            right !== undefined &&
            isInlineImage(left.file) &&
            isInlineImage(right.file);
          const bothText =
            left !== undefined &&
            right !== undefined &&
            isReadableTextFile(left.file, left.header) &&
            isReadableTextFile(right.file, right.header);
          if (!bothPictures && !bothText) {
            return `The card "${id}" compares "${before}" and "${after}", which must both be pictures or both be readable text files.`;
          }
        }
        break;
      }
      case "results":
        break;
    }
  }
  for (const question of questions ?? []) {
    if (question.icon !== undefined && "picture" in question.icon) {
      const entry = byName.get(question.icon.picture);
      if (entry === undefined || !isInlineImage(entry.file)) {
        return `The question "${question.id}" icon names "${question.icon.picture}", which isn't a picture (PNG, JPEG, GIF, WebP, or AVIF).`;
      }
    }
  }
  return null;
};

const packFile = Effect.fn("mailPacking.packFile")(function* (
  messageId: MailMessageId,
  file: MailDraftFile,
  name: MailFileName,
  options?: { readonly composerPanel?: boolean; readonly prepareCardHtml?: boolean },
) {
  const files = yield* OutboxFiles.OutboxFiles;
  const group = file.group === undefined ? {} : { group: file.group };
  if ("html" in file) {
    const htmlRender = yield* HtmlRender.HtmlRender;
    const html = yield* htmlRender
      .prepare(file.html, false, options?.composerPanel ? { composerPanel: true } : undefined)
      .pipe(Effect.mapError(({ message }) => new MailDraftRefusedError({ problem: message })));
    const { sha256, bytes } = yield* files.write(messageId, html);
    const { title, height } = file;
    return {
      file: { sha256, bytes, name, mimeType: "text/html", page: { title, height }, ...group },
      header: null,
    };
  }
  const { sha256, bytes, header } = yield* files.copy(messageId, file.path).pipe(
    Effect.catchTags({
      OutboxFileUnreadable: ({ path, cause }) =>
        Effect.fail(new MailFileUnreadableError({ path, cause })),
    }),
  );
  const mimeType = typeOf(header, name);
  const extra = {
    ...(file.caption === undefined ? {} : { caption: file.caption }),
    ...(file.mobile === undefined ? {} : { mobile: file.mobile }),
    ...group,
  };
  if (options?.prepareCardHtml && isHtmlFile({ mimeType }, header)) {
    if (bytes > HTML_CARD_MAX_BYTES) {
      return yield* new MailDraftRefusedError({
        problem: `The file "${name}" is larger than 25 MiB, the most for an HTML card.`,
      });
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const htmlRender = yield* HtmlRender.HtmlRender;
    const rawHtml = yield* fileSystem
      .readFileString(files.pathOf(messageId, sha256))
      .pipe(Effect.mapError((cause) => new MailFileUnreadableError({ path: file.path, cause })));
    const prepared = yield* htmlRender
      .prepare(rawHtml, false)
      .pipe(Effect.mapError(({ message }) => new MailDraftRefusedError({ problem: message })));
    const written = yield* files.write(messageId, prepared);
    return {
      file: { sha256: written.sha256, bytes: written.bytes, name, mimeType: "text/html", ...extra },
      header: null,
      ...(written.sha256 === sha256 ? {} : { superseded: sha256 }),
    };
  }
  return {
    file: { sha256, bytes, name, mimeType, ...extra },
    header,
  };
});

export const packDraft = Effect.fn("mailPacking.packDraft")(function* <
  Draft extends MailDraft | MailSaidDraft,
>(messageId: MailMessageId, draft: Draft) {
  const { files: drafted = [], panel, ...said } = draft;
  const page = panel && {
    title: panel.title.trim().slice(0, HTML_RENDER_MAX_TITLE_LENGTH),
    height: clampComposerPanelHeight(panel.height),
    html:
      "html" in panel
        ? panel.html
        : yield* HtmlRender.readAuthorizedPage(panel.path).pipe(
            Effect.mapError(
              (cause) =>
                new MailDraftRefusedError({
                  cause,
                  problem: `The panel needs a readable HTML document of at most ${HtmlRender.MAX_PAGE_BYTES / 1024 / 1024} MiB starting with <!doctype html> or <html>.`,
                }),
            ),
          ),
  };
  const cardHtml = cardHtmlFileNames(draft.cards);
  const names = namesOf(page ? [...drafted, page] : drafted);
  const packed: Array<PackedEntry> = [];
  const paths = new Map<string, string>();
  for (const [index, file] of drafted.entries()) {
    const name = names[index];
    if (name === undefined) continue;
    packed.push(yield* packFile(messageId, file, name, { prepareCardHtml: cardHtml.has(name) }));
    if ("path" in file) paths.set(name, file.path);
  }
  const problem = cardTypesProblem(packed, draft.cards, draft.questions);
  if (problem !== null) {
    return yield* new MailDraftRefusedError({ problem });
  }
  const files = packed.map((entry) => entry.file);
  for (const document of said.documents ?? []) {
    const packedFile = files.find(({ name }) => name === document.file);
    if (packedFile !== undefined && packedFile.bytes > MAIL_DOCUMENT_MAX_BYTES) {
      return yield* new MailDraftRefusedError({
        problem: `The document "${document.title}" (${document.file}) is larger than 2 MB and can't open as a document.`,
      });
    }
  }
  const packedPanel = page
    ? {
        file: names[drafted.length]!,
        entry: yield* packFile(messageId, page, names[drafted.length]!, { composerPanel: true }),
      }
    : null;
  if (packedPanel) files.push(packedPanel.entry.file);
  const keptHashes = new Set(files.map((file) => file.sha256));
  const superseded = packed.flatMap((entry) =>
    entry.superseded !== undefined && !keptHashes.has(entry.superseded) ? [entry.superseded] : [],
  );
  if (superseded.length > 0) {
    const outboxFiles = yield* OutboxFiles.OutboxFiles;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(
      superseded,
      (sha256) =>
        fileSystem
          .remove(outboxFiles.pathOf(messageId, sha256), { force: true })
          .pipe(Effect.ignore),
      { discard: true },
    );
  }
  if (page && packedPanel) {
    const { title, height } = page;
    return {
      said: { ...said, panel: { title, height, page: { file: packedPanel.file } } },
      files,
      paths,
    };
  }
  return { said: { ...said, ...(panel === null ? { panel } : {}) }, files, paths };
});
