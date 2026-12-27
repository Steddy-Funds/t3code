import {
  OrchestratorMcpBudgetUsd,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ThreadBudgetAgent,
  ThreadBudgetRead,
  ThreadBudgetReading,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const reading = Schema.NullOr(
  Schema.Struct({
    ...ThreadBudgetReading.fields,
    startedAt: Schema.String,
    dueAt: Schema.NullOr(Schema.String),
    stopAt: Schema.NullOr(Schema.String),
  }),
);

export const ThreadBudgetAnswer = Schema.Struct({
  ...ThreadBudgetRead.fields,
  budget: reading,
  nearestAbove: reading,
  agents: Schema.Array(
    Schema.Struct({ ...ThreadBudgetAgent.fields, dueAt: Schema.NullOr(Schema.String) }),
  ),
  now: Schema.String,
});
export type ThreadBudgetAnswer = typeof ThreadBudgetAnswer.Type;

const ThreadBudgetTool = Tool.make("t3_thread_budget", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Due date, shared USD at API list price, or both. `set` the date or amount the user gave. An execution plan can also supply an internal deadline. Otherwise never set or offer a budget unasked. Report what you set with the exact `dueAt` when present. For a USD amount you worked out, ask with `t3_quick_actions` first and wait for approval. `go_on` extends an exhausted budget. `read` shows used and left by agent and app. With `threadId` you may raise a child's budget within yours. Raise your own only on the user's word, never if another agent started you. For gateway limits use `t3_gateway_budget`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    action: Schema.Literals(["read", "set", "go_on"]),
    threadId: Schema.optional(ThreadId.annotate({ description: "Default: this thread." })),
    usd: Schema.optional(
      OrchestratorMcpBudgetUsd.annotate({
        description: "The total, not what to add. Left out of `set`, it stays as it was.",
      }),
    ),
    due: Schema.optional(
      Schema.String.annotate({
        description:
          "User or execution plan deadline, never later than the parent's if set. Use the user's clock ('18:00', '6pm', '2026-01-31T18:00') without conversion or offset. Append any named zone ('18:00 Europe/London'). Or a span ('3 hours'). Omit to keep. Without USD, work stops then.",
      }),
    ),
    remove: Schema.optional(
      Schema.Array(Schema.Literals(["usd", "due"])).annotate({
        description:
          "set: what to take off. 'Burn until the reset' is `due` with `usd` removed. Both: no budget.",
      }),
    ),
    hard: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "set: true only if the user wants it to stop at exactly the amount and the date, whatever happens. Otherwise the work stops a little over the amount (`stopUsd`).",
      }),
    ),
  }),
  success: ThreadBudgetAnswer,
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false);

export const ThreadBudgetToolkit = Toolkit.make(ThreadBudgetTool);
export type ThreadBudgetToolInput = Tool.Parameters<typeof ThreadBudgetTool>;
