import { useAtomValue } from "@effect/atom-react";
import {
  type ComputeNewThread,
  type ComputeNewThreadModes,
  createComputeEnvironmentAtoms,
  createThreadSandboxAtoms,
} from "@t3tools/client-runtime/state/compute";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  ComputeStartMachines,
  ComputeThreadStart,
  OrchestrationV2Run,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useMessages } from "../i18n/messages.ts";
import { randomUUID } from "../platform/native.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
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
export const readThreadSandboxed = sandboxes.read;
export const confirmThreadSandboxed = sandboxes.confirm;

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

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(sandboxes.supportedAtom(environmentId));
  const status = useOptionalAtomValue(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
  return status === null ? null : AsyncResult.getOrElse(status, () => null);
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
