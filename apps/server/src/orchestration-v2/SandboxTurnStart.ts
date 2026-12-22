import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestExecutedRun, stoppedSandboxStart } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as EventSink from "./EventSink.ts";
import { WORKSPACE_PREPARATION_INPUT, workspacePreparationItem } from "./WorkspacePreparation.ts";

type Projection = Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "turnItems">;

/** A turn that needs a sandbox first goes back to waiting for one, whoever sent its message. */
export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;

  /** What the sandbox is made from, or null where the turn starts now. */
  const preparationFor = (projection: Projection, run: OrchestrationV2Run, bound: boolean) => {
    // Its own start was settled already: it has its sandbox, or a person chose this machine.
    const prepared = projection.turnItems.some(
      (item) =>
        item.runId === run.id &&
        item.type === "command_execution" &&
        item.input === WORKSPACE_PREPARATION_INPUT,
    );
    if (bound || prepared) return null;
    const earlier = latestExecutedRun(projection.runs.filter(({ id }) => id !== run.id));
    return earlier && stoppedSandboxStart(earlier) ? (earlier.workspacePreparation ?? null) : null;
  };

  return Effect.fn("SandboxTurnStart.waitForSandbox")(function* (
    projection: Projection,
    run: OrchestrationV2Run,
    bound: boolean,
    driver: Parameters<typeof workspacePreparationItem>[0]["driver"],
  ) {
    const workspacePreparation = preparationFor(projection, run, bound);
    const { id: runId, threadId, activeAttemptId, rootNodeId } = run;
    if (!workspacePreparation || !activeAttemptId || !rootNodeId) return false;
    const now = yield* DateTime.now;
    const event = Effect.fnUntraced(function* (
      change: Pick<
        Extract<OrchestrationV2DomainEvent, { type: "run.updated" | "turn-item.updated" }>,
        "type" | "payload"
      >,
    ) {
      return {
        ...change,
        id: yield* ids.allocate.event({ threadId }),
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent;
    });
    const ordinal = Math.max(0, ...projection.turnItems.map((item) => item.ordinal)) + 1;
    const { committed } = yield* eventSink.writeIfRunCurrent({
      threadId,
      runId,
      activeAttemptId,
      expectedStatus: "starting",
      events: [
        yield* event({
          type: "turn-item.updated",
          payload: workspacePreparationItem({ driver, run, ordinal, now }),
        }),
        yield* event({
          type: "run.updated",
          payload: { ...run, status: "preparing", place: "sandbox", workspacePreparation },
        }),
      ],
    });
    if (committed) yield* setupTracker.requestSandbox({ threadId, runId });
    return true;
  });
});
