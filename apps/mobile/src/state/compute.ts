import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  computeRequestError,
  type ComputeNewThread,
  type ComputeNewThreadModes,
  createComputeEnvironmentAtoms,
  createThreadSandboxAtoms,
} from "@t3tools/client-runtime/state/compute";
import { runsWithDetails } from "@t3tools/client-runtime/state/compute-run";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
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
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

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
import { useAtomCommand } from "./use-atom-command";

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

/** Whether a machine's compute settings can be shown, as far as this app has heard. */
export const useComputeProvidersSupported = (environmentId: EnvironmentId) =>
  useAtomValue(sandboxes.providersSupportedAtom(environmentId));

/** The providers of one machine, and their settings for an administrator of it. */
export function useComputeProviders(environmentId: EnvironmentId) {
  const gt = useGT();
  const supported = useComputeProvidersSupported(environmentId);
  const query = useEnvironmentQuery(supported ? computeEnvironment.providers(environmentId) : null);
  return supported
    ? query
    : { ...query, error: gt`Connect this environment to change its settings.` };
}

const quiet = { reportFailure: false } as const;

/** What the compute settings ask of one machine. The page that asks shows why a request failed. */
export function useComputeProviderRequests(environmentId: EnvironmentId) {
  const test = useAtomCommand(computeEnvironment.testProvider, quiet);
  const save = useAtomCommand(computeEnvironment.saveProvider, quiet);
  const remove = useAtomCommand(computeEnvironment.removeProvider, quiet);
  const order = useAtomCommand(computeEnvironment.orderProviders, quiet);
  const setBudget = useAtomCommand(computeEnvironment.setBudget, quiet);
  type Input<Send extends (target: never) => unknown> = Parameters<Send>[0]["input"];
  return {
    testProvider: (input: Input<typeof test>) => test({ environmentId, input }),
    saveProvider: (input: Input<typeof save>) => save({ environmentId, input }),
    removeProvider: (input: Input<typeof remove>) => remove({ environmentId, input }),
    orderProviders: (input: Input<typeof order>) => order({ environmentId, input }),
    setBudget: (input: Input<typeof setBudget>) => setBudget({ environmentId, input }),
  };
}

/**
 * One request at a time, with the reason the last one failed. `copy` words the reasons the page
 * knows more about.
 */
export function useComputeRequest(copy?: (error: unknown) => string | null) {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async <A, E>(
    request: Promise<AtomCommandResult<A, E>>,
    onDone?: (value: A) => void,
  ) => {
    setPending(true);
    setError(null);
    const result = await request;
    setPending(false);
    if (result._tag === "Success") onDone?.(result.value);
    else setError(computeRequestError(result, m, copy));
    return result;
  };
  return { pending, error, send, clear: () => setError(null) };
}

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

/**
 * The files of the thread's sandbox that match `typed`, or null where its machine's are the ones to
 * show. The last ones stay until the next arrive.
 */
export function useSandboxFileSearch(
  threadRef: ScopedThreadRef | null,
  typed: string | null,
  limit: number,
) {
  const [found, search] = useAtom(sandboxes.fileSearchAtom(threadRef, limit));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the typed text to the shared search, which runs outside React
  useEffect(() => search(typed), [search, typed]);
  return found;
}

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
