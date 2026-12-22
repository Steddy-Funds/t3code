import type {
  ComputeBindingStatus,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestExecutedRun, stoppedSandboxStart } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ComputeService } from "../compute/ComputeService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as EventSink from "./EventSink.ts";
import { WORKSPACE_PREPARATION_INPUT, workspacePreparationItem } from "./WorkspacePreparation.ts";

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "turnItems"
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
  const ids = yield* IdAllocator.IdAllocatorV2;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const compute = yield* ComputeService;

  const wait = Effect.fn("SandboxTurnStart.wait")(function* (
    projection: Projection,
    run: OrchestrationV2Run,
    driver: Driver,
    change: Pick<OrchestrationV2Run, "workspacePreparation" | "continuesSandbox">,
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
      ],
    });
    if (committed) yield* setupTracker.requestSandbox({ threadId, runId });
    return true;
  });

  /** Where the turn runs if a person gives the sandbox up for this machine. */
  const onMachine = ({ worktreePath, branch }: Projection["thread"]) =>
    worktreePath
      ? { type: "existing_worktree" as const, worktreePath, ...(branch && { branch }) }
      : { type: "root" as const };

  return {
    /**
     * For the first message after a person stopped the thread's sandbox while it was made, and for
     * a thread that goes back to one from the machine.
     */
    waitForSandbox: Effect.fn("SandboxTurnStart.waitForSandbox")(function* (
      projection: Projection,
      run: OrchestrationV2Run,
      bound: boolean,
      driver: Driver,
    ) {
      if (bound || isPrepared(projection, run)) return false;
      if (yield* compute.returning(run.threadId))
        return yield* wait(projection, run, driver, {
          workspacePreparation: onMachine(projection.thread),
        });
      const earlier = latestExecutedRun(projection.runs.filter(({ id }) => id !== run.id));
      // Once its sandbox had ended and no binding is left, a person took the thread back here.
      if (!earlier?.workspacePreparation || earlier.continuesSandbox) return false;
      if (!stoppedSandboxStart(earlier)) return false;
      const { workspacePreparation } = earlier;
      return yield* wait(projection, run, driver, { workspacePreparation });
    }),
    /** For a turn that found its sandbox ended. One that was cut off does not begin again itself. */
    waitForNext: Effect.fn("SandboxTurnStart.waitForNext")(function* (
      projection: Projection,
      run: OrchestrationV2Run,
      driver: Driver,
    ) {
      if (run.restartContinuationOfRunId || isPrepared(projection, run)) return false;
      const { id: threadId } = projection.thread;
      const { continues, cannotContinue } = yield* compute
        .binding({ kind: "thread", threadId }, { threadId })
        .pipe(Effect.orElseSucceed((): Partial<ComputeBindingStatus> => ({})));
      if (!continues && !cannotContinue) return false;
      return yield* wait(projection, run, driver, {
        continuesSandbox: true,
        workspacePreparation: onMachine(projection.thread),
      });
    }),
  };
});
