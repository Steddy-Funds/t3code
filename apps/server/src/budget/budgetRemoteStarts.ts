import {
  isStoppedByBudget,
  type OrchestrationV2ThreadPause,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadReadResult,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { startRefusedText } from "./budgetStarts.ts";

const startsThread = (toolName: string, { action }: { readonly action?: unknown }) =>
  toolName === "t3_thread_launch" || (toolName === "t3_thread_transfer" && action === "fork");

export const refuseStartWhileStopped = Effect.fn("budget.refuseStartWhileStopped")(function* <R>(
  caller: {
    readonly title: string;
    readonly pause?: OrchestrationV2ThreadPause | null | undefined;
  },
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
  if (!isStoppedByBudget(caller)) return;
  const opensThread =
    toolName === "t3_thread_send" &&
    typeof args.threadId === "string" &&
    (yield* readThere(ThreadId.make(args.threadId))).recentRuns.length === 0;
  if (!opensThread && !startsThread(toolName, args)) return;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: startRefusedText(caller),
  });
});
