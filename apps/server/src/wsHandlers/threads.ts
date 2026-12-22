import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSnoozeLog from "../orchestration-v2/ThreadSnoozeLog.ts";
import { handlerGroup } from "./handlerGroup.ts";

type ThreadMethod =
  | typeof WS_METHODS.threadsSnoozeLog
  | typeof WS_METHODS.threadsRecordSnooze
  | typeof ORCHESTRATION_V2_WS_METHODS.getThreadOpeningPrompt
  | typeof ORCHESTRATION_V2_WS_METHODS.getTurnDiffFileContents;

/** Snooze history, the opening prompt a thread preview shows, and the files behind a turn's diff. */
export const threadHandlers = Effect.gen(function* () {
  const snoozeLog = yield* ThreadSnoozeLog.ThreadSnoozeLog;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const checkpointDiffQuery = yield* CheckpointDiffQuery.CheckpointDiffQuery;

  return handlerGroup<ThreadMethod>()({
    [WS_METHODS.threadsSnoozeLog]: (input) =>
      snoozeLog.list(input).pipe(Effect.map((entries) => ({ entries }))),
    [WS_METHODS.threadsRecordSnooze]: (input) => snoozeLog.record(input),
    [ORCHESTRATION_V2_WS_METHODS.getThreadOpeningPrompt]: (input) =>
      threadManagement.getThreadOpeningPrompt(input.threadId).pipe(
        Effect.map((text) => ({ text })),
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetShellSnapshotError({
              message: "Failed to load the thread's opening prompt",
              cause,
            }),
        ),
      ),
    [ORCHESTRATION_V2_WS_METHODS.getTurnDiffFileContents]: (input) =>
      checkpointDiffQuery
        .getTurnDiffFileContents(input)
        .pipe(Effect.mapError(CheckpointDiffQuery.turnDiffFileContentsRpcError)),
  });
});
