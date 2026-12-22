import type {
  ComputeBindingStatus,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { latestExecutedRun, stoppedSandboxStart } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Struct from "effect/Struct";

import { ComputeService } from "../compute/ComputeService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { WORKSPACE_PREPARATION_INPUT, workspacePreparationItem } from "./WorkspacePreparation.ts";

/** Goes out with the message of a thread that starts from an earlier run, and is not stored. */
export const FROM_RUN_NOTE =
  "(This thread starts from an earlier run. Its files, with uncommitted changes, and its skills are as they were then, except files T3 Code doesn't save, such as .env and ignored ones. Permissions, the user's own instructions, the agent's version, installed packages and the web are as they are now.)";

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "providerTurns" | "turnItems"
>;
type Driver = Parameters<typeof workspacePreparationItem>[0]["driver"];

/** Its own start was settled already: it has its sandbox, or a person chose this machine. */
const isPrepared = ({ turnItems }: Projection, run: OrchestrationV2Run) =>
  turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.type === "command_execution" &&
      item.input === WORKSPACE_PREPARATION_INPUT,
  );

/** A turn that needs a sandbox first goes back to waiting for one, whoever sent its message. */
export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const compute = yield* ComputeService;

  /** The message sent with the files names the run they are from, and no other does. */
  const moveFromRun = Effect.fn("SandboxTurnStart.moveFromRun")(function* (
    projection: Projection,
    run: OrchestrationV2Run,
    preparation: NonNullable<OrchestrationV2Run["workspacePreparation"]>,
  ) {
    if (preparation.type !== "root" || !preparation.fromRun) return [];
    const { fromRun } = preparation;
    // A Resume sends the message that never got to the agent, not one of its own.
    const { userMessageId } = unsentManualContinuationSource(run, projection) ?? run;
    const { turnItems } = yield* projectionStore.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemTypes: ["user_message"],
    });
    return turnItems.flatMap((item): OrchestrationV2TurnItem[] =>
      item.type !== "user_message" || (item.messageId === userMessageId) === !!item.fromRun
        ? []
        : [item.fromRun ? Struct.omit(item, ["fromRun"]) : { ...item, fromRun }],
    );
  });

  const wait = Effect.fn("SandboxTurnStart.wait")(function* (
    projection: Projection,
    run: OrchestrationV2Run,
    driver: Driver,
    change: Pick<OrchestrationV2Run, "workspacePreparation" | "continuesSandbox">,
    moved: ReadonlyArray<OrchestrationV2TurnItem> = [],
  ) {
    const { id: runId, threadId, activeAttemptId, rootNodeId } = run;
    if (!activeAttemptId || !rootNodeId) return false;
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
          payload: { ...run, ...change, status: "preparing", place: "sandbox" },
        }),
        ...(yield* Effect.forEach(moved, (item) =>
          Effect.map(
            event({ type: "turn-item.updated", payload: { ...item, updatedAt: now } }),
            (updated) =>
              ({
                ...updated,
                runId: item.runId,
                nodeId: item.nodeId,
              }) as OrchestrationV2DomainEvent,
          ),
        )),
      ],
    });
    if (committed) yield* setupTracker.requestSandbox({ threadId, runId });
    return true;
  });

  return {
    /** For the first message after a person stopped the thread's sandbox while it was made. */
    waitForSandbox: Effect.fn("SandboxTurnStart.waitForSandbox")(function* (
      projection: Projection,
      run: OrchestrationV2Run,
      bound: boolean,
      driver: Driver,
    ) {
      if (bound || isPrepared(projection, run)) return false;
      const earlier = latestExecutedRun(projection.runs.filter(({ id }) => id !== run.id));
      // Once its sandbox had ended and no binding is left, a person took the thread back here.
      if (!earlier?.workspacePreparation || earlier.continuesSandbox) return false;
      if (!stoppedSandboxStart(earlier)) return false;
      const { workspacePreparation } = earlier;
      const moved = yield* moveFromRun(projection, run, workspacePreparation);
      return yield* wait(projection, run, driver, { workspacePreparation }, moved);
    }),
    /** For a turn that found its sandbox ended. One that was cut off does not begin again itself. */
    waitForNext: Effect.fn("SandboxTurnStart.waitForNext")(function* (
      projection: Projection,
      run: OrchestrationV2Run,
      driver: Driver,
    ) {
      if (run.restartContinuationOfRunId || isPrepared(projection, run)) return false;
      const { id: threadId, worktreePath, branch } = projection.thread;
      const { continues, cannotContinue } = yield* compute
        .binding({ kind: "thread", threadId }, { threadId })
        .pipe(Effect.orElseSucceed((): Partial<ComputeBindingStatus> => ({})));
      if (!continues && !cannotContinue) return false;
      return yield* wait(projection, run, driver, {
        continuesSandbox: true,
        // Where the turn runs if a person gives the sandbox up for this machine.
        workspacePreparation: worktreePath
          ? { type: "existing_worktree", worktreePath, ...(branch && { branch }) }
          : { type: "root" },
      });
    }),
  };
});
