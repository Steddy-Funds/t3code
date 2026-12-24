import type { MessageId, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

/** The kinds of timeline item a steer that must not be lost can have. */
export const UNREAD_STEER_ITEM_TYPES = ["user_message", "notification"] as const;

/**
 * Whether the provider has yet to report that the agent read this steer. Of the automatic
 * messages only TalkTo's count: nobody sends them again. The "unread-steers" recovery query in
 * ProjectionStore says the same in SQL.
 */
export const isUnreadSteer = (item: OrchestrationV2TurnItem) =>
  item.status === "pending" &&
  (item.type === "user_message"
    ? item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"
    : item.type === "notification" && item.source.kind === "talkto");

/** Whether a message is the one behind a steer's item. An automatic message's item only has its id. */
export const isSteerItemOf = (item: OrchestrationV2TurnItem, messageId: MessageId) =>
  item.type === "user_message"
    ? item.messageId === messageId
    : item.type === "notification" &&
      item.source.kind === "talkto" &&
      item.id === IdAllocator.derive.userTurnItem({ messageId });

/** Told to the user after Stop. Never the message's text: another agent wrote it. */
export const UNREAD_TALKTO_NOTICE = {
  title: "Message delivery not confirmed",
  message:
    "The agent did not confirm reading a TalkTo message before Stop. It may not have been delivered.",
};
