import {
  buildGpgBlock,
  buildSignedMessageClipboard,
  findMacSigningKeyForTarget,
  findOverrideForMessage,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  ComposerContextRecord,
  EnvironmentId,
  MessageId,
  MessageSignature,
  ProjectId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { COMPOSER_CONTEXT_CLIPBOARD_MIME } from "@t3tools/shared/composerContextClipboard";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  BanIcon,
  CopyIcon,
  EllipsisIcon,
  FileKeyIcon,
  PencilIcon,
  TextIcon,
  UserRoundCheckIcon,
} from "lucide-react";
import { useState } from "react";

import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { identityEnvironment } from "~/state/identity";
import {
  activeDesktopSigningKey,
  confirmAndSignMessage,
  isMacDesktopSigningAvailable,
  setComposerReplacingMessage,
  useDesktopSigningKeys,
  useEnvironmentOverrides,
  useEnvironmentRoster,
} from "~/state/signedMessages";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { WithdrawMessageDialog } from "./MessageOverrideDialogs";
import { cancelActiveQueuedRunEdit } from "./useQueuedRunEdit";

export function MessageIdentityMenu({
  environmentId,
  projectId,
  threadRef,
  threadId,
  messageId,
  rawText,
  plainText,
  copyText,
  contextClipboardFragment,
  attachmentCount,
  sentAt,
  records,
  signature,
  isUserMessage,
  editedByAgent,
  canBackSign,
  hasRoster,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadId: ThreadId | undefined;
  readonly messageId: MessageId;
  readonly rawText: string;
  readonly plainText: string;
  readonly copyText?: string | undefined;
  readonly contextClipboardFragment?: string | null | undefined;
  readonly attachmentCount?: number | undefined;
  readonly sentAt?: string | undefined;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly signature?: MessageSignature | undefined;
  readonly isUserMessage: boolean;
  readonly editedByAgent?: boolean | undefined;
  readonly canBackSign?: boolean | undefined;
  readonly hasRoster: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const roster = useEnvironmentRoster(environmentId);
  const overridesSnapshot = useEnvironmentOverrides(environmentId);
  const desktopKeys = useDesktopSigningKeys();
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const getConfirmPayload = useAtomCommand(identityEnvironment.getConfirmPayload, {
    reportFailure: false,
  });
  const confirmMessage = useAtomCommand(identityEnvironment.confirmMessage, {
    reportFailure: false,
  });
  const getSignedBlock = useAtomCommand(identityEnvironment.getSignedBlock, {
    reportFailure: false,
  });

  const hasActiveRoster = hasRoster && roster !== null && roster.keys.length > 0;
  if (!hasActiveRoster) return null;

  const target = threadId !== undefined ? { environmentId, threadId, messageId } : null;
  const isOverridden =
    target !== null && overridesSnapshot !== null
      ? findOverrideForMessage(overridesSnapshot.overrides, target) !== null
      : false;
  const canMacAct = isUserMessage && isMacDesktopSigningAvailable() && threadId !== undefined;
  const hasLocalKey = activeDesktopSigningKey(desktopKeys, projectId) !== null;
  const canSignThis =
    canMacAct &&
    hasLocalKey &&
    signature === undefined &&
    sentAt !== undefined &&
    editedByAgent !== true &&
    canBackSign !== false;
  const overrideSigningKey =
    canMacAct && signature !== undefined && !isOverridden
      ? findMacSigningKeyForTarget({ roster, desktopKeys, signature, projectId })
      : null;
  const canOverride = overrideSigningKey !== null;
  const canShowMenu = signature !== undefined || canSignThis || canOverride;

  if (!canShowMenu) return null;

  const handleCopy = () => {
    const signedClip = buildSignedMessageClipboard({
      text: rawText,
      signature,
      environmentId,
      threadId,
      messageId,
      records,
    });
    if (signedClip) {
      void writeTextToClipboard(
        signedClip.plain,
        {
          target: "message",
          unavailableMessage: msg("Clipboard API is unavailable."),
          failureMessage: msg("Failed to copy message."),
        },
        signedClip.fragment
          ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: signedClip.fragment }
          : undefined,
      ).then(
        () => toastManager.add({ type: "success", title: m(msg("Copied")) }),
        (error: unknown) =>
          toastManager.add({
            type: "error",
            title: error instanceof Error ? error.message : m(msg("Failed to copy message.")),
          }),
      );
      return;
    }
    const textToCopy = contextClipboardFragment ? (copyText ?? plainText) : plainText;
    void writeTextToClipboard(
      textToCopy,
      {
        target: "message",
        unavailableMessage: msg("Clipboard API is unavailable."),
        failureMessage: msg("Failed to copy message."),
      },
      contextClipboardFragment
        ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: contextClipboardFragment }
        : undefined,
    ).then(
      () => toastManager.add({ type: "success", title: m(msg("Copied")) }),
      (error: unknown) =>
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : m(msg("Failed to copy message.")),
        }),
    );
  };

  const handleCopyTextOnly = () => {
    void writeTextToClipboard(plainText, {
      target: "message text",
      unavailableMessage: msg("Clipboard API is unavailable."),
      failureMessage: msg("Failed to copy message text."),
    }).then(
      () => toastManager.add({ type: "success", title: m(msg("Copied text")) }),
      (error: unknown) =>
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : m(msg("Failed to copy message text.")),
        }),
    );
  };

  const handleCopyForGpg = async () => {
    if (!signature) return;
    let gpgBlock = buildGpgBlock({ text: rawText, signature });
    if (!gpgBlock && threadId !== undefined) {
      const serverBlock = await getSignedBlock({
        environmentId,
        input: { threadId, messageId, format: "gpg" },
      });
      if (serverBlock._tag === "Success") gpgBlock = serverBlock.value.block;
    }
    if (!gpgBlock) {
      toastManager.add({ type: "error", title: m(msg("Could not format signature for gpg.")) });
      return;
    }
    await writeTextToClipboard(gpgBlock, {
      target: "gpg signed message",
      unavailableMessage: msg("Clipboard API is unavailable."),
      failureMessage: msg("Failed to copy gpg block."),
    }).then(
      () => toastManager.add({ type: "success", title: m(msg("Copied for gpg")) }),
      (error: unknown) =>
        toastManager.add({
          type: "error",
          title: error instanceof Error ? error.message : m(msg("Failed to copy gpg block.")),
        }),
    );
  };

  const handleReplace = () => {
    if (!target || !threadRef) return;
    cancelActiveQueuedRunEdit(threadRef);
    const firstLine = plainText.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
    const preview =
      firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine || gt`Message`;
    setComposerReplacingMessage(threadRef, {
      target,
      preview,
      ...(overrideSigningKey ? { fingerprint: overrideSigningKey.fingerprint } : {}),
    });
  };

  const handleSignThis = async () => {
    if (!threadId || sentAt === undefined) return;
    const result = await confirmAndSignMessage({
      environmentId,
      threadId,
      messageId,
      text: rawText,
      sentAt,
      projectId,
      attachmentCount,
      getConfirmPayload,
      confirmMessage,
    });
    if (!result.ok) {
      if (!result.interrupted) {
        toastManager.add({ type: "error", title: result.message });
      }
      return;
    }
    toastManager.add({ type: "success", title: m(msg("Message signed")) });
  };

  return (
    <>
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              aria-label={gt`More message actions`}
            />
          }
        >
          <EllipsisIcon className="size-3" />
        </MenuTrigger>
        <MenuPopup align="end" side="bottom">
          <MenuItem onClick={handleCopy}>
            <CopyIcon />
            <T>Copy</T>
          </MenuItem>
          {signature ? (
            <>
              <MenuItem onClick={handleCopyTextOnly}>
                <TextIcon />
                <T>Copy text only</T>
              </MenuItem>
              <MenuItem onClick={() => void handleCopyForGpg()}>
                <FileKeyIcon />
                <T>Copy for gpg</T>
              </MenuItem>
            </>
          ) : null}
          {canSignThis || canOverride ? (
            <>
              <MenuSeparator />
              {canSignThis ? (
                <MenuItem onClick={() => void handleSignThis()}>
                  <UserRoundCheckIcon />
                  <T>Sign this</T>
                </MenuItem>
              ) : null}
              {canOverride ? (
                <>
                  <MenuItem onClick={handleReplace}>
                    <PencilIcon />
                    <T>Replace</T>
                  </MenuItem>
                  <MenuItem onClick={() => setWithdrawOpen(true)}>
                    <BanIcon />
                    <T>Withdraw</T>
                  </MenuItem>
                </>
              ) : null}
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      {target ? (
        <WithdrawMessageDialog
          open={withdrawOpen}
          onOpenChange={setWithdrawOpen}
          environmentId={environmentId}
          target={target}
          messagePreview={plainText}
          fingerprint={overrideSigningKey?.fingerprint}
        />
      ) : null}
    </>
  );
}
