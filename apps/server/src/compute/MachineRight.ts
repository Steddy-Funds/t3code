import {
  ComputeGrantId,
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

/**
 * The right to do one thing on a machine, and no more. It comes from access a person gave, or for
 * the user's own thread with full access from its mode. It is never stored. `covers` says whether
 * the folders of an access are enough, and `lastsMs` how long one from the mode is good for.
 */
export const machineRight = Effect.fn("ComputeController.machineRight")(function* (
  ports: ControllerPorts,
  actor: ComputeActor,
  { threadId, machine }: { readonly threadId: ThreadId; readonly machine: string },
  use: {
    readonly name: string;
    readonly roots: ComputeRoots;
    readonly covers: (roots: readonly string[]) => boolean;
    readonly lastsMs: number;
  },
) {
  const { store, policy } = ports;
  const authority = yield* policy.resolve(actor, threadId);
  if (authority.runtimeMode !== "full-access" || authority.interactionMode !== "default")
    return yield* failure("denied", "grant");
  yield* openThread(store, threadId);
  const { mayAsk, machines, projectId } = yield* policy.machines(authority);
  const named = machineNamed(machines, machine);
  if (!named) return yield* failure("not_found", "link");
  const target = yield* policy.machineTarget(named.environmentId);
  if (!target) return yield* failure("not_found", "link");
  const given = authority.grants.find(
    ({ scope }) =>
      scope.kind === "raw" &&
      scope.target.targetId === target.targetId &&
      scope.operations.includes("exec") &&
      use.covers(scope.roots),
  );
  if (!given && !mayAsk) return yield* failure("denied", "policy");
  const now = yield* Clock.currentTimeMillis;
  const grant: ComputeGrant = {
    threadId,
    issuer: "mode",
    revision: 1,
    grantId: ComputeGrantId.make(`${use.name}:${target.targetId}`),
    // Not the grant's own name: it can end during something that goes on by the mode.
    expiresAtMs: given?.expiresAtMs ?? now + use.lastsMs,
    revokedAtMs: null,
    scope: { kind: "raw", target, roots: use.roots, operations: ["exec"] },
  };
  const only = { ...authority, grants: [grant] };
  const channel = yield* rawChannel(ports, only, target);
  return { channel, authority, target, projectId, atMs: now };
});
