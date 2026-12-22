import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { awaitBound, createComputeEnvironmentAtoms } from "@t3tools/client-runtime/state/compute";
import type {
  ComputeThreadStart,
  ComputeThreadStartInput,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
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
  }).pipe(Atom.withLabel(`mobile-compute:sandboxed:${threadKey}`)),
);

/** Whether the thread works in a sandbox, after the server's first answer. Rejects when none comes. */
export const confirmThreadSandboxed = async ({ environmentId, threadId }: ScopedThreadRef) =>
  appAtomRegistry.get(computeSupportedAtom(environmentId)) &&
  awaitBound(appAtomRegistry, computeEnvironment.binding({ environmentId, input: { threadId } }));

/** Whether the thread works in a sandbox, as far as this app has heard. False without a thread. */
export const useThreadSandboxed = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(threadSandboxedAtom(threadRef === null ? "" : scopedThreadKey(threadRef)));

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(computeSupportedAtom(environmentId));
  return useEnvironmentQuery(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  ).data;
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
  return useEnvironmentQuery(thread !== null && supported ? threadStartAtom(thread) : null).data;
}

/** When a sandbox's files were saved, or when it stopped. */
export const savedAtLabel = (atMs: number) =>
  new Date(atMs).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
