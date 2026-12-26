import type { CommentedMailPicture } from "@t3tools/client-runtime/mail-pins";
import {
  type EnvironmentId,
  type MailId,
  type MailMessageView,
  type MailReply,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { requireOptionalNativeModule } from "expo";

import { uuidv4 } from "../../lib/uuid";
import { refreshAssetUrl } from "../../state/assets";
import {
  attachMobileMarkedCopies,
  type DrawnMarkedCopy,
  markedCopyFileName,
} from "./attachMobileMarkedCopies";
import { uploadMailFile } from "./mailUpload";

const COPIES_TIME_LIMIT_MS = 60_000;
const MARKED_COPY_MAX_EDGE = 2048;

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
