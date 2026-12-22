import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ComputeNewThread,
  createComputeEnvironmentAtoms,
  createThreadSandboxAtoms,
} from "@t3tools/client-runtime/state/compute";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  AuthComputeAdminScope,
  type ComputeCaptureExceptions,
  type ComputeThreadStart,
  type EnvironmentId,
  type OrchestrationV2Run,
  RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useThreadShell } from "./entities";
import { useEnvironmentIdentities, useEnvironmentProviders } from "./environments";
import { useLinkedEnvironments } from "./peerLinks";
import { environmentSummaries } from "./presentation";
import { useEnvironmentQueryData } from "./query";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";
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
export const allSandboxesAtom = sandboxes.allAtom;
export const readThreadSandboxed = sandboxes.read;
export const confirmThreadSandboxed = sandboxes.confirm;

const canUseSandboxAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(sandboxes.supportedAtom(environmentId)) &&
      get(computeEnvironment.bind.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`compute:usable:${environmentId}`)),
);

export const readCanUseSandbox = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(canUseSandboxAtom(environmentId));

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

/** The servers with sandbox settings: to change, or to read there that an administrator can. */
export const sandboxSettingsEnvironmentIdsAtom = Atom.make((get) =>
  get(environmentSummaries.identitiesAtom).flatMap(({ environmentId }) =>
    get(sandboxes.supportedAtom(environmentId)) &&
    (get(computeEnvironment.setBudget.permissionAtom(environmentId)) ||
      sessionDeniesScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthComputeAdminScope,
      ))
      ? [environmentId]
      : [],
  ),
).pipe(Atom.withLabel("compute:settings-environments"));

/** The first server's section is the one the settings search opens. */
export const useSandboxSettingsId = (environmentId: EnvironmentId) =>
  useAtomValue(sandboxSettingsEnvironmentIdsAtom)[0] === environmentId
    ? "sandboxes"
    : `sandboxes-${environmentId}`;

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

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(sandboxes.supportedAtom(environmentId));
  return useEnvironmentQueryData(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
}

/** Where a new thread like this one may run, or null where no sandbox can be made for it. */
export function useNewThreadPlace(thread: ComputeNewThread | null): ComputeThreadStart | null {
  const supported = useAtomValue(sandboxes.supportedAtom(thread?.environmentId ?? null));
  return useEnvironmentQueryData(thread !== null && supported ? sandboxes.startAtom(thread) : null);
}

export const sandboxDialog = createThreadDialog<
  | "move"
  | "return"
  | "commits"
  | { readonly kind: "approve"; readonly exceptions: ComputeCaptureExceptions }
>("compute:dialog-thread");
export const openSandboxDialog = sandboxDialog.open;

/** Asks for one command that runs elsewhere while the thread stays. */
export const elsewhereDialog = createThreadDialog("compute:elsewhere-dialog");
export const openElsewhereDialog = (threadRef: ScopedThreadRef) => elsewhereDialog.open(threadRef);

/** Opens on a run of the thread. */
export const runDialog = createThreadDialog<RunId>("compute:run-dialog");
