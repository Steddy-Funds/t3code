import {
  findRosterKey,
  signedOnlyComposerBlocker,
  signedOnlyRejectionMessage,
} from "@t3tools/client-runtime/signed-message-ui";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { ShieldAlertIcon, TriangleAlertIcon } from "lucide-react";

import {
  activeDesktopSigningKey,
  type ComposerSigningNotice,
  isMacDesktopSigningAvailable,
  navigateToIdentitySettings,
  setComposerSigningNotice,
  useComposerSigningNotice,
  useDesktopSigningKeys,
  useEnvironmentRoster,
  useOffersSignedMessages,
  useSignedMessagesOnly,
} from "~/state/signedMessages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function useSigningComposerBannerItems(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly routeThreadKey: string;
  readonly onRetrySend: () => void;
  readonly onSendUnsigned: () => void;
}): readonly ComposerBannerStackItem[] {
  const notice = useComposerSigningNotice(input.routeThreadKey);
  return useSigningBannerItems({
    ...input,
    notice,
    onDismiss: () => {
      setComposerSigningNotice(input.routeThreadKey, null);
      notice?.onDismiss?.();
    },
  });
}

export function useSigningBannerItems(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly notice: ComposerSigningNotice | null;
  readonly onRetrySend: () => void;
  readonly onSendUnsigned: () => void;
  readonly onDismiss: () => void;
}): readonly ComposerBannerStackItem[] {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const { notice } = input;
  const offersSignedMessages = useOffersSignedMessages(input.environmentId);
  const signedMessagesOnly = useSignedMessagesOnly(input.environmentId);
  const roster = useEnvironmentRoster(input.environmentId);
  const desktopKeys = useDesktopSigningKeys();
  const activeKey = activeDesktopSigningKey(desktopKeys, input.projectId);
  const activeRosterKey = activeKey ? findRosterKey(roster, activeKey.fingerprint) : null;

  const items: ComposerBannerStackItem[] = [];

  if (notice?.kind === "signing_failed") {
    const trimmed = notice.message.trim();
    const title = /^(Couldn['’]t sign|Could not sign)/i.test(trimmed)
      ? trimmed
      : gt`Couldn't sign: ${{ detail: trimmed }}`;
    const handleRetry = notice.onRetry ?? input.onRetrySend;
    const handleSendUnsigned = notice.onSendUnsigned ?? input.onSendUnsigned;
    items.push({
      id: "signing-failed",
      variant: "warning",
      icon: <TriangleAlertIcon />,
      title,
      actions: (
        <>
          {notice.canSendUnsigned && !signedMessagesOnly ? (
            <Button size="xs" variant="ghost" onClick={handleSendUnsigned}>
              <T>Send unsigned</T>
            </Button>
          ) : null}
          <Button size="xs" variant="default" onClick={handleRetry}>
            <T>Try again</T>
          </Button>
        </>
      ),
      dismissLabel: gt`Dismiss`,
      onDismiss: input.onDismiss,
    });
  } else if (notice?.kind === "signed_only") {
    items.push({
      id: "signed-only-refusal",
      variant: "warning",
      icon: <ShieldAlertIcon />,
      title: m(
        signedOnlyRejectionMessage(notice.rejection, {
          rosterKey: activeRosterKey,
          locale,
        }),
      ),
      actions: (
        <>
          <Button size="xs" variant="ghost" onClick={() => navigateToIdentitySettings(navigate)}>
            <T>Identity settings</T>
          </Button>
          {notice.onRetry ? (
            <Button size="xs" variant="default" onClick={notice.onRetry}>
              <T>Try again</T>
            </Button>
          ) : null}
        </>
      ),
      dismissLabel: gt`Dismiss`,
      onDismiss: input.onDismiss,
    });
  } else if (offersSignedMessages && signedMessagesOnly) {
    const blocker = signedOnlyComposerBlocker({
      hasBridge: isMacDesktopSigningAvailable(),
      keysLoaded: desktopKeys !== null,
      hasKey: activeKey !== null,
      roster,
      rosterKey: activeRosterKey,
    });
    let blockerTitle: string | null = null;
    if (blocker === "unsupported") {
      blockerTitle = gt`This server only accepts signed messages. Open T3 Code on your Mac to sign.`;
    } else if (blocker === "no_key") {
      blockerTitle = gt`This server only accepts signed messages. Set up a signing key to send.`;
    } else if (blocker === "unknown_key") {
      blockerTitle = gt`Your signing key is not pinned on this server.`;
    }
    if (blockerTitle !== null) {
      items.push({
        id: "signed-only-blocker",
        variant: "warning",
        icon: <ShieldAlertIcon />,
        title: blockerTitle,
        actions: (
          <Button size="xs" variant="ghost" onClick={() => navigateToIdentitySettings(navigate)}>
            <T>Identity settings</T>
          </Button>
        ),
      });
    }
  }

  return items;
}
