import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MailDetail } from "@t3tools/contracts";

import { environmentPresentations } from "~/state/presentation";
import { useSignedOnlyRecipient } from "~/state/signedMessages";
import { ComposerBannerStack } from "../chat/ComposerBannerStack";
import { useSigningBannerItems } from "../chat/SigningComposerBanner";

export function MailSigningBanner({
  environmentId,
  mails,
  signing,
}: {
  readonly environmentId: EnvironmentId;
  readonly mails: ReadonlyArray<MailDetail>;
  readonly signing: {
    readonly error: string | undefined;
    readonly retry: (sendUnsigned: boolean) => void;
    readonly dismiss: () => void;
  };
}) {
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const recipients = mails.flatMap(({ origin: { claimed }, policyTarget }) => [
    ...(claimed.thread && claimed.origin !== "external" ? [claimed.environmentId] : []),
    ...(policyTarget ? [environmentId] : []),
  ]);
  const strict = useSignedOnlyRecipient([
    ...new Set(recipients.filter((id) => configs.get(id)?.settings.signedMessagesOnly)),
  ]);
  const target = strict ?? recipients.find((id) => configs.has(id)) ?? environmentId;
  const items = useSigningBannerItems({
    environmentId: target,
    notice:
      signing.error === undefined
        ? null
        : {
            kind: "signing_failed",
            message: signing.error,
            canSendUnsigned: true,
          },
    onRetrySend: () => signing.retry(false),
    onSendUnsigned: () => signing.retry(true),
    onDismiss: signing.dismiss,
  });
  if (recipients.length === 0 && signing.error === undefined) return null;
  return (
    <ComposerBannerStack
      items={
        signing.error === undefined
          ? items.map((item) => ({
              ...item,
              title: (
                <span className="block py-1 leading-normal wrap-anywhere whitespace-normal">
                  {item.title}
                </span>
              ),
            }))
          : items
      }
    />
  );
}
