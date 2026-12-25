import {
  isOrchestrationV2WorkActive,
  isStoppedByBudget,
  pauseOf,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type MaybeStopped = Parameters<typeof isStoppedByBudget>[0];

export function workingBackgroundTasks<Task extends { readonly kind: string }>(
  thread: MaybeStopped,
  tasks: ReadonlyArray<Task> | undefined,
): ReadonlyArray<Task> {
  if (tasks === undefined) return [];
  return isStoppedByBudget(thread) ? tasks.filter((task) => task.kind !== "subagent") : tasks;
}

type AgentsOfThread = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> & {
  readonly thread: MaybeStopped;
};

const RUNNING_RUN_STATUSES = new Set(["preparing", "starting", "running"]);

function withStoppedAgentsEnded({
  thread,
  runs,
  subagents,
}: AgentsOfThread): ReadonlyArray<OrchestrationV2Subagent> {
  const stop = pauseOf(thread)?.causes.find((cause) => cause.type === "budget");
  if (stop === undefined) return subagents;
  const runningRunIds = new Set(
    runs.filter((run) => RUNNING_RUN_STATUSES.has(run.status)).map((run) => run.id),
  );
  const completedAt = DateTime.makeUnsafe(stop.at);
  return subagents.map((agent) =>
    isOrchestrationV2WorkActive(agent.status) &&
    (agent.runId === null || !runningRunIds.has(agent.runId))
      ? { ...agent, status: "interrupted", completedAt }
      : agent,
  );
}

export function makeShownSubagentsSelector() {
  let pause: MaybeStopped["pause"];
  let runs: AgentsOfThread["runs"] | null = null;
  let subagents: AgentsOfThread["subagents"] = [];
  let shown: AgentsOfThread["subagents"] = subagents;
  return (source: AgentsOfThread): AgentsOfThread["subagents"] => {
    if (source.runs !== runs || source.subagents !== subagents || source.thread.pause !== pause) {
      ({ runs, subagents } = source);
      pause = source.thread.pause;
      shown = withStoppedAgentsEnded(source);
    }
    return shown;
  };
}
