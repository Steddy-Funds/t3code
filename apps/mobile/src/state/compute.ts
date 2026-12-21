import { useAtomValue } from "@effect/atom-react";
import { createComputeEnvironmentAtoms } from "@t3tools/client-runtime/state/compute";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: uuidv4,
});

/** Whether `environmentId` runs threads in sandboxes. No server without it is ever asked. */
const computeSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.computeV1 ===
      true,
  ).pipe(Atom.withLabel(`mobile-compute:supported:${environmentId}`)),
);

/** Whether the thread works in a sandbox, as far as this app has heard. */
export function readThreadSandboxed({ environmentId, threadId }: ScopedThreadRef): boolean {
  if (!appAtomRegistry.get(computeSupportedAtom(environmentId))) return false;
  const status = appAtomRegistry.get(
    computeEnvironment.binding({ environmentId, input: { threadId } }),
  );
  return AsyncResult.isSuccess(status) && status.value.binding !== null;
}

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(computeSupportedAtom(environmentId));
  return useEnvironmentQuery(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  ).data;
}
