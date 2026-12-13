import {
  type ReviewNote,
  reviewNoteRangeLabel,
  type ReviewReply,
} from "@t3tools/shared/reviewNote";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

/** A note an agent left on lines it changed. Plain text: an agent's markup is never rendered. */
export function ReviewNoteCard(props: { readonly note: ReviewNote }) {
  const { note } = props;
  return (
    <View className="mb-3 gap-1.5 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center gap-2">
        <Text
          textRole="caption"
          className="shrink font-mono"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {note.path}
        </Text>
        <Text textRole="caption" className="text-foreground-muted">
          {reviewNoteRangeLabel(note)}
        </Text>
      </View>
      <Text textRole="footnote" selectable>
        {note.note}
      </Text>
      {note.question ? (
        <Text textRole="footnote" className="font-medium" selectable>
          {note.question}
        </Text>
      ) : null}
    </View>
  );
}

/** The agent's answer to a review comment or an image pin the user sent, under a quote of it. */
export function ReviewReplyCard(props: { readonly reply: ReviewReply }) {
  const { comment } = props.reply;
  const where = comment.image
    ? { name: comment.image.name, label: `pin ${comment.image.pin}` }
    : { name: comment.filePath, label: comment.rangeLabel };
  return (
    <View className="mb-3 gap-1.5 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center gap-2">
        <Text
          textRole="caption"
          className="shrink font-mono"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {where.name}
        </Text>
        <Text textRole="caption" className="text-foreground-muted">
          {where.label}
        </Text>
      </View>
      {comment.text ? (
        <Text textRole="caption" className="text-foreground-muted" numberOfLines={2} selectable>
          {comment.text}
        </Text>
      ) : null}
      <Text textRole="footnote" selectable>
        {props.reply.reply}
      </Text>
    </View>
  );
}
