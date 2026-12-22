import { useAtomValue } from "@effect/atom-react";
import {
  type ComputeNewThread,
  type ComputeNewThreadModes,
  createComputeEnvironmentAtoms,
  createThreadSandboxAtoms,
} from "@t3tools/client-runtime/state/compute";
import { runsWithDetails } from "@t3tools/client-runtime/state/compute-run";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AuthOrchestrationOperateScope,
  type ComputeStartMachines,
  type ComputeThreadStart,
  type EnvironmentId,
  type OrchestrationV2Run,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { useQuietThreadShell, useThreadShell } from "./entities";
import { useLinkedEnvironments } from "./peerLinks";
import { environmentIdentitiesAtom } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useEnvironmentScope } from "./session";
import { environmentThreadDetails } from "./threads";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: uuidv4,
});

const NO_RUNS: ReadonlyArray<OrchestrationV2Run> = [];

const sandboxes = createThreadSandboxAtoms({
  compute: computeEnvironment,
  config: serverEnvironment.configValueAtom,
  runs: (ref) =>
    Atom.make(
      (get) => get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ?? NO_RUNS,
    ),
  registry: appAtomRegistry,
});

export const computeAdminAtom = sandboxes.adminAtom;
export const canUseSandboxAtom = sandboxes.usableAtom;
export const computeSwitchAtom = sandboxes.switchAtom;
export const computeReturnAtom = sandboxes.returnAtom;
export const allSandboxesAtom = sandboxes.allAtom;
export const confirmThreadSandboxed = sandboxes.confirm;

/** Names the machines sandboxes run on, which this app need not be connected to. */
export function useSandboxHostName(environmentId: EnvironmentId) {
  const gt = useGT();
  const linked = useLinkedEnvironments(environmentId);
  const connected = useAtomValue(environmentIdentitiesAtom);
  return (host: EnvironmentId) =>
    connected.find((machine) => machine.environmentId === host)?.label ??
    linked.get(host) ??
    gt`Another machine`;
}

/** Names the agent that works in a thread. */
export function useThreadAgentName(threadRef: ScopedThreadRef) {
  const gt = useGT();
  const instanceId = useThreadShell(threadRef)?.modelSelection.instanceId;
  const provider = useAtomValue(
    serverEnvironment.providersValueAtom(threadRef.environmentId),
  )?.find((candidate) => candidate.instanceId === instanceId);
  return provider ? resolveProviderInstanceDisplayName(provider) : gt`This agent`;
}

/** Whether the thread works in a sandbox, as far as this app has heard. False without a thread. */
export const useThreadSandboxed = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(sandboxes.sandboxedAtom(threadRef));

/** `useThreadSandboxed` for a thread that is open, also while its sandbox is being made. */
export const useOpenThreadSandboxed = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(sandboxes.openSandboxedAtom(threadRef));

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export const useThreadCompute = (threadRef: ScopedThreadRef) =>
  useThreadComputeQuery(threadRef).data;

/** `useThreadCompute` where a failed read is shown. */
export function useThreadComputeQuery({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(sandboxes.supportedAtom(environmentId));
  return useEnvironmentQuery(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
}

const NO_DETAIL_RUNS: ReadonlyMap<RunId, string> = new Map();

/** The thread's sandbox runs whose details may be opened here, each with when it ended. */
export function useRunsWithDetails(threadRef: ScopedThreadRef) {
  const allowed = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const runs = useAtomValue(
    environmentThreadDetails.quietThreadAtom(threadRef),
    (thread) => thread?.projection.runs ?? NO_RUNS,
  );
  return allowed && runs.length > 0 ? runsWithDetails(runs) : NO_DETAIL_RUNS;
}

/**
 * Where a new sandbox for a sandboxed thread can be made now. The server runs Git for each answer,
 * so ask only while it is shown.
 */
export function useNewSandboxOffer(threadRef: ScopedThreadRef | null) {
  const shell = useQuietThreadShell(threadRef);
  return useEnvironmentQuery(
    shell &&
      sandboxes.startAtom({
        environmentId: shell.environmentId,
        projectId: shell.projectId,
        providerInstanceId: shell.modelSelection.instanceId,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      }),
  );
}

/** Where a new thread like this one may run, or null where no sandbox can be made for it. */
export function useNewThreadPlace(thread: ComputeNewThread | null): ComputeThreadStart | null {
  const supported = useAtomValue(sandboxes.supportedAtom(thread?.environmentId ?? null));
  return useEnvironmentQuery(thread !== null && supported ? sandboxes.startAtom(thread) : null)
    .data;
}

/** The machines a new thread like this one can be given, or null where this person can give none. */
export function useStartMachines(
  thread: ComputeNewThreadModes | null,
): ComputeStartMachines | null {
  const allowed = useAtomValue(sandboxes.mayGiveMachineAtom(thread?.environmentId ?? null));
  return useEnvironmentQuery(
    thread !== null && allowed ? sandboxes.startMachinesAtom(thread) : null,
  ).data;
}
