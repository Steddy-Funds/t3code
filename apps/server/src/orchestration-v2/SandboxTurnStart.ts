import type {
  ComputeBindingStatus,
  ComputeFailureCode,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { unsentManualContinuationSource } from "@t3tools/shared/orchestrationV2ManualContinuation";
import { latestExecutedRun, stoppedSandboxStart } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Struct from "effect/Struct";

import { isByPerson } from "../compute/Authority.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { afterSandbox } from "../compute/Launch.ts";
import { projectFileThreadEnvMode } from "../project/threadEnvMode.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { WORKSPACE_PREPARATION_INPUT, workspacePreparationItem } from "./WorkspacePreparation.ts";

/** Goes out with the message of a thread that starts from an earlier run, and is not stored. */
export const FROM_RUN_NOTE =
  "(This thread starts from an earlier run. Its files, with uncommitted changes, and its skills are as they were then, except files T3 Code doesn't save, such as .env and ignored ones. Permissions, the user's own instructions, the agent's version, installed packages and the web are as they are now.)";

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "providerTurns" | "turnItems"
>;
type Driver = Parameters<typeof workspacePreparationItem>[0]["driver"];

/**
 * Its own start was settled already: it has its sandbox, or a person chose this machine. A restart
 * cancels one that still waited.
 */
const isPrepared = ({ turnItems }: Projection, run: OrchestrationV2Run) =>
  turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.type === "command_execution" &&
      item.status !== "cancelled" &&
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
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const setupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const compute = yield* ComputeService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;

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
    change: Pick<
      OrchestrationV2Run,
      "workspacePreparation" | "continuesSandbox" | "place" | "afterSandbox"
    >,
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
          payload: { ...run, ...change, status: "preparing" },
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
      const { switched, branch, start } = yield* compute.returned(thread.id);
      if (!switched || startedSince(runs, run, switched.sinceMs)) return null;
      const project = Option.getOrNull(yield* projects.get(thread.projectId));
      if (!project) return null;
      const { defaultThreadEnvMode } = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
        project,
      ).settings;
      const mode =
        defaultThreadEnvMode ??
        (yield* projectFileThreadEnvMode(project.workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        ));
      // The project's folder can have anything checked out, so what the thread has decides.
      const baseRef = branch ? afterSandbox(branch) : start?.commit;
      if (mode !== "worktree" || !baseRef) return null;
      return {
        type: "worktree" as const,
        baseRef,
        startFromOrigin: false,
        ...(start?.branch && { mergesInto: start.branch }),
      };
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
        return yield* wait(projection, run, driver, {
          afterSandbox: true,
          workspacePreparation: worktree,
        });
      const earlier = latestExecutedRun(projection.runs.filter(({ id }) => id !== run.id));
      // Once its sandbox had ended and no binding is left, a person took the thread back here.
      if (!earlier?.workspacePreparation || earlier.continuesSandbox) return false;
      if (!stoppedSandboxStart(earlier)) return false;
      const { workspacePreparation } = earlier;
      const moved = yield* moveFromRun(projection, run, workspacePreparation);
      return yield* wait(
        projection,
        run,
        driver,
        { place: "sandbox", workspacePreparation },
        moved,
      );
    }),
    /**
     * For a turn that found its sandbox ended or got no answer from it, which it then waits for. One
     * that was cut off begins again by itself only where the sandbox may still run.
     */
    waitForNext: Effect.fn("SandboxTurnStart.waitForNext")(function* (
      projection: Projection,
      run: OrchestrationV2Run,
      driver: Driver,
      code: ComputeFailureCode | undefined,
    ) {
      if (isPrepared(projection, run)) return false;
      const { id: threadId } = projection.thread;
      const { connection, continues, continuesIfSilent, cannotContinue, ended } = yield* compute
        .binding({ kind: "thread", threadId }, { threadId })
        .pipe(Effect.orElseSucceed((): Partial<ComputeBindingStatus> => ({})));
      const silent =
        code === "unavailable" &&
        (connection === "connecting" || connection === "unreachable") &&
        continuesIfSilent !== undefined;
      if (!silent && !continues && !cannotContinue) return false;
      // The second lost in a row. One that is only silent so far can still answer.
      if (ended?.again && !(yield* isByPerson(projectionStore, run))) return false;
      if (run.restartContinuationOfRunId && !silent && ended?.silentSinceMs === undefined)
        return false;
      return yield* wait(projection, run, driver, {
        place: "sandbox",
        continuesSandbox: true,
        workspacePreparation: onMachine(projection.thread),
      });
    }),
  };
});
