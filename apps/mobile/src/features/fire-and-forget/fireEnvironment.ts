import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import { latestThreadEnvironmentIds } from "../prompt-links/prompt-link-model";
import { resolveFireTarget, type FireQueueTarget } from "./fireQueueModel";

export const sendFire = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:fire-and-forget:send",
  tag: WS_METHODS.fireSend,
});

export const fireHistoryRevisionAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(0));

export const moveFire = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:fire-and-forget:move",
  tag: WS_METHODS.fireMove,
  onSuccess: ({ environmentId }, registry) =>
    Effect.sync(() =>
      registry.update(fireHistoryRevisionAtom(environmentId), (revision) => revision + 1),
    ),
});

interface FireTargets {
  readonly ready: boolean;
  readonly preferred: EnvironmentId | null;
  readonly targets: ReadonlyArray<FireQueueTarget>;
}

export const fireTargetsAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const serverConfigs = get(environmentServerConfigsAtom);
  const connected = get(workspaceConnections.environmentsAtom).filter(
    (environment) => environment.connectionState === "connected",
  );
  const targets: FireQueueTarget[] = [];
  for (const { environmentId, connectionState } of connected) {
    const config = serverConfigs.get(environmentId);
    if (!config || !get(sendFire.permissionAtom(environmentId))) continue;
    if (config.environment.capabilities.fire === true) {
      targets.push({ environmentId, method: WS_METHODS.fireSend });
    } else if (availableScratchWorkspaceRoot(connectionState, config) !== null) {
      targets.push({ environmentId, method: "scratch" });
    }
  }
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const preferred = ready ? preferences.value.fireEnvironmentId : null;
  const preferredConnected = connected.find(({ environmentId }) => environmentId === preferred);
  return { targets, ready, preferred: preferredConnected?.environmentId ?? null };
}).pipe(
  Atom.withEquality<FireTargets>(
    (a, b) =>
      a.ready === b.ready &&
      a.preferred === b.preferred &&
      a.targets.length === b.targets.length &&
      a.targets.every(
        (target, index) =>
          target.environmentId === b.targets[index]?.environmentId &&
          target.method === b.targets[index]?.method,
      ),
  ),
  Atom.withLabel("mobile:fire-and-forget:targets"),
);

export function pickFireTarget(pinned?: FireQueueTarget): FireQueueTarget | null {
  const { targets, ready, preferred } = appAtomRegistry.get(fireTargetsAtom);
  if (!ready && !pinned) return null;
  return resolveFireTarget(targets, preferred, pinned, () =>
    latestThreadEnvironmentIds(appAtomRegistry.get(environmentThreadShells.threadShellsAtom)),
  );
}
