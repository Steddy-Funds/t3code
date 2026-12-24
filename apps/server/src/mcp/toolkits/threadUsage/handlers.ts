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
      t3_thread_usage: McpToolAccess.reads(({ threadIds, since, withinMs }) =>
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
          const input = { threadIds: [...new Set(wanted)], since, withinMs };
          const threads = yield* usage.readTrees(input).pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          );
          // Counting a tree goes on over this environment's own links. A link narrower than full
          // access gets the totals from there, never the names of threads on a third machine.
          return scope.client?.linked === true && scope.client.access !== "full-access"
            ? {
                threads: threads.map((thread) => ({
                  ...thread,
                  largest: thread.largest.filter(
                    (row) => row.environmentId === scope.environmentId,
                  ),
                })),
              }
            : { threads };
        }),
      ),
    };
  }),
);
