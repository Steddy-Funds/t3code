import type {
  ComputeBindingStatus,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestExecutedRun, stoppedSandboxStart } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import { ComputeService } from "../compute/ComputeService.ts";
import { afterSandbox } from "../compute/Launch.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { projectFileThreadEnvMode } from "../project/threadEnvMode.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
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

/** Whether another run of the thread began since then, so this one is not the first to know. */
export const startedSince = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  { id }: OrchestrationV2Run,
  atMs: number,
) =>
  runs.some(
    (run) =>
      run.id !== id && run.startedAt !== null && DateTime.toEpochMillis(run.startedAt) >= atMs,
  );

/** A turn that needs a sandbox first goes back to waiting for one, whoever sent its message. */
export const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const compute = yield* ComputeService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitWorkflow.GitWorkflowService;
  const fileSystem = yield* FileSystem.FileSystem;

  const wait = Effect.fn("SandboxTurnStart.wait")(function* (
    projection: Projection,
    run: OrchestrationV2Run,
    driver: Driver,
    change: Pick<OrchestrationV2Run, "workspacePreparation" | "continuesSandbox" | "place">,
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
          payload: { ...run, ...change, status: "preparing" },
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

  /**
   * The worktree a thread gets on its first turn after it left its sandbox for the machine, where
   * new threads of its project start in one. Null where it works in the folder it has.
   */
  const worktreeAfterSwitch = Effect.fn("SandboxTurnStart.worktreeAfterSwitch")(
    function* ({ thread, runs }: Projection, run: OrchestrationV2Run) {
      if (thread.worktreePath !== null) return null;
      const { switched, branch } = yield* compute.returned(thread.id);
      if (!switched || startedSince(runs, run, switched.sinceMs)) return null;
      const project = Option.getOrNull(yield* projects.get(thread.projectId));
      if (!project) return null;
      const { defaultThreadEnvMode, newWorktreesStartFromOrigin } = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
        project,
      ).settings;
      const mode =
        defaultThreadEnvMode ??
        (yield* projectFileThreadEnvMode(project.workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ));
      if (mode !== "worktree") return null;
      if (branch)
        return { type: "worktree" as const, baseRef: afterSandbox(branch), startFromOrigin: false };
      const current = yield* git.currentBranch(project.workspaceRoot);
      return current
        ? {
            type: "worktree" as const,
            baseRef: current,
            startFromOrigin: newWorktreesStartFromOrigin,
          }
        : null;
    },
    Effect.catch((error) =>
      Effect.logWarning("A switched thread works in the project's folder", { error }).pipe(
        Effect.as(null),
      ),
    ),
  );

  return {
    /**
     * For the first message after a person stopped the thread's sandbox while it was made, and for
     * a thread that changed between its sandbox and the machine.
     */
    waitForWorkspace: Effect.fn("SandboxTurnStart.waitForWorkspace")(function* (
      projection: Projection,
      run: OrchestrationV2Run,
      bound: boolean,
      driver: Driver,
    ) {
      if (bound || isPrepared(projection, run)) return false;
      if (yield* compute.returning(run.threadId))
        return yield* wait(projection, run, driver, {
          place: "sandbox",
          workspacePreparation: onMachine(projection.thread),
        });
      const worktree = yield* worktreeAfterSwitch(projection, run);
      if (worktree)
        return yield* wait(projection, run, driver, { workspacePreparation: worktree });
      const earlier = latestExecutedRun(projection.runs.filter(({ id }) => id !== run.id));
      // Once its sandbox had ended and no binding is left, a person took the thread back here.
      if (!earlier?.workspacePreparation || earlier.continuesSandbox) return false;
      if (!stoppedSandboxStart(earlier)) return false;
      const { workspacePreparation } = earlier;
      return yield* wait(projection, run, driver, { place: "sandbox", workspacePreparation });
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
        place: "sandbox",
        continuesSandbox: true,
        workspacePreparation: onMachine(projection.thread),
      });
    }),
  };
});
