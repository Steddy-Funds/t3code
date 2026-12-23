import {
  ComputeGrantId,
  computeRawPermissions,
  type ComputeGrant,
  type ComputeRoots,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { ComputeActor } from "./ComputePorts.ts";
import { failure, openThread } from "./Core.ts";
import { machineNamed } from "./MachineAccess.ts";
import { rawChannel, type ControllerPorts } from "./Routing.ts";

const DAY = 24 * 60 * 60_000;

/**
 * The right to reach a machine's ports, and no more. It comes from access a person gave, or for a
 * thread that may switch to a machine from its mode. It is never stored.
 */
export const machineRight = Effect.fn("ComputeController.machineRight")(function* (
  ports: ControllerPorts,
  actor: ComputeActor,
  { threadId, machine }: { readonly threadId: ThreadId; readonly machine: string },
  /** A port uses no folder, but the grant has to name one. */
  roots: ComputeRoots,
) {
  const { store, policy } = ports;
  const authority = yield* policy.resolve(actor, threadId);
  if (authority.runtimeMode !== "full-access" || authority.interactionMode !== "default")
    return yield* failure("denied", "grant");
  yield* openThread(store, threadId);
  const found = yield* policy.machines(authority);
  const named = machineNamed(found.machines, machine);
  if (!named) return yield* failure("not_found", "link");
  const target = yield* policy.machineTarget(named.environmentId);
  if (!target) return yield* failure("not_found", "link");
  const given = authority.grants.find(
    ({ scope }) =>
      scope.kind === "raw" &&
      scope.target.targetId === target.targetId &&
      computeRawPermissions(scope).includes("exec"),
  );
  // Without access a person gave, a machine is used by the mode, within the limit for agents' tasks.
  if (!given && !found.maySwitch)
    return yield* failure("denied", found.mayAsk ? "task_limit" : "policy");
  const now = yield* Clock.currentTimeMillis;
  const grant: ComputeGrant = {
    threadId,
    issuer: "mode",
    revision: 1,
    grantId: ComputeGrantId.make(`port:${target.targetId}`),
    // Not the grant's own name: it can end during something that goes on by the mode.
    expiresAtMs: given?.expiresAtMs ?? now + DAY,
    revokedAtMs: null,
    scope: { kind: "raw", target, roots, operations: ["exec"] },
  };
  const only = { ...authority, grants: [grant] };
  const channel = yield* rawChannel(ports, only, target);
  return { channel, authority, target, projectId: found.projectId, atMs: now };
});
