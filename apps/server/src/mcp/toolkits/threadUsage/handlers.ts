import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { KeyUse } from "../../../appKeys/KeyUse.ts";
import { ThreadUsageService } from "../../../usage/ThreadUsageService.ts";
import { fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { ThreadUsageToolkit } from "./tools.ts";

const usageFailed = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

export const layer = McpToolAccess.toLayer(
  ThreadUsageToolkit,
  Effect.gen(function* () {
    const usage = yield* ThreadUsageService;
    const keyUse = yield* KeyUse;
    return {
      t3_thread_usage: McpToolAccess.reads(({ threadIds, since, withinMs, keyHash, startedBy }) =>
        Effect.gen(function* () {
          const caller = yield* readCaller();
          const { scope } = caller;
          if (scope.client?.linked === true && threadIds?.length === 0 && keyHash) {
            const after = Option.getOrUndefined(DateTime.make(since ?? ""));
            if (after !== undefined)
              return { threads: [], onKeyUsd: yield* keyUse.here({ keyHash, since: after }) };
          }
          const isLinkedRead = scope.client?.linked === true && withinMs !== undefined;
          const askedBy = isLinkedRead ? startedBy : undefined;
          const own = scope.thread?.threadId;
          const wanted = threadIds?.length ? threadIds : own === undefined ? [] : [own];
          if (wanted.length === 0 && askedBy === undefined) {
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Pass threadIds: this client has no thread of its own.",
            });
          }
          const input = {
            threads: [...new Set(wanted)].map((threadId) => ({ threadId, since })),
            // An agent's client may fill in every optional field, so only a link's limit counts.
            withinMs: isLinkedRead ? withinMs : undefined,
            // Counting a tree goes on over this environment's own links. Work of a link below
            // full access gets the totals from there, never the names of threads there.
            ownNamesOnly: fencingLinkOrigin(caller) !== undefined,
          };
          if (askedBy !== undefined)
            return yield* usage
              .answerLink({ ...input, startedBy: { ...askedBy, since } })
              .pipe(Effect.mapError(usageFailed));
          const threads = yield* usage
            .readTrees({ ...input, treeOnly: true })
            .pipe(Effect.mapError(usageFailed));
          return {
            threads: threads.map(
              ({ counted, elsewhere: _, machines: __, roots: ___, missing, all: ____, ...entry }) =>
                isLinkedRead ? { ...entry, counted, missing } : entry,
            ),
          };
        }),
      ),
    };
  }),
);
