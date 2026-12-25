import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const MAX_ACTIONS = 4;
const MAX_LABEL_LENGTH = 60;
const MAX_SAYS_LENGTH = 1_000;

const QuickActionsTool = Tool.make("t3_quick_actions", {
  description:
    'Offer the user one-click replies above the composer when this turn ends on a question or decision of theirs, such as "Merge it" and "Not yet". Still ask it in your reply. A click sends that reply as the user\'s message; only they can click. A new call replaces the offer, and it goes away once they write or another turn starts. Not for replies that need the user\'s own words, and not on a turn that just reports work.',
  parameters: Schema.Struct({
    actions: Schema.Array(
      Schema.Struct({
        label: Schema.String.check(
          Schema.isMinLength(1),
          Schema.isMaxLength(MAX_LABEL_LENGTH),
        ).annotate({
          description:
            "The button, a few words. Only this counts as what the user agreed to, so name the amount, target or risk in it.",
        }),
        says: Schema.optional(
          Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SAYS_LENGTH)).annotate({
            description: "The message it sends. Default: the label.",
          }),
        ),
      }),
    )
      .check(Schema.isMaxLength(MAX_ACTIONS))
      .annotate({ description: "The likeliest first. Empty takes the offer back." }),
  }),
  success: Schema.Struct({ offered: Schema.Finite }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Offer quick actions")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const QuickActionsToolkit = Toolkit.make(QuickActionsTool);
