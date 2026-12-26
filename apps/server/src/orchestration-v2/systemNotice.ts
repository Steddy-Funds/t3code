import {
  CommandId,
  type OrchestrationV2Run,
  type ThreadBudgetNotice,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as EventSink from "./EventSink.ts";

/**
 * Writes a line from T3 Code into a thread's timeline, on one of its runs. It starts nothing, and
 * the same `signal` on the same run updates the line it wrote before.
 */
export const writeSystemNotice = Effect.fn("writeSystemNotice")(function* (input: {
  readonly threadId: ThreadId;
  readonly run: OrchestrationV2Run;
  readonly signal: string;
  readonly title: string;
  readonly message: string;
  readonly mcpSignIn?: { readonly server: string; readonly requested?: true };
  readonly level?: "info" | "warning" | "error";
  readonly budget?: ThreadBudgetNotice;
}) {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { threadId, run, signal } = input;
  const now = yield* DateTime.now;
  const commandId = CommandId.make(`command:notice:${run.id}:${signal}`);
  yield* eventSink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId, commandId }),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: ids.derive.runSignalTurnItem({ runId: run.id, signal }),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: run.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          // EventSink allocates the real position.
          ordinal: 0,
          status: "completed",
          title: input.title,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "system_notice",
          message: input.message,
          ...(input.mcpSignIn === undefined ? {} : { mcpSignIn: input.mcpSignIn }),
          ...(input.level === undefined ? {} : { level: input.level }),
          ...(input.budget === undefined ? {} : { budget: input.budget }),
        },
      },
    ],
  });
});
