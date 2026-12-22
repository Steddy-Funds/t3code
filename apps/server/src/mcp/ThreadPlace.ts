import {
  type ComputeStartPlace,
  type ComputeStartProblem,
  type EnvironmentId,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { cannotStart } from "../compute/Start.ts";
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
  const { place: asked, workspaceStrategy: strategy } = input;
  const start = yield* launches
    .threadStart({ ...input, providerInstanceId: input.modelSelection.instanceId })
    .pipe(Effect.orElseSucceed(() => null));
  const folder =
    strategy.type === "existing_worktree" ||
    (strategy.type === "worktree" && Boolean(strategy.repositories?.length));
  const obstacle =
    onlyMachine ??
    (input.initialMessage
      ? undefined
      : "A thread without a first message starts on the machine.") ??
    (input.linkOrigin ? "Work for another machine's agent runs on this machine." : undefined);
  if (asked === "sandbox") {
    const problem =
      obstacle ??
      (folder ? "A sandbox can't use a folder of the machine." : undefined) ??
      (start ? start.problem && why(start.problem) : "The user hasn't set up sandboxes here.");
    if (problem) return yield* refused(`${problem} Nothing was started.`);
    return { place: "sandbox" };
  }
  const decided: AgentThreadPlace & { readonly problem?: ComputeStartProblem } = onlyMachine
    ? { place: "machine" }
    : yield* launches.placeOf(input);
  if (decided.place === "sandbox") return { place: "sandbox" };
  if (!mayUseMachine(scope, scope.environmentId))
    return yield* machineRefused(
      decided.problem ? `${why(decided.problem)} So the thread` : "That thread",
    );
  // A folder or place that was named needs no reason.
  const reason =
    asked || folder
      ? undefined
      : decided.problem
        ? why(decided.problem)
        : start?.default === "sandbox"
          ? obstacle
          : undefined;
  return { place: "machine", ...(reason && { placeReason: reason }) };
});
