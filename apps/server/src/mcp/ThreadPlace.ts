import {
  type ComputeStartPlace,
  type ComputeStartProblem,
  type EnvironmentId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { cannotStart, modeProblem } from "../compute/Start.ts";
import type { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { isComputeBound, type McpInvocationScope } from "./McpInvocationContext.ts";

type Launches = Pick<ThreadLaunchService["Service"], "placeOf" | "threadStart">;

export interface AgentThreadPlace {
  readonly place: ComputeStartPlace;
  readonly placeReason?: string;
}

const refused = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const why = (problem: ComputeStartProblem) => cannotStart(problem).message;

const OBSTACLES = {
  message: "A thread without a first message starts on the machine.",
  step: "A workflow step starts on the machine.",
  folder: "A sandbox can't use a folder of the machine.",
} as const;

/** Whether this caller may start or steer work that runs on a machine itself, not in a sandbox. */
export const mayUseMachine = (scope: McpInvocationScope, environmentId: EnvironmentId) =>
  !isComputeBound(scope.compute) || scope.machines?.includes(environmentId) === true;

/** `what` starts the refusal, such as "This thread". */
export const machineRefused = (what: string) =>
  refused(
    `${what} runs on the machine, and you work in a sandbox. Call request_machine_access for that machine with access "run", or ask the user. Nothing was changed.`,
  );

/** Where an agent's new thread runs. A place it names but can't have is refused, never replaced. */
export const agentThreadPlace = Effect.fn("mcp.agentThreadPlace")(function* (
  scope: McpInvocationScope,
  launches: Launches,
  input: Parameters<Launches["placeOf"]>[0],
  /** Set where this thread can't have a sandbox for a reason of its own. */
  onlyMachine?: string,
): Effect.fn.Return<AgentThreadPlace, OrchestratorMcpFailure> {
  const { place: asked } = input;
  const { place, rule, problem, linkRefusal } = onlyMachine
    ? { place: "machine" as const }
    : yield* launches.placeOf(input);
  const barred = onlyMachine ?? linkRefusal;
  // First, since the right alone doesn't help a thread in a narrow mode.
  const mode = barred && modeProblem(input);
  const obstacle = barred
    ? `${mode ? `${why(mode)} ` : ""}${barred}`
    : rule && rule !== "link"
      ? OBSTACLES[rule]
      : undefined;
  const threadStart = launches
    .threadStart({ ...input, providerInstanceId: input.modelSelection.instanceId })
    .pipe(Effect.orElseSucceed(() => null));
  if (asked === "sandbox") {
    const start = yield* threadStart;
    const refusal = start
      ? (obstacle ?? (start.problem && why(start.problem)))
      : "The user hasn't set up sandboxes here.";
    if (refusal) return yield* refused(`${refusal} Nothing was started.`);
    return { place };
  }
  if (place === "sandbox") return { place };
  if (!mayUseMachine(scope, scope.environmentId))
    return yield* machineRefused(problem ? `${why(problem)} So the thread` : "That thread");
  // A folder or place that was named needs no reason.
  if (asked || rule === "folder") return { place };
  if (problem) return { place, placeReason: why(problem) };
  const byDefault = obstacle && (yield* threadStart)?.default;
  return { place, ...(obstacle && byDefault === "sandbox" && { placeReason: obstacle }) };
});
