import type { MailComment } from "@t3tools/contracts";
import { textDirection } from "@t3tools/shared/textDirection";
import { part, plural, T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useOpenMailComment } from "./cards/MailCardsContext";
import { useMailCommentPlaceName, useMailPins } from "./MailPins";
import { useWaitingTextComment } from "./MailTextComments";

const SHOWN_AT_FIRST = 2;

export function MailCommentStrip() {
  const gt = useGT();
  const { comments, canComment, remove, putBack } = useMailPins();
  const [expanded, setExpanded] = useState(false);
  const [cleared, setCleared] = useState<ReadonlyArray<MailComment> | null>(null);
  const count = comments.length;

  if (count === 0) {
    if (cleared === null || cleared.length === 0) return null;
    const removedCount = cleared.length;
    return (
      <View
        accessibilityLiveRegion="polite"
        className="flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-2"
      >
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 text-foreground-muted"
        >
          {gt`Removed ${plural(
            { count: removedCount },
            {
              one: part`${{ count: removedCount }} comment`,
              other: part`${{ count: removedCount }} comments`,
            },
          )}`}
        </Text>
        {canComment ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Undo`}
            onPress={() => {
              if (putBack(cleared)) setCleared(null);
            }}
            hitSlop={8}
            className="px-2 py-1 active:opacity-70"
          >
            <Text textRole="footnote" className="font-t3-semibold text-primary-text">
              <T>Undo</T>
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss message`}
          onPress={() => setCleared(null)}
          hitSlop={8}
          className="size-6 items-center justify-center active:opacity-70"
        >
          <SymbolView name="xmark" size={13} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </View>
    );
  }

  const folds = count > SHOWN_AT_FIRST + 1;
  const shown = folds && !expanded ? comments.slice(0, SHOWN_AT_FIRST) : comments;
  const hidden = comments.slice(shown.length);

  const handleClear = () => {
    if (!canComment) return;
    if (remove(comments.map(({ id }) => id))) setCleared(comments);
  };

  return (
    <View className="overflow-hidden rounded-2xl border border-border bg-card">
      <View className="flex-row items-center gap-2 px-3.5 py-2">
        <View accessible={false} importantForAccessibility="no-hide-descendants">
          <SymbolView name="pin" size={14} tintColorClassName="accent-primary" />
        </View>
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 font-t3-semibold text-foreground"
        >
          {gt`${plural(
            { count },
            { one: part`${{ count }} comment ready`, other: part`${{ count }} comments ready` },
          )}`}
        </Text>
        {canComment ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt({ context: "verb, removes every waiting comment" })`Clear`}
            onPress={handleClear}
            hitSlop={8}
            className="px-1.5 py-0.5 active:opacity-70"
          >
            <Text textRole="caption" className="font-t3-medium text-foreground-muted">
              <T context="verb, removes every waiting comment">Clear</T>
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={{ borderTopWidth: StyleSheet.hairlineWidth }} className="border-border">
        {shown.map((comment, index) => (
          <WaitingComment key={comment.id} comment={comment} divider={index > 0} />
        ))}
      </View>

      {folds ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((current) => !current)}
          style={{ borderTopWidth: StyleSheet.hairlineWidth }}
          className="min-h-[36px] justify-center border-border px-3.5 py-1.5 active:bg-subtle/70"
        >
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {expanded ? <T>Show fewer</T> : <HiddenComments hidden={hidden} />}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function HiddenComments(props: { readonly hidden: ReadonlyArray<MailComment> }) {
  const gt = useGT();
  const count = props.hidden.length;
  const pictures = new Set(
    props.hidden.flatMap(({ seq, on }) =>
      on.what === "picture" ? [JSON.stringify([seq, on.file])] : [],
    ),
  ).size;
  return (
    <>
      {pictures > 1 && props.hidden.every(({ on }) => on.what === "picture")
        ? gt`+ ${{ count }} more on ${{ pictures }} pictures`
        : gt`+ ${{ count }} more`}
    </>
  );
}

function WaitingComment(props: { readonly comment: MailComment; readonly divider: boolean }) {
  const gt = useGT();
  const { remove, canComment } = useMailPins();
  const { comment, divider } = props;
  const openCardOrPicture = useOpenMailComment(comment);
  const place = useMailCommentPlaceName(comment);
  const textTarget = useWaitingTextComment(comment);
  const onOpen = openCardOrPicture ?? textTarget?.open ?? null;
  const about = openCardOrPicture !== null ? place : (textTarget?.label ?? place);
  const { id, text } = comment;
  const direction = textDirection(text);
  const aboutDirection = textDirection(about);

  const rowContent = (
    <View className="min-w-0 flex-1 flex-row items-baseline gap-2">
      <Text
        textRole="caption"
        numberOfLines={1}
        className="max-w-[48%] shrink-0 font-t3-medium text-foreground"
        style={aboutDirection ? { writingDirection: aboutDirection } : undefined}
      >
        {about}
      </Text>
      <Text
        textRole="caption"
        numberOfLines={1}
        className="min-w-0 flex-1 text-foreground-muted"
        style={direction ? { writingDirection: direction } : undefined}
      >
        {text}
      </Text>
    </View>
  );

  return (
    <View
      style={divider ? { borderTopWidth: StyleSheet.hairlineWidth } : undefined}
      className={
        divider
          ? "flex-row items-center gap-2 border-border px-3.5 py-2"
          : "flex-row items-center gap-2 px-3.5 py-2"
      }
    >
      {onOpen !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${about}: ${text}`}
          onPress={onOpen}
          className="min-h-[28px] min-w-0 flex-1 justify-center active:opacity-70"
        >
          {rowContent}
        </Pressable>
      ) : (
        <View className="min-h-[28px] min-w-0 flex-1 justify-center">{rowContent}</View>
      )}
      {canComment ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Remove comment on ${{ picture: about }}`}
          onPress={() => remove([id])}
          hitSlop={8}
          className="size-7 items-center justify-center rounded-full active:bg-subtle"
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-icon-muted" />
        </Pressable>
      ) : null}
    </View>
  );
}
