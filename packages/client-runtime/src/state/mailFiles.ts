import type { MailFile } from "@t3tools/contracts";
import {
  formatComposerContextHref,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

type NamedFile = Pick<MailFile, "name" | "mimeType" | "mobile" | "page" | "group">;

export const MAIL_FILE_LINK = "mail-file";

const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

export function mailFileShows({
  mimeType,
}: Pick<MailFile, "mimeType">): "image" | "video" | "download" {
  if (INLINE_IMAGES.has(mimeType)) return "image";
  return mimeType.startsWith("video/") ? "video" : "download";
}

const CODE_OR_LINK =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]+`)|\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))((?:\s+"[^"\n]*")?\s*)\)/g;

function writtenName(target: string): string {
  const name = target.replace(/^\.\//, "");
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

export function linkMailFiles(
  body: string,
  files: ReadonlyArray<Pick<MailFile, "name">>,
): { readonly text: string; readonly named: ReadonlySet<string> } {
  const named = new Set<string>();
  const text = body.replace(
    CODE_OR_LINK,
    (whole, code: string | undefined, bracketed?: string, bare?: string, title = "") => {
      if (code !== undefined) return whole;
      const name = writtenName(bracketed ?? bare ?? "");
      const index = files.findIndex((file) => file.name === name);
      if (index === -1) return whole;
      named.add(name);
      const href = formatComposerContextHref(MAIL_FILE_LINK, toComposerContextId(`${index}`));
      return `](${href}${title})`;
    },
  );
  return { text, named };
}

export const linkedMailFile = <File>(
  files: ReadonlyArray<File>,
  { kind, contextId }: { readonly kind: string; readonly contextId: string },
): File | undefined => (kind === MAIL_FILE_LINK ? files[Number(contextId)] : undefined);

export interface MailFileGroup<File> {
  readonly title: string | null;
  readonly files: ReadonlyArray<{ readonly file: File; readonly place: number }>;
}

export function mailFilesToShow<File extends NamedFile>(
  files: ReadonlyArray<File>,
  named: ReadonlySet<string>,
): {
  readonly pictures: ReadonlyArray<File>;
  readonly groups: ReadonlyArray<MailFileGroup<File>>;
  readonly downloads: ReadonlyArray<File>;
} {
  const phoneVersions = new Set(
    files.flatMap(({ mobile }) => (mobile === undefined ? [] : [mobile])),
  );
  const shown = files.filter(({ name }) => !phoneVersions.has(name) && !named.has(name));
  const pictures = shown.filter((file) => mailFileShows(file) !== "download");
  const groups = new Map<string | null, Array<{ file: File; place: number }>>();
  for (const file of pictures) {
    const title = file.group ?? null;
    groups.set(title, [...(groups.get(title) ?? []), { file, place: 0 }]);
  }
  let place = 0;
  const inOrder = [...groups].map(([title, entries]) => ({
    title,
    files: entries.map(({ file }) => ({ file, place: ++place })),
  }));
  return {
    pictures: inOrder.flatMap((group) => group.files.map(({ file }) => file)),
    groups: inOrder,
    downloads: shown.filter((file) => mailFileShows(file) === "download"),
  };
}
