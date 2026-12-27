import { useIsFocused } from "@react-navigation/native";
import {
  mailPinCounts,
  withMailCommentsBack,
  withMailPin,
  withoutMailComments,
} from "@t3tools/client-runtime/mail-pins";
import type { MailReply } from "@t3tools/contracts";
import { use, useEffect, useRef, useState, type ReactNode } from "react";

import { useStableCallback } from "../../lib/useStableCallback";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import type { MailCardOverlayActions } from "./cards/MailCardsContext";
import { isMailCommentSent } from "./mailCommentEditor";
import { MailPictureViewer } from "./MailPictureViewer";
import { MailPinsContext, type MailPins, type OpenedMailPicture } from "./MailPins";

export function MailPinsProvider(
  props: Pick<MailPins, "mailRef" | "machine" | "messages" | "comments" | "canComment"> & {
    readonly sending?: boolean | undefined;
    readonly onChange: (update: (reply: MailReply) => MailReply) => boolean;
    readonly onFlushDraft?: (() => void) | undefined;
    readonly onRegisterEditor?: ((flush: () => void) => () => void) | undefined;
    readonly children: ReactNode;
  },
) {
  const {
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    sending = false,
    onChange,
    onFlushDraft,
    onRegisterEditor,
    children,
  } = props;
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const screenActive = useIsFocused() && (tabActivity?.active ?? true);
  const [opened, setOpened] = useState<OpenedMailPicture | null>(null);
  const viewerActionsRef = useRef<MailCardOverlayActions | null>(null);
  const { mailId } = mailRef;
  if (opened !== null && opened.mailId !== mailId) setOpened(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the picture viewer on tab blur only after its active pin editor settles
  useEffect(() => {
    if (screenActive || opened === null) return;
    if (viewerActionsRef.current !== null && !viewerActionsRef.current.flush()) return;
    onFlushDraft?.();
    setOpened(null);
  }, [onFlushDraft, opened, screenActive]);

  const closeIfInactive = useStableCallback(() => {
    if (screenActive) return;
    onFlushDraft?.();
    setOpened(null);
  });

  const pins: MailPins = {
    mailRef,
    machine,
    messages,
    comments,
    canComment,
    sending,
    open: (seq, file, pinId) => {
      if (!screenActive) return;
      setOpened((last) => ({ mailId, seq, file, pinId, opening: (last?.opening ?? 0) + 1 }));
    },
    countOf: mailPinCounts(messages, comments),
    save: (pin, options) =>
      !sending &&
      onChange((reply) => {
        if (isMailCommentSent(messages, pin.id)) return reply;
        if (options?.updateOnly && !reply.comments.some((comment) => comment.id === pin.id)) {
          return reply;
        }
        return withMailPin(messages, reply, pin);
      }),
    remove: (ids) => !sending && onChange((reply) => withoutMailComments(messages, reply, ids)),
    putBack: (removed) =>
      canComment && !sending && onChange((reply) => withMailCommentsBack(messages, reply, removed)),
    flushDraft: onFlushDraft,
    registerEditor: onRegisterEditor,
  };

  return (
    <MailPinsContext value={pins}>
      {children}
      {opened?.mailId === mailId ? (
        <MailPictureViewer
          key={opened.opening}
          pins={pins}
          at={opened}
          actionsRef={viewerActionsRef}
          onEditorClosed={closeIfInactive}
          onClosed={() => setOpened(null)}
        />
      ) : null}
    </MailPinsContext>
  );
}
