import { useAtomValue } from "@effect/atom-react";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import { latestThreadEnvironmentIds } from "../prompt-links/prompt-link-model";
import {
  fireTargetStatus,
  resolveFireTarget,
  type FireMachine,
  type FireQueueTarget,
  type FireTargets,
} from "./fireQueueModel";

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

export const fireTargetsAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const serverConfigs = get(environmentServerConfigsAtom);
  const targets: FireMachine[] = [];
  for (const { environmentId, connectionState } of get(workspaceConnections.environmentsAtom)) {
    if (connectionState !== "connected") continue;
    const config = serverConfigs.get(environmentId);
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const allowed = get(sendFire.permissionAtom(environmentId));
    const configFailed =
      !config &&
      (AsyncResult.isFailure(
        get(serverEnvironment.configProjection({ environmentId, input: {} })),
      ) ||
        AsyncResult.isFailure(get(environmentSession.initialConfigAtom(environmentId))));
    const fire = config?.environment.capabilities.fire === true;
    if (
      configFailed ||
      AsyncResult.isFailure(session) ||
      (AsyncResult.isSuccess(session) && !session.waiting && !allowed) ||
      (config && !fire && availableScratchWorkspaceRoot(connectionState, config) === null)
    ) {
      targets.push({ environmentId, method: "unavailable" });
    } else if (!config || !allowed || AsyncResult.isInitial(session)) {
      targets.push({ environmentId, method: "loading" });
    } else {
      targets.push({ environmentId, method: fire ? WS_METHODS.fireSend : "scratch" });
    }
  }
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  return {
    targets,
    ready,
    preferred: ready ? (preferences.value.fireEnvironmentId ?? null) : null,
  };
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
  const choice = resolveFireTarget(appAtomRegistry.get(fireTargetsAtom), pinned, () =>
    latestThreadEnvironmentIds(appAtomRegistry.get(environmentThreadShells.threadShellsAtom)),
  );
  return typeof choice === "string" ? null : choice;
}

export function useFireAvailable(): boolean {
  return useAtomValue(fireTargetsAtom, (targets) => fireTargetStatus(targets) === "ready");
}
