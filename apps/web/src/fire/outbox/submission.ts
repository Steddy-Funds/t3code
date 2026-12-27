import { FireError } from "@t3tools/contracts";
import {
  isMessageSigningFailedError,
  MessageSigningFailedError,
} from "@t3tools/client-runtime/operations";
import type {
  ChatImageAttachment,
  EnvironmentId,
  FireInput,
  SignedMessageSubmission,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { attachmentContextRecord } from "~/lib/composerContextRecords";
import { fireView, viewForSend } from "../view/pieces";
import type { FireEntry, FireEntryPicture } from "./database";

export interface FireTransport {
  target: (environmentId: EnvironmentId) => {
    readonly label: string;
    readonly connected: boolean;
    readonly denied?: boolean;
    readonly desktop: boolean | undefined;
    readonly signedOnly: boolean;
  };
  upload: (
    environmentId: EnvironmentId,
    picture: FireEntryPicture,
    signal: AbortSignal,
  ) => Promise<string>;
  release: (environmentId: EnvironmentId, attachmentId: string) => void;
  sign: (
    environmentId: EnvironmentId,
    input: FireInput,
    pictures: readonly FireEntryPicture[],
  ) => Promise<SignedMessageSubmission | undefined>;
  send: (environmentId: EnvironmentId, input: FireInput) => Promise<void>;
}

function outgoingPictures(entry: FireEntry, desktop: boolean) {
  return entry.pictures.filter(
    (picture) =>
      !picture.pendingCapture &&
      !picture.hidden &&
      (desktop || (!picture.source && !picture.captureId)),
  );
}

function fireSubmission(
  entry: FireEntry,
  desktop: boolean,
  attachments: readonly ChatImageAttachment[],
): FireInput {
  const { commandId, messageId, threadId, firedAt, clientSurface, text } = entry.input;
  const input = { commandId, messageId, threadId, firedAt, text, attachments };
  if (!desktop) return input;
  const view = fireView(entry.input);
  const included = view && viewForSend(view, entry.viewLeftOut);
  const records = [
    ...(included ? [included] : []),
    ...attachments.map((attachment) =>
      attachmentContextRecord({ attachment, attachmentId: attachment.id }),
    ),
  ];
  return {
    ...input,
    clientSurface,
    ...(records.length
      ? {
          text: records.map(formatComposerContextReference).join(" ") + "\n" + text,
          context: { version: 1, records },
        }
      : {}),
  };
}

export async function prepareSubmission(
  transport: FireTransport,
  entry: FireEntry,
  options: { desktop: boolean; unsigned: boolean; mustSign: boolean | string },
  signal: AbortSignal,
): Promise<FireInput> {
  const { environmentId } = entry;
  const pictures = outgoingPictures(entry, options.desktop);
  const attachments: ChatImageAttachment[] = [];
  try {
    for (const picture of pictures) {
      signal.throwIfAborted();
      const id = await transport.upload(environmentId, picture, signal);
      attachments.push({
        type: "image",
        id,
        name: picture.name,
        sizeBytes: picture.blob.size,
        mimeType: picture.mimeType,
        ...(picture.source ? { source: picture.source } : {}),
      });
    }
    signal.throwIfAborted();
    const input = fireSubmission(entry, options.desktop, attachments);
    let signature: SignedMessageSubmission | undefined;
    if (!options.unsigned) {
      try {
        signature = await transport.sign(environmentId, input, pictures);
      } catch (error) {
        signal.throwIfAborted();
        if (isMessageSigningFailedError(error) || !transport.target(environmentId).connected)
          throw error;
        throw new MessageSigningFailedError({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!signature && options.mustSign && !options.unsigned) {
      if (typeof options.mustSign === "string")
        throw new MessageSigningFailedError({ message: options.mustSign });
      throw new FireError({ reason: "refused", detail: "", signedOnly: { reason: "unsigned" } });
    }
    signal.throwIfAborted();
    return signature ? { ...input, signature } : input;
  } catch (error) {
    for (const attachment of attachments) transport.release(environmentId, attachment.id);
    throw error;
  }
}
