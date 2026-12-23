import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  computeErrorMessage,
  type ComputeNewThread,
  computeRequestError,
  type ComputeNewThreadModes,
  createComputeEnvironmentAtoms,
  createThreadSandboxAtoms,
} from "@t3tools/client-runtime/state/compute";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  type AtomCommand,
  type AtomCommandResult,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ComputeStartMachines,
  ComputeThreadStart,
  EnvironmentId,
  OrchestrationV2Run,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import { environmentPresentations } from "./environments.ts";
import { formatQueryError } from "./forge.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
import { peerLinkEnvironment } from "./peerLinks.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadDetails, environmentThreadShells } from "./threads.ts";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: randomUUID,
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

export const allSandboxesAtom = sandboxes.allAtom;
export const computeAdminAtom = sandboxes.adminAtom;
export const canUseSandboxAtom = sandboxes.usableAtom;
export const computeSwitchAtom = sandboxes.switchAtom;
export const computeReturnAtom = sandboxes.returnAtom;
export const readThreadSandboxed = sandboxes.read;
export const confirmThreadSandboxed = sandboxes.confirm;

/** Whether a machine's compute settings can be shown, as far as this app has heard. */
export const useComputeProvidersSupported = (environmentId: EnvironmentId) =>
  useAtomValue(sandboxes.providersSupportedAtom(environmentId));

/** The providers of one machine, and their settings for an administrator of it. */
export function useComputeProviders(environmentId: EnvironmentId) {
  const m = useMessages();
  const supported = useComputeProvidersSupported(environmentId);
  const atom = computeEnvironment.providers(environmentId);
  const result = useOptionalAtomValue(supported ? atom : null);
  return {
    data: result === null ? null : AsyncResult.getOrElse(result, () => null),
    error: !supported
      ? m(msg("Connect this environment to change its settings."))
      : result?._tag === "Failure"
        ? formatQueryError(result.cause)
        : null,
    refresh: () => appAtomRegistry.refresh(atom),
  };
}

/** What the compute settings ask of one machine. The page that asks shows why a request failed. */
export function computeProviderRequests(environmentId: EnvironmentId) {
  const ask =
    <I, A, E>(
      command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: I }, A, E>,
    ) =>
    (input: I) =>
      runAtomCommand(appAtomRegistry, command, { environmentId, input }, { reportFailure: false });
  return {
    testProvider: ask(computeEnvironment.testProvider),
    saveProvider: ask(computeEnvironment.saveProvider),
    removeProvider: ask(computeEnvironment.removeProvider),
    orderProviders: ask(computeEnvironment.orderProviders),
    setBudget: ask(computeEnvironment.setBudget),
  };
}

/** One request at a time, with the reason the last one failed. */
export function useComputeRequest() {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async <A, E>(
    request: Promise<AtomCommandResult<A, E>>,
    onDone?: (value: A) => void,
    /** Words the reasons the page knows more about. */
    copy?: (error: unknown) => string | null,
  ) => {
    setPending(true);
    setError(null);
    const result = await request;
    setPending(false);
    if (result._tag === "Success") onDone?.(result.value);
    else setError(computeRequestError(result, m, copy));
    return result;
  };
  return { pending, error, send };
}

/** Names the machines sandboxes run on, which this app need not be connected to. */
export function useSandboxHostName(environmentId: EnvironmentId) {
  const m = useMessages();
  const connected = useAtomValue(environmentPresentations.presentationsAtom);
  const names = useOptionalAtomValue(
    offersLinkedEnvironments(connected.get(environmentId)?.serverConfig)
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const links = names === null ? null : AsyncResult.getOrElse(names, () => null);
  return (host: EnvironmentId) =>
    connected.get(host)?.entry.target.label ??
    links?.links.find((link) => link.environmentId === host)?.label ??
    m(msg("Another machine"));
}

/** Names the agent that works in a thread. */
export function useThreadAgentName(threadRef: ScopedThreadRef) {
  const m = useMessages();
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const instanceId = shell?.modelSelection.instanceId;
  const provider = useAtomValue(
    serverEnvironment.providersValueAtom(threadRef.environmentId),
  )?.find((candidate) => candidate.instanceId === instanceId);
  return provider ? resolveProviderInstanceDisplayName(provider) : m(msg("This agent"));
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
  useEffect(() => search(typed), [search, typed]);
  return found;
}

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(sandboxes.supportedAtom(environmentId));
  const status = useOptionalAtomValue(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
  return status === null ? null : AsyncResult.getOrElse(status, () => null);
}

/** Why `useThreadCompute` has no status, or null, and a way to ask again. */
export function useThreadComputeFailure({ environmentId, threadId }: ScopedThreadRef) {
  const m = useMessages();
  const atom = computeEnvironment.binding({ environmentId, input: { threadId } });
  const read = useAtomValue(atom);
  return {
    error: read._tag === "Failure" ? computeErrorMessage(Cause.squash(read.cause), m) : null,
    pending: read.waiting,
    refresh: useAtomRefresh(atom),
  };
}

/**
 * Where a new sandbox for a sandboxed thread can be made now. The server runs Git for each answer,
 * so ask only while it is shown.
 */
export function useNewSandboxOffer(threadRef: ScopedThreadRef | null) {
  const shell = useOptionalAtomValue(
    threadRef && environmentThreadShells.quietThreadShellAtom(threadRef),
  );
  return useOptionalAtomValue(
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
  const start = useOptionalAtomValue(
    thread !== null && supported ? sandboxes.startAtom(thread) : null,
  );
  return start === null ? null : AsyncResult.getOrElse(start, () => null);
}

/** The machines a new thread like this one can be given, or null where this person can give none. */
export function useStartMachines(
  thread: ComputeNewThreadModes | null,
): ComputeStartMachines | null {
  const allowed = useAtomValue(sandboxes.mayGiveMachineAtom(thread?.environmentId ?? null));
  const offer = useOptionalAtomValue(
    thread !== null && allowed ? sandboxes.startMachinesAtom(thread) : null,
  );
  return offer === null ? null : AsyncResult.getOrElse(offer, () => null);
}
