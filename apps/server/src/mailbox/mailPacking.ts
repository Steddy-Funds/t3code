import {
  MAIL_DOCUMENT_MAX_BYTES,
  type MailDraft,
  type MailDraftFile,
  mailDraftFileName,
  type MailFile,
  MailFileName,
  type MailMessageId,
  type MailSaidDraft,
} from "@t3tools/contracts";
import { clampComposerPanelHeight } from "@t3tools/shared/composerPanel";
import { HTML_RENDER_MAX_TITLE_LENGTH } from "@t3tools/shared/htmlRender";
import * as Effect from "effect/Effect";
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

const packFile = Effect.fn("mailPacking.packFile")(function* (
  messageId: MailMessageId,
  file: MailDraftFile,
  name: MailFileName,
  options?: { readonly composerPanel?: boolean },
) {
  const files = yield* OutboxFiles.OutboxFiles;
  const group = file.group === undefined ? {} : { group: file.group };
  if ("html" in file) {
    const htmlRender = yield* HtmlRender.HtmlRender;
    const html = yield* htmlRender
      .prepare(file.html, false, options)
      .pipe(Effect.mapError(({ message }) => new MailDraftRefusedError({ problem: message })));
    const { sha256, bytes } = yield* files.write(messageId, html);
    const { title, height } = file;
    return { sha256, bytes, name, mimeType: "text/html", page: { title, height }, ...group };
  }
  const { sha256, bytes, header } = yield* files.copy(messageId, file.path).pipe(
    Effect.catchTags({
      OutboxFileUnreadable: ({ path, cause }) =>
        Effect.fail(new MailFileUnreadableError({ path, cause })),
    }),
  );
  return {
    sha256,
    bytes,
    name,
    mimeType: typeOf(header, name),
    ...(file.caption === undefined ? {} : { caption: file.caption }),
    ...(file.mobile === undefined ? {} : { mobile: file.mobile }),
    ...group,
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
  const names = namesOf(page ? [...drafted, page] : drafted);
  const files: Array<MailFile> = [];
  const paths = new Map<string, string>();
  for (const [index, file] of drafted.entries()) {
    const name = names[index];
    if (name === undefined) continue;
    files.push(yield* packFile(messageId, file, name));
    if ("path" in file) paths.set(name, file.path);
  }
  for (const document of said.documents ?? []) {
    const packed = files.find(({ name }) => name === document.file);
    if (packed !== undefined && packed.bytes > MAIL_DOCUMENT_MAX_BYTES) {
      return yield* new MailDraftRefusedError({
        problem: `The document "${document.title}" (${document.file}) is larger than 2 MB and can't open as a document.`,
      });
    }
  }
  if (page) {
    const file = names[drafted.length]!;
    files.push(yield* packFile(messageId, page, file, { composerPanel: true }));
    const { title, height } = page;
    return { said: { ...said, panel: { title, height, page: { file } } }, files, paths };
  }
  return { said: { ...said, ...(panel === null ? { panel } : {}) }, files, paths };
});
