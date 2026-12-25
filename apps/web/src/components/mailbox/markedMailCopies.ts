import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MailFile,
  MailId,
  MailMessageView,
  MailReply,
} from "@t3tools/contracts";

import { resolveAssetUrl } from "~/assets/assetUrls";
import { drawMarkedCopyFile } from "~/imageComments";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assetEnvironment } from "~/state/assets";
import { readPreparedConnection } from "~/state/session";

import { attachMarkedCopies } from "./attachMarkedCopies";
import { uploadMailFile } from "./mailUpload";

const COPIES_TIME_LIMIT_MS = 60_000;
const COPY_STEM_MAX_CHARS = 200;

const freshPictureUrl = async (
  environmentId: EnvironmentId,
  mailId: MailId,
  sha256: MailFile["sha256"],
) => {
  const httpBaseUrl = readPreparedConnection(environmentId)?.httpBaseUrl;
  if (!httpBaseUrl) return null;
  const result = await executeAtomQuery(
    appAtomRegistry,
    assetEnvironment.createUrl({
      environmentId,
      input: { resource: { _tag: "mail-file", mailId, sha256 } },
    }),
    { label: "mail picture", reportFailure: false, refresh: true },
  );
  return result._tag === "Success" ? resolveAssetUrl(httpBaseUrl, result.value.relativeUrl) : null;
};

export function withMarkedCopies({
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
  const signal = AbortSignal.timeout(COPIES_TIME_LIMIT_MS);
  return attachMarkedCopies(
    messages,
    reply,
    {
      draw: async ({ source, pins }) => {
        const src = await freshPictureUrl(environmentId, mailId, source.sha256);
        return src === null
          ? null
          : drawMarkedCopyFile({
              src,
              name: `${source.name.replace(/\.[^.]+$/u, "").slice(0, COPY_STEM_MAX_CHARS)}.png`,
              pins: pins.map(({ x, y, pin }) => ({ x, y, number: pin })),
            });
      },
      upload: (file) => uploadMailFile({ environmentId, mailId, file, signal }),
    },
    signal,
  );
}
