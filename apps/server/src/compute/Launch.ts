import type { ComputeSessionContext, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ComputeStore } from "./ComputeStore.ts";
import { failure, publicResult, sameTarget } from "./Core.ts";

export const launchBinding = Effect.gen(function* () {
  const store = Option.getOrUndefined(yield* Effect.serviceOption(ComputeStore));
  return (id: ThreadId) =>
    store
      ? store.bindings.get(id).pipe(
          Effect.map((row) => row?.value.binding ?? null),
          publicResult,
        )
      : Effect.succeed(null);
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
  const { binding, authorized, instructions, skillIndex } = context;
  const location = {
    provider: binding.provider,
    host: binding.environmentId,
    target: binding.target,
    bindingRevision: binding.revision,
    workspaceId: binding.workspaceId,
    roots: binding.roots,
    authorized,
  };
  return [
    "Use T3 compute tools for every workspace operation. A target override applies to one call. Keep the same clientRequestId on retry.",
    "If the worker is unavailable, report the failure and stop. An authorized raw exec runs with the host user’s full shell privileges. File roots constrain file tools only.",
    JSON.stringify(location),
    instructions ? "Workspace instructions\n" + instructions : "",
    skillIndex ? "Available skills\n" + skillIndex : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
