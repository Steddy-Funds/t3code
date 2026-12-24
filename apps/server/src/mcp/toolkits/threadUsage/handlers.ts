import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ThreadUsageService } from "../../../usage/ThreadUsageService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ThreadUsageToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(
  ThreadUsageToolkit,
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService;
    return {
      t3_thread_usage: McpToolAccess.reads(({ threadIds, since }) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const own = scope.thread?.threadId;
          const wanted = threadIds?.length ? threadIds : own === undefined ? [] : [own];
          if (wanted.length === 0) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass threadIds: this client has no thread of its own.",
            });
          }
          const threads = yield* usage.readTrees({ threadIds: [...new Set(wanted)], since }).pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );
          return { threads };
        }),
      ),
    };
  }),
);
