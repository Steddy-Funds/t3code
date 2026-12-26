import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  THREAD_USAGE_READ_MAX_THREADS,
  THREAD_USAGE_STARTED_BY_MAX_THREADS,
  ThreadId,
  ThreadUsageRead,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ThreadUsageTool = Tool.make("t3_thread_usage", {
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
  description:
    "Read what threads used, in tokens and US dollars at API list price, running turns included. `tree` is the thread and everything under it on every linked machine, `thread` the thread alone, `largest` its dearest threads. `apps` is what apps spent on a thread's keys, a line for each key: for a run's own line, make it a key first (t3_app_key). `launched` (top-level threads it started on its own machine) and `uncounted` (threads on a machine that could not be read) are not in `tree`. Default: this thread. `since` counts only turns that ended after that time or still run.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    threadIds: Schema.optional(
      Schema.Array(ThreadId).check(Schema.isMaxLength(THREAD_USAGE_READ_MAX_THREADS)),
    ),
    since: Schema.optional(IsoDateTime),
    withinMs: Schema.optional(
      NonNegativeInt.annotate({ description: "Set by linked machines only." }),
    ),
    startedBy: Schema.optional(
      Schema.Struct({
        environmentId: EnvironmentId,
        threadIds: Schema.Array(ThreadId).check(
          Schema.isMaxLength(THREAD_USAGE_STARTED_BY_MAX_THREADS),
        ),
        launchers: Schema.optional(Schema.Array(ThreadId)),
      }).annotate({ description: "Set by linked machines only." }),
    ),
    keyHash: Schema.optional(
      Schema.String.annotate({ description: "Set by linked machines only." }),
    ),
  }),
  success: ThreadUsageRead,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const ThreadUsageToolkit = Toolkit.make(ThreadUsageTool);
