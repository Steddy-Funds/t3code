import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  awaitBound,
  createComputeEnvironmentAtoms,
  createOpenThreadSandboxedAtom,
} from "@t3tools/client-runtime/state/compute";
import type {
  ComputeThreadStart,
  ComputeThreadStartInput,
  EnvironmentId,
  OrchestrationV2Run,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { randomUUID } from "../platform/native.ts";
import { useOptionalAtomValue } from "./optionalAtom.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadDetails } from "./threads.ts";

export const computeEnvironment = createComputeEnvironmentAtoms(connectionAtomRuntime, {
  newId: randomUUID,
});

/** Whether `environmentId` runs threads in sandboxes. No server without it is ever asked. */
const computeSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.computeV1 ===
      true,
  ).pipe(Atom.withLabel(`nitro-compute:supported:${environmentId}`)),
);

const NO_RUNS: ReadonlyArray<OrchestrationV2Run> = [];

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
  }).pipe(Atom.withLabel(`nitro-compute:sandboxed:${threadKey}`)),
);

/** Whether the thread works in a sandbox, as far as this app has heard. */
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
      (get) => get(environmentThreadDetails.quietThreadAtom(ref))?.projection.runs ?? NO_RUNS,
    ),
});

/** `useThreadSandboxed` for a thread that is open, also while its sandbox is being made. */
export const useOpenThreadSandboxed = (threadRef: ScopedThreadRef | null) =>
  useAtomValue(openThreadSandboxedAtom(threadRef === null ? "" : scopedThreadKey(threadRef)));

/** The thread's sandbox status, or null where sandboxes are unsupported or it is still loading. */
export function useThreadCompute({ environmentId, threadId }: ScopedThreadRef) {
  const supported = useAtomValue(computeSupportedAtom(environmentId));
  const status = useOptionalAtomValue(
    supported ? computeEnvironment.binding({ environmentId, input: { threadId } }) : null,
  );
  return status === null ? null : AsyncResult.getOrElse(status, () => null);
}

const threadStartAtom = ({
  environmentId,
  ...input
}: ComputeThreadStartInput & { readonly environmentId: EnvironmentId }) =>
  computeEnvironment.threadStart({ environmentId, input });

/** Where a new thread like this one may run, or null where no sandbox can be made for it. */
export function useNewThreadPlace(
  thread: (ComputeThreadStartInput & { readonly environmentId: EnvironmentId }) | null,
): ComputeThreadStart | null {
  const supported = useOptionalAtomValue(
    thread === null ? null : computeSupportedAtom(thread.environmentId),
  );
  const start = useOptionalAtomValue(thread !== null && supported ? threadStartAtom(thread) : null);
  return start === null ? null : AsyncResult.getOrElse(start, () => null);
}

/** When a sandbox's files were saved, or when it stopped. */
export const savedAtLabel = (atMs: number) =>
  new Date(atMs).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
