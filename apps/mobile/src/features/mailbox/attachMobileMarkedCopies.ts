import { type Marked, translatableError } from "@t3tools/client-runtime/errors";
import {
  type CommentedMailPicture,
  commentedMailPictures,
  withoutMarkedCopies,
} from "@t3tools/client-runtime/mail-pins";
import { freeFileName, mailFileNamesInUse } from "@t3tools/client-runtime/state/mailReply";
import {
  getProviderAttachmentLimitError,
  type MailFile,
  type MailMessageView,
  type MailReply,
} from "@t3tools/contracts";

export const mailFileIntegrityError = (text: Marked) =>
  Object.assign(translatableError(text), { _tag: "MailFileIntegrityError" as const });

export const isMailFileIntegrityError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  error._tag === "MailFileIntegrityError";

const COPIES_AT_ONCE = 3;
const IMAGE_NAME_MAX_CHARS = 255;

export interface LocalMailUploadFile {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface DrawnMarkedCopy extends LocalMailUploadFile {
  readonly cleanup?: () => void;
}

export interface MobileMarkedCopyTools {
  readonly draw: (picture: CommentedMailPicture) => Promise<DrawnMarkedCopy | null>;
  readonly upload: (file: LocalMailUploadFile) => Promise<MailFile>;
}

const asAttachment = ({ mimeType, bytes }: Pick<MailFile, "mimeType" | "bytes">) => ({
  type: mimeType.startsWith("image/") ? "image" : "file",
  mimeType,
  sizeBytes: bytes,
});

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });

export function markedCopyFileName(sourceName: string, mimeType: string): string {
  const extension = mimeType === "image/jpeg" ? "jpg" : "png";
  const suffix = `-pins.${extension}`;
  const clean = sourceName.trim().slice(0, IMAGE_NAME_MAX_CHARS).trim() || "image";
  const baseName =
    clean.replace(/\.[^.]+$/u, "").slice(0, IMAGE_NAME_MAX_CHARS - suffix.length) || "image";
  return `${baseName}${suffix}`;
}

export async function attachMobileMarkedCopies(
  messages: ReadonlyArray<MailMessageView>,
  reply: MailReply,
  { draw, upload }: MobileMarkedCopyTools,
  signal: AbortSignal,
): Promise<MailReply> {
  const plain = withoutMarkedCopies(messages, reply);
  const pictures = commentedMailPictures(messages, plain.comments).filter(
    ({ source }) => source.state === "here",
  );
  if (pictures.length === 0) return plain;
  const taken = new Set(mailFileNamesInUse(messages, plain));
  const reserved = new Set(plain.files.map(asAttachment));
  const copies = new Map<CommentedMailPicture, MailFile>();

  const attach = async (picture: CommentedMailPicture) => {
    const drawn = await draw(picture);
    if (drawn === null) return;
    try {
      if (signal.aborted) return;
      const size = asAttachment({ mimeType: drawn.mimeType, bytes: drawn.sizeBytes });
      if (getProviderAttachmentLimitError([...reserved, size]) !== undefined) return;
      const name = freeFileName(drawn.name, taken);
      taken.add(name);
      reserved.add(size);
      const file = name === drawn.name ? drawn : { ...drawn, name };
      await upload(file).then(
        (uploaded) => copies.set(picture, uploaded),
        (error) => {
          reserved.delete(size);
          if (isMailFileIntegrityError(error)) throw error;
        },
      );
    } finally {
      drawn.cleanup?.();
    }
  };

  const queue = pictures.values();
  const work = async () => {
    for (const picture of queue) {
      if (signal.aborted) return;
      await attach(picture).catch((error) => {
        if (isMailFileIntegrityError(error)) throw error;
      });
    }
  };
  await Promise.race([Promise.all(Array.from({ length: COPIES_AT_ONCE }, work)), aborted(signal)]);

  const ready = pictures.flatMap((picture) => {
    const copy = copies.get(picture);
    return copy === undefined ? [] : [{ picture, copy }];
  });
  return {
    ...plain,
    files: [...plain.files, ...ready.map(({ copy }) => copy)],
    comments: plain.comments.map((comment) => {
      const { seq, on } = comment;
      if (on.what !== "picture") return comment;
      const marked = ready.find(({ picture }) => picture.seq === seq && picture.file === on.file);
      return marked === undefined
        ? comment
        : { ...comment, on: { ...on, marked: marked.copy.name } };
    }),
  };
}
