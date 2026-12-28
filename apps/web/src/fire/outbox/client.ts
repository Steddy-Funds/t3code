import { useAtomValue } from "@effect/atom-react";
import {
  createFireCommands,
  hashAttachmentBytes,
  signUserSubmission,
} from "@t3tools/client-runtime/operations";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import { attachmentUploadError } from "@t3tools/client-runtime/state/attachment-uploads";
import {
  deletePendingAttachmentUpload,
  runAttachmentUploadCycle,
} from "@t3tools/client-runtime/state/attachments";
import {
  createEnvironmentCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  FireError,
  type FireRemindInput,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
  type Sha256Hex,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { mSource, msg } from "gt-react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { uploadBytes } from "~/lib/attachmentUploadQueue";
import { appAtomRegistry, subscribeAtomChanges } from "~/rpc/atomRegistry";
import { attachmentEnvironment } from "~/state/attachments";
import { useEnvironments } from "~/state/environments";
import { environmentPresentations } from "~/state/presentation";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import {
  readEnvironmentScope,
  readEnvironmentScopeDenied,
  readPreparedConnection,
  useEnvironmentsWithScope,
} from "~/state/session";
import type { FireTransport } from "./submission";

const fireCommands = createFireCommands(connectionAtomRuntime);

export async function sendFireRemind(
  environmentId: EnvironmentId,
  input: FireRemindInput,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    fireCommands.fireRemind,
    { environmentId, input },
    { reportFailure: false },
  );
  if (result._tag === "Success") return;
  throw squashAtomCommandFailure(result);
}
const signCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "environment-data:fire:sign",
  execute: (input: Parameters<typeof signUserSubmission>[0]) => signUserSubmission(input),
});

export function resolveFireEnvironmentId(
  selected: EnvironmentId | null = getClientSettings().fireEnvironmentId,
): EnvironmentId | null {
  if (selected) return selected;
  const local = appAtomRegistry.get(localEnvironmentIdAtom);
  const environments = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const allowed = (id: EnvironmentId) =>
    !readEnvironmentScopeDenied(id, AuthOrchestrationOperateScope);
  const machines = Array.from(environments.values())
    .filter((machine) => allowed(machine.entry.target.environmentId))
    .sort(
      (a, b) =>
        Number(b.entry.target.environmentId === local) -
        Number(a.entry.target.environmentId === local),
    );
  for (const machine of machines) {
    const mailbox = machine.serverConfig?.settings.mailbox.environmentId;
    if (
      mailbox &&
      allowed(mailbox) &&
      environments.get(mailbox)?.serverConfig?.environment.capabilities.fire
    )
      return mailbox;
  }
  const capable = machines.filter((machine) => machine.serverConfig?.environment.capabilities.fire);
  const ready = capable.filter((machine) => machine.connection.phase === "connected");
  const target =
    ready.find((machine) => machine.serverConfig?.environment.capabilities.fireDesktop) ??
    ready[0] ??
    capable[0];
  return (
    target?.entry.target.environmentId ??
    (local && allowed(local) ? local : null) ??
    (machines.length === 1 ? machines[0]?.entry.target.environmentId : null) ??
    null
  );
}

export function watchFireConnections(onChange: () => void) {
  return subscribeAtomChanges(environmentPresentations.presentationsAtom, onChange);
}

export function useFireAvailable(): boolean {
  const { environments } = useEnvironments();
  const operableIds = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const selected = useClientSettings((settings) => settings.fireEnvironmentId);
  const capable = environments.filter(
    ({ environmentId, serverConfig }) =>
      operableIds.has(environmentId) &&
      (serverConfig?.environment.capabilities.fire === true ||
        serverConfig?.environment.capabilities.fireDesktop === true),
  );
  if (capable.length === 0) return false;
  if (selected === null) return true;
  return capable.some(({ environmentId }) => environmentId === selected);
}

export function useFireTarget(environmentId: EnvironmentId) {
  const target = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  return {
    desktop: target?.serverConfig
      ? target.serverConfig.environment.capabilities.fireDesktop === true
      : undefined,
    label: target?.entry.target.label ?? environmentId,
  };
}

export const fireTransport: FireTransport = {
  target(environmentId) {
    const target = appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .get(environmentId);
    const config = target?.serverConfig;
    const isConnectedFire =
      target?.connection.phase === "connected" && config?.environment.capabilities.fire === true;
    const denied =
      isConnectedFire && readEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
    return {
      label: target?.entry.target.label ?? environmentId,
      connected:
        isConnectedFire && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
      denied,
      desktop: config ? config.environment.capabilities.fireDesktop === true : undefined,
      signedOnly: config?.settings.signedMessagesOnly === true,
    };
  },
  async upload(environmentId, picture, signal) {
    const connection = readPreparedConnection(environmentId);
    if (!connection) throw new Error(mSource(msg("Not connected")));
    const mimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
      (type) => type === picture.mimeType.toLowerCase(),
    );
    if (!mimeType) {
      throw new FireError({
        reason: "refused",
        detail: mSource(msg("Unsupported image type")),
      });
    }
    const file = new File([picture.blob], picture.name, { type: mimeType });
    const upload = await Effect.runPromise(
      runAttachmentUploadCycle({
        registry: appAtomRegistry,
        createUploadUrl: attachmentEnvironment.createUploadUrl,
        remove: attachmentEnvironment.remove,
        environmentId,
        upload: { name: picture.name, mimeType, sizeBytes: file.size },
        resolveUploadUrl: (relativeUrl) => resolveAssetUrl(connection.httpBaseUrl, relativeUrl),
        transport: (url) =>
          Effect.tryPromise({
            try: (stopped) =>
              uploadBytes({
                url,
                file,
                mimeType,
                signal: stopped,
                onProgress: () => undefined,
                onTransportFailure: () => undefined,
              }),
            catch: attachmentUploadError,
          }),
      }),
      { signal },
    );
    if (upload.status === "failed") {
      const message = upload.error instanceof Error ? upload.error.message : String(upload.error);
      if (/Upload rejected \(4(?!08|29)\d\d\)/.test(message)) {
        throw new FireError({ reason: "refused", detail: message });
      }
      throw upload.error;
    }
    return upload.attachmentId;
  },
  release(environmentId, attachmentId) {
    deletePendingAttachmentUpload({
      registry: appAtomRegistry,
      remove: attachmentEnvironment.remove,
      environmentId,
      attachmentId,
    });
  },
  async sign(environmentId, input, pictures) {
    const result = await runAtomCommand(
      appAtomRegistry,
      signCommand,
      {
        environmentId,
        input: {
          kind: "message",
          threadId: input.threadId,
          messageId: input.messageId,
          text: input.text,
          date: input.firedAt,
          context: input.context,
          originalAttachments: input.attachments,
          persistedAttachments: input.attachments,
          attachmentHashes: async () => {
            const hashes: Record<string, Sha256Hex> = {};
            for (const [index, picture] of pictures.entries()) {
              hashes[input.attachments[index]!.id] = await hashAttachmentBytes(
                new Uint8Array(await picture.blob.arrayBuffer()),
              );
            }
            return hashes;
          },
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") return result.value;
    throw squashAtomCommandFailure(result);
  },
  async send(environmentId, input) {
    const result = await runAtomCommand(
      appAtomRegistry,
      fireCommands.fireSend,
      { environmentId, input },
      { reportFailure: false },
    );
    if (result._tag === "Success") return;
    throw squashAtomCommandFailure(result);
  },
};
