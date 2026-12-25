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
    "A thread's budget: a due date, an amount in US dollars at API list price that its agents share, or both. Most work has none: never set or offer one unasked. The user named the date or the amount: `set` it, and say in your reply what you set, with the time as `dueAt` has it. You worked it out yourself (such as a share of a plan): ask in words with quick actions (`t3_quick_actions`), and `set` it only after their answer. `go_on` moves the stop of a budget that ran out. `read`: used and left, by agent and app. `threadId`: an agent under you, whose budget you may raise within yours. Your own goes up only on the user's word, and never if another agent started this thread. Not the gateway's limits (`t3_gateway_budget`).",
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
          "A time as the user said it: '18:00', '6pm', '2026-01-31T18:00'. T3 reads it on the user's clock, which isn't yours: add no offset and don't convert it. They named a zone: add its IANA name, '18:00 Europe/London'. Or a span from now, '3 hours'. Left out of `set`, it stays as it was. With no amount, the work stops then.",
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
