import type { ComputeSessionContext, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { ComputeStore } from "./ComputeStore.ts";
import { failure, publicResult, sameTarget } from "./Core.ts";

export const launchBinding = Effect.gen(function* () {
  const { bindings } = yield* ComputeStore;
  return (id: ThreadId) =>
    bindings.get(id).pipe(
      Effect.map((row) => row?.value.binding ?? null),
      publicResult,
    );
});

export const verifyLaunch = Effect.fn("Compute.verifyLaunch")(function* (
  read: Effect.Success<typeof launchBinding>,
  threadId: ThreadId,
  context: ComputeSessionContext | undefined,
) {
  const current = yield* read(threadId);
  if (!current && !context) return;
  if (
    !current ||
    !context ||
    current.state !== "bound" ||
    current.threadId !== threadId ||
    context.binding.threadId !== threadId ||
    current.revision !== context.binding.revision ||
    current.workspaceId !== context.binding.workspaceId ||
    !sameTarget(current.target, context.binding.target)
  )
    return yield* failure("stale_binding", "workspace");
});

export function computeInstructions(context: ComputeSessionContext) {
  const { binding, grants, instructions, skillIndex } = context;
  const location = {
    provider: binding.provider,
    host: binding.environmentId,
    target: binding.target,
    bindingRevision: binding.revision,
    workspaceId: binding.workspaceId,
    roots: binding.roots,
    authorized: grants.map((grant) => grant.scope),
  };
  return [
    "Use T3 compute tools for every workspace operation. A target override applies to one call. Keep the same clientRequestId on retry.",
    "If the worker is unavailable, report the failure and stop. An authorized raw exec runs with the host user’s full shell privileges. File roots constrain file tools only.",
    "Work leaves the sandbox in three steps: commit, call push_compute_commits, then open the pull request with pull_request_create. `git push`, `gh` and any other login do not work here.",
    JSON.stringify(location),
    instructions ? "Workspace instructions\n" + instructions : "",
    skillIndex ? "Available skills\n" + skillIndex : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
