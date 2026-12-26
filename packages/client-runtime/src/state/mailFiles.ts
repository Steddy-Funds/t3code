import {
  linkedMailCardIds,
  mailCardFiles,
  type MailCards,
  type MailFile,
  type OpenMailQuestion,
} from "@t3tools/contracts";
import {
  formatComposerContextHref,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";

type NamedFile = Pick<MailFile, "name" | "mimeType" | "mobile" | "page" | "group">;

const MAIL_FILE_LINK = "mail-file";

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

export function phoneVersions<File extends Pick<MailFile, "name" | "mimeType" | "mobile">>(
  files: ReadonlyArray<File>,
): ReadonlyMap<string, File> {
  const images = new Map(
    files.filter((file) => mailFileShows(file) === "image").map((file) => [file.name, file]),
  );
  const phoneOf = new Map<string, File>();
  const phones = new Set<string>();
  for (const { name, mobile } of images.values()) {
    const phone = mobile === undefined ? undefined : images.get(mobile);
    const isTaken = phones.has(name) || phoneOf.has(mobile ?? "") || phones.has(mobile ?? "");
    if (phone === undefined || phone.name === name || isTaken) continue;
    phoneOf.set(name, phone);
    phones.add(phone.name);
  }
  return phoneOf;
}

export interface MailFileGroup<File> {
  readonly title: string | null;
  readonly files: ReadonlyArray<{ readonly file: File; readonly place: number }>;
}

export function mailCardNamedFiles({
  body,
  cards,
  questions,
}: {
  readonly body: string;
  readonly cards?: MailCards | undefined;
  readonly questions?: ReadonlyArray<Pick<OpenMailQuestion, "card" | "icon">> | undefined;
}): ReadonlySet<string> {
  const linked = linkedMailCardIds(body);
  const onQuestion = new Set(
    (questions ?? []).flatMap(({ card }) => (card === undefined ? [] : [card])),
  );
  return new Set([
    ...Object.entries(cards ?? {}).flatMap(([id, card]) =>
      linked.has(id) || onQuestion.has(id) ? mailCardFiles(card) : [],
    ),
    ...(questions ?? []).flatMap(({ icon }) =>
      icon !== undefined && "picture" in icon ? [icon.picture] : [],
    ),
  ]);
}

export function mailFilesToShow<File extends NamedFile>(
  files: ReadonlyArray<File>,
  named: ReadonlySet<string>,
  inCards: ReadonlySet<string> = new Set(),
): {
  readonly pictures: ReadonlyArray<File>;
  readonly groups: ReadonlyArray<MailFileGroup<File>>;
  readonly downloads: ReadonlyArray<File>;
} {
  const phones = new Set([...phoneVersions(files).values()].map(({ name }) => name));
  const isNamed = ({ name }: File) => named.has(name);
  const isOnlyInCard = ({ name, group }: File) => group === undefined && inCards.has(name);
  const groups = new Map<string | null, Array<File>>();
  for (const file of files) {
    if (phones.has(file.name) || mailFileShows(file) === "download") continue;
    const title = file.group ?? null;
    const group = groups.get(title);
    if (group === undefined) groups.set(title, [file]);
    else group.push(file);
  }
  let place = 0;
  const inOrder = [...groups]
    .map(([title, inGroup]) => ({
      title,
      files: inGroup
        .map((file) => ({ file, place: ++place }))
        .filter(({ file }) => !isNamed(file) && !isOnlyInCard(file)),
    }))
    .filter((group) => group.files.length > 0);
  return {
    pictures: inOrder.flatMap((group) => group.files.map(({ file }) => file)),
    groups: inOrder,
    downloads: files.filter(
      (file) => mailFileShows(file) === "download" && !isNamed(file) && !inCards.has(file.name),
    ),
  };
}
