import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  awaitBound,
  createComputeEnvironmentAtoms,
  createOpenThreadSandboxedAtom,
} from "@t3tools/client-runtime/state/compute";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  AuthComputeAdminScope,
  type ComputeThreadStart,
  type ComputeThreadStartInput,
  type EnvironmentId,
  type OrchestrationV2Run,
  RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentIdentities } from "./environments";
import { useLinkedEnvironments } from "./peerLinks";
import { environmentSummaries } from "./presentation";
import { useEnvironmentQueryData } from "./query";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";
import { environmentThreadDetails } from "./threads";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: randomUUID,
});

/** Whether `environmentId` runs threads in sandboxes. No server without it is ever asked. */
const computeSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.computeV1 ===
      true,
  ).pipe(Atom.withLabel(`compute:supported:${environmentId}`)),
);

const canUseSandboxAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(computeSupportedAtom(environmentId)) &&
      get(computeEnvironment.bind.permissionAtom(environmentId)),
  ).pipe(Atom.withLabel(`compute:usable:${environmentId}`)),
);

export const readCanUseSandbox = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(canUseSandboxAtom(environmentId));

/** Whether this connection administers sandboxes there. */
export const computeAdminAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(computeSupportedAtom(environmentId)) && get(computeEnvironment.adminAtom(environmentId)),
  ).pipe(Atom.withLabel(`compute:admin:${environmentId}`)),
);

/** The servers with sandbox settings: to change, or to read there that an administrator can. */
export const sandboxSettingsEnvironmentIdsAtom = Atom.make((get) =>
  get(environmentSummaries.identitiesAtom).flatMap(({ environmentId }) =>
    get(computeSupportedAtom(environmentId)) &&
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
export function useSandboxHostName(environmentId: EnvironmentId) {
  const gt = useGT();
  const linked = useLinkedEnvironments(environmentId);
  const connected = useEnvironmentIdentities();
  return (host: EnvironmentId) =>
    connected.find((machine) => machine.environmentId === host)?.label ??
    linked.get(host) ??
    gt`Another machine`;
}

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

const threadSandboxedAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(threadKey);
    if (ref === null || !get(computeSupportedAtom(ref.environmentId))) return false;
    const status = get(
      computeEnvironment.binding({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId },
      }),
    );
    // A failed reread keeps the last answer: a dropped connection never puts the thread back here.
    return Option.exists(AsyncResult.value(status), ({ binding }) => binding !== null);
  }).pipe(Atom.withLabel(`compute:sandboxed:${threadKey}`)),
);

/** Whether the thread works in a sandbox, as far as this client has heard. */
export const readThreadSandboxed = (threadRef: ScopedThreadRef) =>
  appAtomRegistry.get(threadSandboxedAtom(scopedThreadKey(threadRef)));

/** `readThreadSandboxed`, after the server's first answer. Rejects when none comes. */
export const confirmThreadSandboxed = async ({ environmentId, threadId }: ScopedThreadRef) =>
  appAtomRegistry.get(computeSupportedAtom(environmentId)) &&
  awaitBound(appAtomRegistry, computeEnvironment.binding({ environmentId, input: { threadId } }));

/** `readThreadSandboxed`, kept current. False without a thread. */
export const useThreadSandboxed = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(threadSandboxedAtom(threadRef === null ? "" : scopedThreadKey(threadRef)));

const openThreadSandboxedAtom = createOpenThreadSandboxedAtom({
  supported: computeSupportedAtom,
  binding: ({ environmentId, threadId }) =>
    computeEnvironment.binding({ environmentId, input: { threadId } }),
  runs: (ref) =>
    Atom.make(
      (get) =>
        get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ??
        (get(sentToSandboxAtom) === scopedThreadKey(ref) ? SENT_RUNS : NO_RUNS),
    ),
});

/** `useThreadSandboxed` for a thread that is open, also while its sandbox is being made. */
export const useOpenThreadSandboxed = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(openThreadSandboxedAtom(threadRef === null ? "" : scopedThreadKey(threadRef)));

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(computeSupportedAtom(environmentId));
  return useEnvironmentQueryData(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
}

const threadStartAtom = ({
  environmentId,
  ...input
}: ComputeThreadStartInput & { readonly environmentId: EnvironmentId }) =>
  computeEnvironment.threadStart({ environmentId, input });

const unsupportedAtom = Atom.make(false);

/** Where a new thread like this one may run, or null where no sandbox can be made for it. */
export function useNewThreadPlace(
  thread: (ComputeThreadStartInput & { readonly environmentId: EnvironmentId }) | null,
): ComputeThreadStart | null {
  const supported = useAtomValue(
    thread === null ? unsupportedAtom : computeSupportedAtom(thread.environmentId),
  );
  return useEnvironmentQueryData(thread !== null && supported ? threadStartAtom(thread) : null);
}

export const sandboxDialog = createThreadDialog<"move" | "return" | "commits">(
  "compute:dialog-thread",
);
export const openSandboxDialog = sandboxDialog.open;
