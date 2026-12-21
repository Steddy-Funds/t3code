import { createComputeEnvironmentAtoms } from "@t3tools/client-runtime/state/compute";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";
import { useEnvironmentQueryData } from "./query";
import { useAtomValue } from "@effect/atom-react";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: randomUUID,
});

/** Whether `environmentId` runs threads in sandboxes. No server without it is ever asked. */
export const computeSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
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

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(computeSupportedAtom(environmentId));
  return useEnvironmentQueryData(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
}

export const sandboxDialog = createThreadDialog("compute:dialog-thread");
export const openSandboxDialog = sandboxDialog.open;
