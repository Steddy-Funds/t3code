import { useIsFocused } from "@react-navigation/native";
import {
  type MailPicturePlace,
  type MailPin,
  type MailPinCounts,
  mailCommentPlace,
  mailPinCounts,
  withMailCommentsBack,
  withMailPin,
  withoutMailComments,
} from "@t3tools/client-runtime/mail-pins";
import type { MailComment, MailId, MailMessageView, MailReply } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useStableCallback } from "../../lib/useStableCallback";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import type { MailCardOverlayActions } from "./cards/MailCardsContext";
import { isMailCommentSent, type CommentSaveOptions } from "./mailCommentEditor";
import type { MailRef } from "./mailDraft";
import { MailPictureViewer } from "./MailPictureViewer";

export interface MailPins {
  readonly mailRef: MailRef;
  readonly machine: string;
  readonly messages: ReadonlyArray<MailMessageView>;
  readonly comments: ReadonlyArray<MailComment>;
  readonly canComment: boolean;
  readonly sending: boolean;
  readonly open: (seq: number, file: string, pinId?: string) => void;
  readonly countOf: (place: MailPicturePlace) => MailPinCounts;
  readonly save: (
    pin: MailPicturePlace & Omit<MailPin, "pin">,
    options?: CommentSaveOptions,
  ) => boolean;
  readonly remove: (ids: ReadonlyArray<string>) => boolean;
  readonly putBack: (comments: ReadonlyArray<MailComment>) => boolean;
  readonly flushDraft?: (() => void) | undefined;
  readonly registerEditor?: ((flush: () => void) => () => void) | undefined;
}

export interface OpenedMailPicture extends MailPicturePlace {
  readonly mailId: MailId;
  readonly opening: number;
  readonly pinId?: string | undefined;
}

const MailPinsContext = createContext<MailPins | null>(null);

export function useMailPins(): MailPins {
  const pins = use(MailPinsContext);
  if (pins === null) throw new Error("useMailPins needs a MailPinsProvider around it.");
  return pins;
}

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

export function useMailCommentPlaceName(comment: MailComment): string {
  const gt = useGT();
  const place = mailCommentPlace(useMailPins().messages, comment);
  if (place.on === "words") return place.title;
  const { position, title } = place;
  return place.side === "mobile"
    ? gt`${{ position }} · ${{ title }} (Mobile)`
    : gt`${{ position }} · ${{ title }}`;
}

export function MailPinCount(props: { readonly seq: number; readonly file: string }) {
  const gt = useGT();
  const { waiting, sent } = useMailPins().countOf({ seq: props.seq, file: props.file });
  const count = waiting || sent;
  if (count === 0) return null;
  return (
    <View
      accessible
      pointerEvents="none"
      accessibilityRole="text"
      accessibilityLabel={gt`${plural(
        { count },
        { one: part`${{ count }} comment`, other: part`${{ count }} comments` },
      )}`}
      className={cn(
        "absolute top-1.5 right-1.5 h-5 min-w-5 items-center justify-center rounded-full px-1.5",
        waiting > 0 ? "bg-primary" : "bg-foreground-muted",
      )}
    >
      <Text
        textRole="caption"
        numberOfLines={1}
        className={cn(
          "font-t3-semibold tabular-nums",
          waiting > 0 ? "text-primary-foreground" : "text-screen",
        )}
      >
        {count}
      </Text>
    </View>
  );
}
