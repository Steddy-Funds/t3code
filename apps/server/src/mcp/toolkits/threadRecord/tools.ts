import {
  OrchestratorMcpFailure,
  ThreadRecordHistoryInput,
  ThreadRecordHistoryResult,
  ThreadRecordListInput,
  ThreadRecordListResult,
  ThreadRecordNoteInput,
  ThreadRecordReadInput,
  ThreadRecordReadResult,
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

const ThreadRecordReadTool = Tool.make("t3_record_read", {
  ...shared,
  description:
    "Read a thread's record: what the user asked for there, what is built, put off or not started, and what they decided. T3 writes it. Default: this thread's, or its parent's in a child. A fork's earlier asks are in the `parents` it lists. `note` reads one of its notes. Link the user to `path`.",
  parameters: ThreadRecordReadInput,
  success: ThreadRecordReadResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadRecordListTool = Tool.make("t3_record_list", {
  ...shared,
  description:
    "Find other threads' records, last changed first, to learn what the user asked for or decided elsewhere, deleted threads (`deletedAt`) included. Needs full access.",
  parameters: ThreadRecordListInput,
  success: ThreadRecordListResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadRecordHistoryTool = Tool.make("t3_record_history", {
  ...shared,
  description:
    "See how a thread's record and notes changed, newest first, or read one as it was in an earlier `version`. Nothing leaves this history: deleted notes and overwritten text are still in it. Same access as `t3_record_read`.",
  parameters: ThreadRecordHistoryInput,
  success: ThreadRecordHistoryResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadRecordNoteTool = Tool.make("t3_record_note", {
  ...shared,
  description:
    "Save a working note beside this thread's record, such as a design or a checklist, so it outlives your context and this machine. No secrets or customer data. Earlier versions stay readable, so never save such text to delete it later. T3 keeps the asks and decisions itself.",
  parameters: ThreadRecordNoteInput,
  success: Schema.Struct({ notes: Schema.Array(Schema.String) }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadRecordToolkit = Toolkit.make(
  ThreadRecordReadTool,
  ThreadRecordHistoryTool,
  ThreadRecordListTool,
  ThreadRecordNoteTool,
);
