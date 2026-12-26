import {
  buildGpgBlock,
  buildSignedMessageClipboard,
} from "@t3tools/client-runtime/signed-message-ui";
import type {
  ComposerContextRecord,
  EnvironmentId,
  MessageId,
  MessageSignature,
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
  isMacDesktopSigningAvailable,
  setComposerReplacingMessage,
  signDesktopStatement,
  useOffersSignedMessages,
} from "~/state/signedMessages";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { WithdrawMessageDialog } from "./MessageOverrideDialogs";

export function MessageIdentityMenu({
  environmentId,
  threadRef,
  threadId,
  messageId,
  rawText,
  plainText,
  records,
  signature,
  isUserMessage,
  hasRoster,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly threadId: ThreadId | undefined;
  readonly messageId: MessageId;
  readonly rawText: string;
  readonly plainText: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly signature?: MessageSignature | undefined;
  readonly isUserMessage: boolean;
  readonly hasRoster: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const offersSignedMessages = useOffersSignedMessages(environmentId);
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

  const canMacAct = isUserMessage && isMacDesktopSigningAvailable() && threadId !== undefined;
  const canSignThis = canMacAct && signature === undefined && (hasRoster || offersSignedMessages);
  const canShowMenu = signature !== undefined || canMacAct;

  if (!canShowMenu) return null;

  const target = threadId !== undefined ? { environmentId, threadId, messageId } : null;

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
    void writeTextToClipboard(plainText, {
      target: "message",
      unavailableMessage: msg("Clipboard API is unavailable."),
      failureMessage: msg("Failed to copy message."),
    }).then(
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
    const firstLine = plainText.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
    const preview =
      firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine || gt`Message`;
    setComposerReplacingMessage(threadRef, { target, preview });
  };

  const handleSignThis = async () => {
    if (!threadId) return;
    const payloadResult = await getConfirmPayload({
      environmentId,
      input: { threadId, messageId },
    });
    if (payloadResult._tag === "Failure") {
      toastManager.add({ type: "error", title: m(msg("Could not prepare message for signing.")) });
      return;
    }
    const payload = payloadResult.value;
    const signed = await signDesktopStatement({
      environmentId: payload.environmentId,
      threadId: payload.threadId,
      messageId: payload.messageId,
      kind: "confirm",
      text: payload.text,
      sent: payload.sentAt,
      files: payload.files,
      ...(payload.contextSha256 ? { contextSha256: payload.contextSha256 } : {}),
    }).catch((error: unknown) => ({
      ok: false as const,
      message: error instanceof Error ? error.message : m(msg("Could not sign this message.")),
    }));
    if (!signed.ok) {
      toastManager.add({ type: "error", title: signed.message });
      return;
    }
    const confirmed = await confirmMessage({
      environmentId,
      input: {
        statement: signed.statement,
        armored: signed.armored,
        text: payload.text,
      },
    });
    if (confirmed._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: m(msg("Could not save signature on this server.")),
      });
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
          <MenuItem onClick={handleCopyTextOnly}>
            <TextIcon />
            <T>Copy text only</T>
          </MenuItem>
          {signature ? (
            <MenuItem onClick={() => void handleCopyForGpg()}>
              <FileKeyIcon />
              <T>Copy for gpg</T>
            </MenuItem>
          ) : null}
          {canMacAct ? (
            <>
              <MenuSeparator />
              {canSignThis ? (
                <MenuItem onClick={() => void handleSignThis()}>
                  <UserRoundCheckIcon />
                  <T>Sign this</T>
                </MenuItem>
              ) : null}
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
        </MenuPopup>
      </Menu>
      {target ? (
        <WithdrawMessageDialog
          open={withdrawOpen}
          onOpenChange={setWithdrawOpen}
          environmentId={environmentId}
          target={target}
          messagePreview={plainText}
        />
      ) : null}
    </>
  );
}
