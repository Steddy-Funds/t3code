import {
  isOrchestrationV2WorkActive,
  isStoppedByBudget,
  pauseOf,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

export type MaybeStopped = Parameters<typeof isStoppedByBudget>[0];

export function workingBackgroundTasks<Task extends { readonly kind: string }>(
  thread: MaybeStopped,
  tasks: ReadonlyArray<Task> | undefined,
): ReadonlyArray<Task> {
  if (tasks === undefined) return [];
  return isStoppedByBudget(thread) ? tasks.filter((task) => task.kind !== "subagent") : tasks;
}

export const stopHoldsCompletion = (
  thread: MaybeStopped & {
    readonly pendingBackgroundTasks?:
      | ReadonlyArray<OrchestrationV2PendingBackgroundTask>
      | undefined;
  },
): boolean =>
  isStoppedByBudget(thread) && backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []);

type AgentsOfThread = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> & {
  readonly thread: MaybeStopped;
};

const RUNNING_STATUSES: ReadonlySet<string | null | undefined> = new Set([
  "preparing",
  "starting",
  "running",
]);

export const runsUnderStop = (
  runtime: { readonly status?: string | null | undefined } | null,
): boolean => RUNNING_STATUSES.has(runtime?.status);

export type WorksElsewhere = (child: OrchestrationV2RemoteTaskChild) => boolean;

export function makeShownSubagentsSelector() {
  let pause: MaybeStopped["pause"];
  let runs: AgentsOfThread["runs"] | null = null;
  let subagents: AgentsOfThread["subagents"] = [];
  let runningIds = "";
  let shown: AgentsOfThread["subagents"] = subagents;
  return (
    source: AgentsOfThread,
    worksElsewhere: WorksElsewhere = () => false,
  ): AgentsOfThread["subagents"] => {
    const stop = pauseOf(source.thread)?.causes.find((cause) => cause.type === "budget");
    if (stop === undefined) return source.subagents;
    const runningRunIds = new Set(
      source.runs.filter((run) => runsUnderStop(run)).map((run) => run.id),
    );
    const running = new Set(
      source.subagents
        .filter(
          ({ status, runId, remoteChild }) =>
            isOrchestrationV2WorkActive(status) &&
            ((runId !== null && runningRunIds.has(runId)) ||
              (remoteChild !== undefined && worksElsewhere(remoteChild))),
        )
        .map((agent) => agent.id),
    );
    const nextRunningIds = [...running].join("\n");
    if (
      source.runs !== runs ||
      source.subagents !== subagents ||
      source.thread.pause !== pause ||
      nextRunningIds !== runningIds
    ) {
      ({ runs, subagents } = source);
      pause = source.thread.pause;
      runningIds = nextRunningIds;
      const completedAt = DateTime.makeUnsafe(stop.at);
      shown = subagents.map((agent) =>
        isOrchestrationV2WorkActive(agent.status) && !running.has(agent.id)
          ? { ...agent, status: "interrupted", completedAt }
          : agent,
      );
    }
    return shown;
  };
}
