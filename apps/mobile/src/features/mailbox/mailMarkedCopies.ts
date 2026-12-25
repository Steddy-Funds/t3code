import {
  type CommentedMailPicture,
  commentedMailPictures,
  withoutMarkedCopies,
} from "@t3tools/client-runtime/mail-pins";
import { freeFileName, mailFileNamesInUse } from "@t3tools/client-runtime/state/mailReply";
import {
  type EnvironmentId,
  getProviderAttachmentLimitError,
  type MailFile,
  type MailId,
  type MailMessageView,
  type MailReply,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { requireOptionalNativeModule } from "expo";

import { uuidv4 } from "../../lib/uuid";
import { refreshAssetUrl } from "../../state/assets";
import { type LocalMailUploadFile, uploadMailFile } from "./mailUpload";

const COPIES_AT_ONCE = 3;
const COPIES_TIME_LIMIT_MS = 60_000;
const MARKED_COPY_MAX_EDGE = 2048;
const IMAGE_NAME_MAX_CHARS = 255;

interface NativeMarkedCopyResult {
  readonly uri: string;
  readonly mimeType: string;
  readonly bytes: number;
}

interface NativeMarkedCopyModule {
  drawMarkedCopy?(
    sourceUri: string,
    pins: ReadonlyArray<{ readonly x: number; readonly y: number; readonly number: number }>,
    maxEdge: number,
    maxBytes: number,
  ): Promise<NativeMarkedCopyResult | null>;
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
  const baseName = clean.replace(/\.[^.]+$/u, "").slice(0, IMAGE_NAME_MAX_CHARS - suffix.length) || "image";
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
        () => reserved.delete(size),
      );
    } finally {
      drawn.cleanup?.();
    }
  };

  const queue = pictures.values();
  const work = async () => {
    for (const picture of queue) {
      if (signal.aborted) return;
      await attach(picture).catch(() => undefined);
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

async function drawNativeMarkedCopy(
  environmentId: EnvironmentId,
  mailId: MailId,
  picture: CommentedMailPicture,
  signal: AbortSignal,
): Promise<DrawnMarkedCopy | null> {
  const native = requireOptionalNativeModule<NativeMarkedCopyModule>("T3NativeControls");
  if (typeof native?.drawMarkedCopy !== "function") return null;
  const url = await refreshAssetUrl(
    environmentId,
    { _tag: "mail-file", mailId, sha256: picture.source.sha256 },
    signal,
  ).catch(() => null);
  if (url === null || signal.aborted) return null;
  const { File, Paths } = await import("expo-file-system");
  const downloaded = new File(Paths.cache, `mail-pin-src-${uuidv4()}`);
  try {
    await File.downloadFileAsync(url, downloaded, { idempotent: true });
    if (signal.aborted || !downloaded.exists) return null;
    const drawn = await native.drawMarkedCopy(
      downloaded.uri,
      picture.pins.map(({ x, y, pin }) => ({ x, y, number: pin })),
      MARKED_COPY_MAX_EDGE,
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    );
    if (drawn === null) return null;
    return {
      uri: drawn.uri,
      name: markedCopyFileName(picture.source.name, drawn.mimeType),
      mimeType: drawn.mimeType,
      sizeBytes: drawn.bytes,
      cleanup: () => {
        try {
          const out = new File(drawn.uri);
          if (out.exists) out.delete();
        } catch {}
      },
    };
  } catch {
    return null;
  } finally {
    try {
      if (downloaded.exists) downloaded.delete();
    } catch {}
  }
}

export function withMobileMarkedCopies({
  environmentId,
  mailId,
  messages,
  reply,
}: {
  readonly environmentId: EnvironmentId;
  readonly mailId: MailId;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly reply: MailReply;
}): Promise<MailReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COPIES_TIME_LIMIT_MS);
  return attachMobileMarkedCopies(
    messages,
    reply,
    {
      draw: (picture) => drawNativeMarkedCopy(environmentId, mailId, picture, controller.signal),
      upload: (file) => uploadMailFile({ environmentId, mailId, file, signal: controller.signal }),
    },
    controller.signal,
  ).finally(() => clearTimeout(timer));
}
