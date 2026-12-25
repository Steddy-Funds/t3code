import {
  IsoCalendarDate,
  NonNegativeScore,
  OrchestratorMcpFailure,
  ProgressCheckpointId,
  ProgressCheckpointInput,
  ProgressStatus,
  RoadmapInitiativeId,
  RoadmapInitiativeStatus,
  RoadmapInitiativeSummary,
  ThreadId,
  ThreadProgressRollup,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

const ThreadProgressUpdateTool = Tool.make("t3_thread_progress_update", {
  ...shared,
  description:
    "Self-report or update a thread's complexity score, progress checkpoints, status, or schedule dates. Defaults to the calling thread when `threadId` is omitted. Parent threads and shared roadmap initiatives automatically aggregate managed thread scores upward.",
  parameters: Schema.Struct({
    threadId: Schema.optionalKey(ThreadId),
    managed: Schema.optionalKey(Schema.Boolean),
    pointsTotal: Schema.optionalKey(NonNegativeScore),
    pointsCompleted: Schema.optionalKey(NonNegativeScore),
    scoreLabel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    status: Schema.optionalKey(ProgressStatus),
    checkpoints: Schema.optionalKey(Schema.Array(ProgressCheckpointInput)),
    toggleCheckpointId: Schema.optionalKey(ProgressCheckpointId),
    toggleCheckpointDone: Schema.optionalKey(Schema.Boolean),
    startDate: Schema.optionalKey(Schema.NullOr(IsoCalendarDate)),
    targetDate: Schema.optionalKey(Schema.NullOr(IsoCalendarDate)),
  }),
  success: ThreadProgressRollup,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ThreadProgressGetTool = Tool.make("t3_thread_progress_get", {
  ...shared,
  description:
    "Read a thread's own complexity score and its live aggregated rollup across all descendant threads, plus any shared roadmap initiatives it belongs to. Defaults to the calling thread when `threadId` is omitted.",
  parameters: Schema.Struct({
    threadId: Schema.optionalKey(ThreadId),
  }),
  success: Schema.Struct({
    progress: Schema.NullOr(ThreadProgressRollup),
    initiatives: Schema.Array(RoadmapInitiativeSummary),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const RoadmapManageTool = Tool.make("t3_roadmap_manage", {
  ...shared,
  description:
    "List, create, update, delete, or register/unregister root threads on shared human-level roadmap initiatives. An initiative aggregates complexity scores and checkpoints across all registered threads and their descendant trees without double-counting.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      "list",
      "get",
      "create",
      "update",
      "delete",
      "register_threads",
      "unregister_threads",
    ]),
    initiativeId: Schema.optionalKey(RoadmapInitiativeId),
    title: Schema.optionalKey(TrimmedNonEmptyString),
    description: Schema.optionalKey(Schema.NullOr(Schema.String)),
    startDate: Schema.optionalKey(IsoCalendarDate),
    targetDate: Schema.optionalKey(IsoCalendarDate),
    status: Schema.optionalKey(RoadmapInitiativeStatus),
    scoreLabel: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
    threadIds: Schema.optionalKey(Schema.Array(ThreadId)),
  }),
  success: Schema.Struct({
    initiative: Schema.optionalKey(Schema.NullOr(RoadmapInitiativeSummary)),
    initiatives: Schema.optionalKey(Schema.Array(RoadmapInitiativeSummary)),
    deleted: Schema.optionalKey(Schema.Boolean),
  }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const RoadmapToolkit = Toolkit.make(
  ThreadProgressUpdateTool,
  ThreadProgressGetTool,
  RoadmapManageTool,
);
