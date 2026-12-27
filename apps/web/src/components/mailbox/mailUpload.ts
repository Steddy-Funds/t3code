import { hashAttachmentBytes } from "@t3tools/client-runtime/operations";
import { MessageSigner } from "@t3tools/client-runtime/platform";
import { translatableError } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { MailFile } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { uploadBytes } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { attachmentEnvironment } from "~/state/attachments";
import { mailboxEnvironment } from "~/state/mailbox";
import { environmentPresentations } from "~/state/presentation";
import { readPreparedConnection } from "~/state/session";

import {
  composerFileAttachmentMimeType,
  environmentFileAttachmentBytes,
} from "../chat/composerAttachmentFiles";
import type { MailRef } from "./mailDraft";

export async function uploadMailFile({
  environmentId,
  mailId,
  file,
  signal,
  onProgress,
}: MailRef & {
  readonly file: File;
  readonly signal?: AbortSignal;
  readonly onProgress?: (part: number) => void;
}): Promise<MailFile> {
  const { serverConfig } =
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId) ?? {};
  const connection = readPreparedConnection(environmentId);
  if (!serverConfig || !connection) throw translatableError(msg("Not connected"));
  const largest = environmentFileAttachmentBytes(serverConfig, connection);
  if (largest === null) {
    throw translatableError(msg("This server doesn't take files."));
  }
  if (file.size > largest) {
    throw new Error(fileAttachmentTooLargeMessage(file.name, largest));
  }
  if (file.size === 0) throw translatableError(msg("This file is empty."));
  const mimeType = composerFileAttachmentMimeType(file);
  const uploaded = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: { type: "file", name: file.name, mimeType, sizeBytes: file.size },
      resolveUploadUrl: (relativeUrl) => resolveAssetUrl(connection.httpBaseUrl, relativeUrl),
      transport: (url) =>
        Effect.tryPromise({
          try: (stopped) =>
            uploadBytes({
              url,
              file,
              mimeType,
              signal: stopped,
              onProgress: onProgress ?? (() => undefined),
              onTransportFailure: () => undefined,
            }),
          catch: attachmentUploadError,
        }),
    }),
    signal === undefined ? undefined : { signal },
  );
  if (uploaded.status === "failed") throw uploaded.error;
  const added = await runAtomCommand(
    appAtomRegistry,
    mailboxEnvironment.addFile,
    {
      environmentId,
      input: { mailId, attachmentId: uploaded.attachmentId, name: file.name },
    },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  );
  if (added._tag === "Success") {
    const context = await Effect.runPromise(
      AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime),
    );
    const signer = Context.getOrElse(
      context,
      MessageSigner.MessageSigner,
      () => MessageSigner.unavailable,
    );
    if (signer === MessageSigner.unavailable) return added.value;
    const sha256 = await hashAttachmentBytes(new Uint8Array(await file.arrayBuffer()));
    if (sha256 !== added.value.sha256) {
      throw translatableError(msg("The file changed before it could be signed."));
    }
    return added.value;
  }
  deletePendingAttachmentUpload({
    registry: appAtomRegistry,
    remove: attachmentEnvironment.remove,
    environmentId,
    attachmentId: uploaded.attachmentId,
  });
  throw squashAtomCommandFailure(added);
}
