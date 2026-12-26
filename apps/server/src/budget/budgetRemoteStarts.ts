import {
  isStoppedByBudget,
  type OrchestrationV2ThreadPause,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
  pauseOf,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { startRefusal } from "../orchestration-v2/ThreadPause.ts";

export const refuseStartWhileStopped = Effect.fn("budget.refuseStartWhileStopped")(function* <R>(
  caller: { readonly pause?: OrchestrationV2ThreadPause | null | undefined },
  toolName: string,
  args: { readonly action?: unknown; readonly threadId?: unknown },
  readThere: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<OrchestratorMcpThreadReadResult, "recentRuns">,
    OrchestratorMcpFailure,
    R
  >,
) {
  const pause = pauseOf(caller);
  if (pause === null || !isStoppedByBudget(caller)) return;
  const forks = toolName === "t3_thread_transfer" && args.action === "fork";
  const opensThread =
    toolName === "t3_thread_send" &&
    typeof args.threadId === "string" &&
    (yield* readThere(ThreadId.make(args.threadId))).recentRuns.length === 0;
  if (!opensThread && !forks) return;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: startRefusal(pause),
  });
});
