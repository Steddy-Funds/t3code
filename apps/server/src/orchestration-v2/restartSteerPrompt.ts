import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";

import { FireRoutingFeedReader } from "../fire/FireRecent.ts";
import { isSlashCommandMessage, messageTextForProvider } from "./ContextHandoffDelivery.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import { ReadPromptIdentity } from "./PromptIdentity.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { mergedTurnText } from "./QueuedRunOrder.ts";
import { isProviderCommand } from "./runOutput.ts";

type MergedUserMessage = Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    /** Queued agent messages that joined this run and go out with its opening message. */
    readonly mergedItems: ReadonlyArray<MergedUserMessage>;
    readonly reviewReplies: boolean;
    readonly manualResume: boolean;
    readonly session: ProviderAdapterSessionRuntime;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.session.supportsRestartSteerReceipts?.() === true &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
                ? [withMessageReferences(item, input.session, false)]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const readIdentity = yield* ReadPromptIdentity;
    const identity = yield* readIdentity([...carriedSteers, providerMessage, ...input.mergedItems]);
    const readFireFeed = yield* FireRoutingFeedReader;
    const fireFeed =
      providerMessage.fired &&
      providerMessage.createdBy === "user" &&
      !providerMessage.context?.editedByAgent
        ? yield* readFireFeed(providerMessage.threadId)
        : undefined;
    const renderPart = (part: Parameters<typeof messageTextForProvider>[0]) =>
      messageTextForProvider(part, {
        reviewReplies: input.reviewReplies,
        identity,
        ...(part === providerMessage && fireFeed && { fireFeed }),
      });
    const promptMessages = [...carriedSteers, providerMessage];
    const promptText = promptMessages
      .map((part, index) => {
        const text =
          part === providerMessage
            ? mergedTurnText([providerMessage, ...input.mergedItems].map(renderPart))
            : renderPart(part);
        return part.createdBy === "user" && promptMessages[index - 1]?.createdBy === "agent"
          ? `User message:\n${text}`
          : text;
      })
      .join("\n\n");
    const promptAttachments = [...promptMessages, ...input.mergedItems].flatMap(
      (part) => part.attachments,
    );
    return {
      promptText,
      promptAttachments,
      carriedSteerMessageIds: carriedSteers.map((steer) => steer.messageId),
    };
  },
);
