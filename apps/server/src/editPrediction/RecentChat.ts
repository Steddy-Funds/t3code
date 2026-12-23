import type { MessageId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

export interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** A thread's last user and assistant texts, oldest first. Tool output never comes along. */
export class RecentChat extends Context.Service<
  RecentChat,
  {
    readonly recent: (
      threadId: ThreadId,
      count: number,
    ) => Effect.Effect<ReadonlyArray<ChatMessage>>;
  }
>()("t3/editPrediction/RecentChat") {}

// Enough rows to hold `count` messages between a run's tool calls; the window is the projection's own cap.
const ROWS_PER_MESSAGE = 15;

export const layer = Layer.effect(
  RecentChat,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const recent = Effect.fn("RecentChat.recent")(
      function* (threadId: ThreadId, count: number) {
        const snapshot = yield* threads.getThreadSnapshotWindow(threadId, {
          rowLimit: count * ROWS_PER_MESSAGE,
          userTurnLimit: count,
        });
        const picked: Array<{
          readonly role: ChatMessage["role"];
          readonly text: string;
          readonly messageId: MessageId;
          readonly omitted: boolean;
        }> = [];
        for (const { item } of snapshot.projection.visibleTurnItems) {
          if (item.type === "user_message") {
            picked.push({
              role: "user",
              text: item.text,
              messageId: item.messageId,
              omitted: item.textOmitted === true,
            });
          } else if (
            item.type === "assistant_message" &&
            !item.streaming &&
            item.delivery !== "async"
          ) {
            picked.push({
              role: "assistant",
              text: item.text,
              messageId: item.messageId,
              omitted: item.textOmitted === true,
            });
          }
        }
        const last = picked.slice(-count);
        const omitted = last
          .filter((message) => message.omitted)
          .map((message) => message.messageId);
        const bodies =
          omitted.length === 0 ? new Map() : yield* threads.getMessagesById(threadId, omitted);
        return last.flatMap(({ role, text, messageId, omitted: wasOmitted }) => {
          const body = wasOmitted ? (bodies.get(messageId)?.text ?? "") : text;
          return body.trim() === "" ? [] : [{ role, text: body }];
        });
      },
      Effect.orElseSucceed((): ReadonlyArray<ChatMessage> => []),
    );
    return RecentChat.of({ recent });
  }),
);
