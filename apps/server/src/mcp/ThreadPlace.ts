import {
  type ComputeStartPlace,
  type ComputeStartProblem,
  type EnvironmentId,
  isRuntimeModeAbove,
  type ModelSelection,
  OrchestratorMcpFailure,
  RUNTIME_MODE_LABELS,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ComputeService } from "../compute/ComputeService.ts";
import { mayRunInSandbox } from "../compute/Core.ts";
import { cannotStart, modeProblem } from "../compute/Start.ts";
import type { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import {
  providerOptionDescriptors,
  resolveRuntimeMode,
  withoutAgentModePicks,
} from "./delegatedTaskModes.ts";
import { isComputeBound, type McpInvocationScope } from "./McpInvocationContext.ts";

type Launches = Pick<ThreadLaunchService["Service"], "placeOf" | "threadStart">;

export interface AgentThreadPlace {
  readonly place: ComputeStartPlace;
  readonly placeReason?: string;
  readonly runtimeModeReason?: string;
}

/** What the user's limit for agents' tasks is read from. */
export interface AgentTaskLimit {
  readonly settings: Pick<ServerSettings, "agentTaskMachineMode" | "agentTaskSandboxMode">;
  readonly provider: Pick<ServerProvider, "models" | "supportedRuntimeModes"> | undefined;
}

interface AgentTaskMode {
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection;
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
    `${what} runs on the machine, and you work in a sandbox. Only a thread the user started, with full access, can have that. Tell the user. Nothing was changed.`,
  );

/** Where an agent's new thread runs. A place it names but can't have is refused, never replaced. */
const agentThreadPlace = Effect.fn("mcp.agentThreadPlace")(function* (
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
  if (problem && !asked && isComputeBound(scope.compute))
    return yield* refused(
      `${why(problem)} Nothing was started. If the work needs the user's machine, name place "machine". Otherwise tell the user.`,
    );
  // A folder or place that was named needs no reason.
  if (asked || rule === "folder") return { place };
  if (problem) return { place, placeReason: why(problem) };
  const byDefault = obstacle && (yield* threadStart)?.default;
  return { place, ...(obstacle && byDefault === "sandbox" && { placeReason: obstacle }) };
});

/** The mode of an agent's task within the user's limit for where it runs. */
export const withinTaskLimit = Effect.fn("mcp.withinTaskLimit")(function* (
  place: ComputeStartPlace,
  { runtimeMode, modelSelection }: AgentTaskMode,
  { settings, provider }: AgentTaskLimit,
): Effect.fn.Return<
  AgentTaskMode & Pick<AgentThreadPlace, "runtimeModeReason">,
  OrchestratorMcpFailure
> {
  const limit = place === "sandbox" ? settings.agentTaskSandboxMode : settings.agentTaskMachineMode;
  if (limit === "full-access") return { runtimeMode, modelSelection };
  const lowered = isRuntimeModeAbove(runtimeMode, limit);
  const limited = lowered
    ? yield* resolveRuntimeMode(limit, "inherit", {
        modelSelection,
        supportedRuntimeModes: provider?.supportedRuntimeModes,
      })
    : runtimeMode;
  // An agent's own mode could skip the approvals of this one, whoever picked it.
  const options = withoutAgentModePicks(
    modelSelection.options,
    providerOptionDescriptors(provider),
  );
  const dropped = options?.length !== modelSelection.options?.length;
  if (!lowered && !dropped) return { runtimeMode, modelSelection };
  const limits = `The user limits agents' tasks ${place === "sandbox" ? "in sandboxes" : "on this machine"} to ${RUNTIME_MODE_LABELS[limit]}, so`;
  const reasons = [
    ...(lowered ? [`${limits} this one runs in ${RUNTIME_MODE_LABELS[limited]}.`] : []),
    ...(dropped
      ? [
          `${lowered ? "The" : `${limits} the`} option for the agent's own mode was left out: it could allow more.`,
        ]
      : []),
  ];
  return {
    runtimeMode: limited,
    modelSelection: { ...modelSelection, ...(options && { options }) },
    runtimeModeReason: reasons.join(" "),
  };
});

/** The same for one that works in the place of another thread, so it can't move to the machine. */
export const sharedTaskLimit = Effect.fn("mcp.sharedTaskLimit")(function* (
  place: ComputeStartPlace,
  task: AgentTaskMode,
  limit: AgentTaskLimit,
) {
  const within = yield* withinTaskLimit(place, task, limit);
  // A provider may have no mode within the limit that works in a sandbox.
  if (
    place === "sandbox" &&
    within.runtimeMode !== task.runtimeMode &&
    isRuntimeModeAbove("auto", within.runtimeMode)
  )
    return yield* refused(
      `The user limits agents' tasks in sandboxes to ${RUNTIME_MODE_LABELS[limit.settings.agentTaskSandboxMode]}, and this provider has no such mode. Nothing was started.`,
    );
  return within;
});

/** Tells of a task in Full access that gets no machine, though the thread it comes from has one. */
export const noMachineReason = Effect.fn("mcp.noMachineReason")(function* (
  compute: Pick<ComputeService["Service"], "authority">,
  from: ThreadId,
  runtimeMode: RuntimeMode,
  { settings }: AgentTaskLimit,
) {
  if (runtimeMode !== "full-access" || settings.agentTaskMachineMode === "full-access")
    return undefined;
  const { grants } = yield* compute
    .authority({ kind: "thread", threadId: from }, { threadId: from })
    .pipe(Effect.orElseSucceed(() => ({ grants: [] })));
  return grants.some(({ scope }) => scope.kind === "raw")
    ? `The user limits agents' tasks on this machine to ${RUNTIME_MODE_LABELS[settings.agentTaskMachineMode]}, so this one gets no access to a machine from its sandbox.`
    : undefined;
});

/** Where an agent's new thread runs, and in which mode there. */
export const agentThreadStart = Effect.fn("mcp.agentThreadStart")(function* (
  scope: McpInvocationScope,
  launches: Launches,
  input: Parameters<Launches["placeOf"]>[0],
  limit: AgentTaskLimit,
  onlyMachine?: string,
): Effect.fn.Return<
  AgentTaskMode & { readonly started: AgentThreadPlace },
  OrchestratorMcpFailure
> {
  let started = yield* agentThreadPlace(scope, launches, input, onlyMachine);
  let within = yield* withinTaskLimit(started.place, input, limit);
  // A provider may have no mode within the limit that works in a sandbox.
  if (
    started.place === "sandbox" &&
    !mayRunInSandbox({ runtimeMode: within.runtimeMode, interactionMode: input.interactionMode })
  ) {
    const { runtimeMode } = within;
    started = yield* agentThreadPlace(scope, launches, { ...input, runtimeMode }, onlyMachine);
    within = yield* withinTaskLimit(started.place, input, limit);
  }
  const { runtimeModeReason, ...mode } = within;
  return { ...mode, started: { ...started, ...(runtimeModeReason && { runtimeModeReason }) } };
});
