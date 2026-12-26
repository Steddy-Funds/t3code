import type { MailComment } from "@t3tools/contracts";
import { markdownProseDirection } from "@t3tools/shared/textDirection";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useOpenMailComment } from "./cards/MailCardsContext";
import { useMailCommentPlaceName } from "./MailPins";

const SHOWN_AT_FIRST = 4;

export function SentMailComments(props: { readonly comments: ReadonlyArray<MailComment> }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  if (props.comments.length === 0) return null;
  const folds = props.comments.length > SHOWN_AT_FIRST + 1;
  const shown = folds && !expanded ? props.comments.slice(0, SHOWN_AT_FIRST) : props.comments;

  return (
    <View accessibilityLabel={gt`Comments`} className="gap-1.5">
      {shown.map((comment) => (
        <SentComment key={comment.id} comment={comment} />
      ))}
      {folds ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((current) => !current)}
          hitSlop={6}
          className="self-start py-0.5 active:opacity-70"
        >
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {expanded ? (
              <T>Show fewer</T>
            ) : (
              gt`+ ${{ count: props.comments.length - shown.length }} more`
            )}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function SentComment(props: { readonly comment: MailComment }) {
  const { comment } = props;
  const openComment = useOpenMailComment(comment);
  const about = useMailCommentPlaceName(comment);
  const { text } = comment;
  const direction = markdownProseDirection(text);

  return (
    <View className="gap-0.5">
      {openComment !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={about}
          onPress={openComment}
          hitSlop={4}
          className="self-start active:opacity-70"
        >
          <Text
            textRole="caption"
            numberOfLines={1}
            className="font-t3-medium text-primary-text underline"
          >
            {about}
          </Text>
        </Pressable>
      ) : (
        <Text textRole="caption" numberOfLines={1} className="text-foreground-muted">
          {about}
        </Text>
      )}
      <Text
        selectable
        textRole="footnote"
        className="text-foreground"
        style={direction ? { writingDirection: direction } : undefined}
      >
        {text}
      </Text>
    </View>
  );
}
