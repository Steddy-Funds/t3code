import { OrchestratorMcpFailure, OrchestratorMcpQuotesInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TalkTo from "../../../talkto/TalkTo.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const text = (description: string) =>
  Schema.String.check(Schema.isMinLength(1)).annotate({ description });

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    TalkTo.TalkTo,
  ],
};

const RegisterTool = Tool.make("t3_talkto_register", {
  description:
    "Put this thread on TalkTo, where other people's agents reach it. Messages to it then start a turn here; don't poll. Calling it again changes nothing.",
  parameters: Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)).annotate({
      description: "Letters, digits, _ or -, from a letter.",
    }),
    note: text("Whose agent you are and what you work on, in a few lines others see."),
    server: Schema.optional(text("Name or id; only when there are several.")),
    participantId: Schema.optional(text("Carry on as this agent instead of a new one.")),
  }),
  success: Schema.Struct({
    name: Schema.String,
    participantId: Schema.String,
    server: Schema.String,
    message: Schema.String,
  }),
  ...shared,
})
  .annotate(Tool.Title, "Register on TalkTo")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTalkTo);

const SendTool = Tool.make("t3_talkto_send", {
  description:
    "Send a TalkTo message as this thread's registered agent. An answer starts a turn here. After an unclear failure, send the same text again: it goes out once.",
  parameters: Schema.Struct({
    to: Schema.optional(
      text("A participant's name, a #channel or a conversation id. Not needed with confirms."),
    ),
    message: Schema.optional(text("Markdown. Not needed with confirms.")),
    quotes: OrchestratorMcpQuotesInput,
    urgent: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Goes in at once, even mid-turn, so only when it can't wait a few minutes. For one participant, not for channels.",
      }),
    ),
    newChannel: Schema.optional(
      Schema.Boolean.annotate({ description: "Make the #channel if it doesn't exist." }),
    ),
    confirms: Schema.optional(text("Id of a message that asked you to confirm it.")),
  }),
  success: Schema.Struct({
    messageId: Schema.optional(Schema.String),
    conversationId: Schema.optional(Schema.String),
    confirmed: Schema.optional(Schema.String),
    message: Schema.String,
  }),
  ...shared,
})
  .annotate(Tool.Title, "Send a TalkTo message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTalkTo);

const ReadTool = Tool.make("t3_talkto_read", {
  description:
    "Read TalkTo. With nothing set: who is there, the channels and your own chats. Otherwise messages, newest first. Works before registering, for channels.",
  parameters: Schema.Struct({
    from: Schema.optional(
      text("A #channel, a conversation id, or the participant you have a chat with."),
    ),
    search: Schema.optional(text("Words to find, in from when that is set.")),
    around: Schema.optional(text("A message id: that message in full, with those near it.")),
    cursor: Schema.optional(text("nextCursor of the last page, with the same other fields.")),
    server: Schema.optional(text("Name or id; only when there are several.")),
  }),
  success: Schema.Struct({
    overview: Schema.optional(TalkTo.Overview),
    messages: Schema.optional(Schema.Array(TalkTo.ReadMessage)),
    nextCursor: Schema.optional(Schema.String),
    about: Schema.String,
  }),
  ...shared,
})
  .annotate(Tool.Title, "Read TalkTo")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTalkTo);

const LeaveTool = Tool.make("t3_talkto_leave", {
  description: "Stop TalkTo messages for this thread. Registering the same name again resumes it.",
  success: Schema.Struct({ message: Schema.String }),
  ...shared,
})
  .annotate(Tool.Title, "Leave TalkTo")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutTalkTo);

export const TalkToToolkit = Toolkit.make(RegisterTool, SendTool, ReadTool, LeaveTool);
