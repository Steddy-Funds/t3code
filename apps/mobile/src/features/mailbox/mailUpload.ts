import { translatableError } from "@t3tools/client-runtime/errors";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  clampFileAttachmentUploadBytes,
  deletePendingAttachmentUpload,
  fileAttachmentTooLargeMessage,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import { MessageSigner } from "@t3tools/client-runtime/platform";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type MailFile,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { hashLocalAttachmentFile } from "../../lib/attachmentHashes";
import { appAtomRegistry } from "../../state/atom-registry";
import { attachmentEnvironment } from "../../state/attachments";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession, readEnvironmentScope } from "../../state/session";
import { type LocalMailUploadFile, mailFileIntegrityError } from "./attachMobileMarkedCopies";
import type { MailRef } from "./mailDraft";
import { mailboxEnvironment } from "./mailboxState";

export type { LocalMailUploadFile };

export async function uploadMailFile({
  environmentId,
  mailId,
  file,
  signal,
  onProgress,
}: MailRef & {
  readonly file: LocalMailUploadFile;
  readonly signal?: AbortSignal;
  readonly onProgress?: (part: number) => void;
}): Promise<MailFile> {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    throw translatableError(msg("This connection cannot upload attachments."));
  }
  const { serverConfig } =
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId) ?? {};
  const connection = Option.getOrNull(
    appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
  );
  if (!serverConfig || !connection) {
    throw translatableError(msg("Not connected"));
  }
  const capabilityMax = serverConfig.environment.capabilities.fileAttachments?.maxUploadBytes;
  if (capabilityMax === undefined) {
    throw translatableError(msg("This server doesn't take files."));
  }
  const largest = clampFileAttachmentUploadBytes(
    Math.min(capabilityMax, PROVIDER_SEND_TURN_MAX_FILE_BYTES),
  );
  if (file.sizeBytes > largest) {
    throw new Error(fileAttachmentTooLargeMessage(file.name, largest));
  }
  if (file.sizeBytes === 0) {
    throw translatableError(msg("This file is empty."));
  }
  const mimeType = file.mimeType.trim() || "application/octet-stream";
  const uploaded = await Effect.runPromise(
    runAttachmentUploadCycle({
      registry: appAtomRegistry,
      createUploadUrl: attachmentEnvironment.createUploadUrl,
      remove: attachmentEnvironment.remove,
      environmentId,
      upload: { type: "file", name: file.name, mimeType, sizeBytes: file.sizeBytes },
      resolveUploadUrl: (relativeUrl) => {
        const latest = Option.getOrNull(
          appAtomRegistry.get(environmentSession.preparedConnectionValueAtom(environmentId)),
        );
        return latest === null ? null : resolveAssetUrl(latest.httpBaseUrl, relativeUrl);
      },
      transport: (url) =>
        Effect.tryPromise({
          try: async (stopped) => {
            const { File, UploadType } = await import("expo-file-system");
            const localFile = new File(file.uri);
            const response = await localFile.upload(url, {
              httpMethod: "POST",
              uploadType: UploadType.BINARY_CONTENT,
              headers: { "Content-Type": mimeType },
              signal: stopped,
              onProgress: ({ bytesSent, totalBytes }) => {
                const total = Number(totalBytes);
                if (total > 0) onProgress?.(Number(bytesSent) / total);
              },
            });
            if (response.status < 200 || response.status >= 300) {
              throw translatableError(
                msg`Upload failed for '${{ name: file.name }}' (${{ status: String(response.status) }}).`,
              );
            }
          },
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
    if (serverConfig.environment.capabilities.mailboxSignedReplies === true) {
      const context = await Effect.runPromise(
        AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime),
      );
      const signer = Context.getOrElse(
        context,
        MessageSigner.MessageSigner,
        () => MessageSigner.unavailable,
      );
      if (signer !== MessageSigner.unavailable) {
        const sha256 = await hashLocalAttachmentFile(file.uri, file.sizeBytes).catch(() => null);
        if (sha256 !== added.value.sha256) {
          throw mailFileIntegrityError(msg("The file changed before it could be signed."));
        }
      }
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
