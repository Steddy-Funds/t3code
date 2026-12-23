import { useAtom, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ComputeNewThread,
  type ComputeNewThreadModes,
  createComputeEnvironmentAtoms,
  createThreadSandboxAtoms,
} from "@t3tools/client-runtime/state/compute";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  type ComputeCaptureExceptions,
  type ComputeEligibility,
  type ComputeStartMachines,
  type ComputeThreadStart,
  type EnvironmentId,
  type OrchestrationV2Run,
  RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import { useEffect } from "react";
import { useGT } from "gt-react";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useQuietThreadShell, useThreadShell } from "./entities";
import { useEnvironmentIdentities, useEnvironmentProviders } from "./environments";
import { useLinkedEnvironments } from "./peerLinks";
import { environmentSummaries } from "./presentation";
import { useEnvironmentQuery, useEnvironmentQueryData } from "./query";
import { serverEnvironment } from "./server";
import { environmentThreadDetails } from "./threads";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: randomUUID,
});

type StartRun = Pick<OrchestrationV2Run, "id" | "status" | "startedAt" | "place">;
const NO_RUNS: ReadonlyArray<StartRun> = [];
const SENT_RUNS: ReadonlyArray<StartRun> = [
  { id: RunId.make("sent"), status: "preparing", startedAt: null, place: "sandbox" },
];

/** The last thread sent to a sandbox here, whose run this client may not have heard of yet. */
const sentToSandboxAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("compute:sent-to-sandbox"),
);
export const noteSentToSandbox = (threadRef: ScopedThreadRef) =>
  appAtomRegistry.set(sentToSandboxAtom, scopedThreadKey(threadRef));

const sandboxes = createThreadSandboxAtoms({
  compute: computeEnvironment,
  config: (environmentId) => serverEnvironment.configValueAtom(environmentId),
  runs: (ref) =>
    Atom.make(
      (get) =>
        get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ??
        (get(sentToSandboxAtom) === scopedThreadKey(ref) ? SENT_RUNS : NO_RUNS),
    ),
  registry: appAtomRegistry,
});

export const computeAdminAtom = sandboxes.adminAtom;
export const computeSwitchAtom = sandboxes.switchAtom;
export const computeReturnAtom = sandboxes.returnAtom;
export const computeOwnFolderAtom = sandboxes.ownFolderAtom;
export const allSandboxesAtom = sandboxes.allAtom;
export const readThreadSandboxed = sandboxes.read;
export const confirmThreadSandboxed = sandboxes.confirm;

/**
 * How many sandboxes a machine's threads have at a linked one, which end with that link. None where
 * this client may not know.
 */
export const readSandboxesAt = (environmentId: EnvironmentId, linked: EnvironmentId) =>
  appAtomRegistry.get(sandboxes.supportedAtom(environmentId))
    ? Effect.runPromise(
        AtomRegistry.getResult(appAtomRegistry, computeEnvironment.providers(environmentId)).pipe(
          Effect.map(({ providers }) =>
            providers.reduce(
              (sum, entry) => (entry.environmentId === linked ? sum + entry.running : sum),
              0,
            ),
          ),
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => 0),
        ),
      )
    : Promise.resolve(0);

export const readCanUseSandbox = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(sandboxes.usableAtom(environmentId));

const canRunElsewhereAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .computeElsewhere === true &&
      get(computeEnvironment.runElsewhere.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`compute:run-elsewhere:${environmentId}`)),
);

export const readCanRunElsewhere = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(canRunElsewhereAtom(environmentId));

export const useComputeProvidersSupported = (environmentId: EnvironmentId | null) =>
  useAtomValue(sandboxes.providersSupportedAtom(environmentId));

export const hasComputeSettingsAtom = Atom.make((get) =>
  get(environmentSummaries.identitiesAtom).some(({ environmentId }) =>
    get(sandboxes.supportedAtom(environmentId)),
  ),
).pipe(Atom.withLabel("compute:has-settings"));

/** Names the machine a sandbox runs on, which this client need not be connected to. */
export function useSandboxHostName(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const linked = useLinkedEnvironments(environmentId);
  const connected = useEnvironmentIdentities();
  return (host: EnvironmentId) =>
    connected.find((machine) => machine.environmentId === host)?.label ??
    linked.get(host) ??
    gt`Another machine`;
}

/** Names the agent that works in a thread. */
export function useThreadAgentName(threadRef: ScopedThreadRef) {
  const gt = useGT();
  const instanceId = useThreadShell(threadRef)?.modelSelection.instanceId;
  const provider = useEnvironmentProviders()
    .get(threadRef.environmentId)
    ?.find((candidate) => candidate.instanceId === instanceId);
  return provider ? resolveProviderInstanceDisplayName(provider) : gt`This agent`;
}

/** Whether the thread works in a sandbox, as far as this client has heard. False without a thread. */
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
export function useThreadCompute(threadRef: ScopedThreadRef | null) {
  const supported = useAtomValue(sandboxes.supportedAtom(threadRef?.environmentId ?? null));
  return useEnvironmentQueryData(
    threadRef !== null && supported
      ? computeEnvironment.binding({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );
}

/** Where a new thread like this one may run, or null where no sandbox can be made for it. */
export function useNewThreadPlace(thread: ComputeNewThread | null): ComputeThreadStart | null {
  const supported = useAtomValue(sandboxes.supportedAtom(thread?.environmentId ?? null));
  return useEnvironmentQueryData(thread !== null && supported ? sandboxes.startAtom(thread) : null);
}

/**
 * Where a new sandbox for a sandboxed thread can be made now. The server runs Git for each answer,
 * so ask only while it is shown.
 */
export function useNewSandboxOffer({ environmentId, threadId }: ScopedThreadRef) {
  const shell = useQuietThreadShell({ environmentId, threadId });
  return useEnvironmentQuery(
    shell &&
      sandboxes.startAtom({
        environmentId,
        projectId: shell.projectId,
        providerInstanceId: shell.modelSelection.instanceId,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
      }),
  );
}

/** The machines a new thread like this one can be given, or null where this person can give none. */
export function useStartMachines(
  thread: ComputeNewThreadModes | null,
): ComputeStartMachines | null {
  const allowed = useAtomValue(sandboxes.mayGiveMachineAtom(thread?.environmentId ?? null));
  return useEnvironmentQueryData(
    thread !== null && allowed ? sandboxes.startMachinesAtom(thread) : null,
  );
}

export type SandboxDialogStep =
  | "new"
  | "move"
  | "return"
  | "saved"
  | "commits"
  | "access"
  | { readonly kind: "approve"; readonly exceptions: ComputeCaptureExceptions }
  | { readonly kind: "reserve"; readonly option: ComputeEligibility };

export const sandboxDialog = createThreadDialog<SandboxDialogStep>("compute:dialog-thread");
export const openSandboxDialog = sandboxDialog.open;

/** Asks for one command that runs elsewhere while the thread stays. */
export const elsewhereDialog = createThreadDialog("compute:elsewhere-dialog");
export const openElsewhereDialog = (threadRef: ScopedThreadRef) => elsewhereDialog.open(threadRef);

/** Opens on a run of the thread. */
export const runDialog = createThreadDialog<RunId>("compute:run-dialog");
