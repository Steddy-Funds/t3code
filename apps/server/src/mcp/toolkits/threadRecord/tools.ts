import {
  OrchestratorMcpFailure,
  ThreadRecordHistoryInput,
  ThreadRecordHistoryResult,
  ThreadRecordListInput,
  ThreadRecordListResult,
  ThreadRecordNoteInput,
  ThreadRecordNoteResult,
  ThreadRecordReadInput,
  ThreadRecordReadResult,
} from "@t3tools/contracts";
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
    "Read a thread's artifacts: its notes, and its record of what the user asked for there, what is built, put off or not started, and what they decided. T3 writes it. Default: this thread's, or its parent's in a child. A fork's earlier asks are in the `parents` it lists. `note` reads one of its notes, and `path` is then that note's file. Link the user to `path` when there is one.",
  parameters: ThreadRecordReadInput,
  success: ThreadRecordReadResult,
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const ThreadRecordListTool = Tool.make("t3_record_list", {
  ...shared,
  description:
    "Find other threads' artifacts (records and saved designs), last changed first, deleted threads (`deletedAt`) included. `matchedNotes` are for `t3_record_read`. Needs full access.",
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
    "Save a note or a design file as an artifact of this thread, beside its record, so it outlives your context and this machine. A file: `path`, never its text typed out. Save it again when it changes. No secrets or customer data. Earlier versions stay readable, so never save such text to delete it later. T3 keeps the asks and decisions itself.",
  parameters: ThreadRecordNoteInput,
  success: ThreadRecordNoteResult,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadRecordToolkit = Toolkit.make(
  ThreadRecordReadTool,
  ThreadRecordHistoryTool,
  ThreadRecordListTool,
  ThreadRecordNoteTool,
);
