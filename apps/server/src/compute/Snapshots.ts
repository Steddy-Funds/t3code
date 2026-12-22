import type {
  ComputeCaptureInput,
  ComputeCaptureResult,
  ComputeFailure,
  ComputeOffloadInput,
  ComputeRunInput,
  ComputeSnapshotInput,
  ComputeSnapshotManifest,
  ComputeSnapshotSummary,
  ComputeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import {
  failure,
  fingerprint,
  newReceipt,
  openThread,
  publicResult,
  readBinding,
  replay,
  required,
  sameTarget,
  sandboxScope,
  written,
} from "./Core.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import type { ControllerPorts } from "./Routing.ts";
import { captureExceptions, sortEntries } from "./workspace/Manifest.ts";
import { checkBound, matchesWorkspace, verifyAccess, workspaceAccess } from "./WorkspaceAccess.ts";

function summary(manifest: ComputeSnapshotManifest): ComputeSnapshotSummary {
  const { digest, workspaceId, revision, checkpointId, withheldCount, verifiedAtMs } = manifest;
  return {
    digest,
    workspaceId,
    revision,
    checkpointId,
    withheldCount,
    verifiedAtMs,
    pathCount: manifest.entries.length,
  };
}

/** What was captured. The revision alone makes each manifest of an untouched workspace new. */
const content = ({ bases, entries, withheld, withheldCount }: ComputeSnapshotManifest) =>
  fingerprint([bases, sortEntries(entries), withheld, withheldCount]);

export const restoreOffload = Effect.fn("ComputeController.restoreOffload")(function* (
  ports: ControllerPorts,
  actor: ComputeActor,
  authority: ComputeAuthority,
  input: ComputeOffloadInput,
  workspaceId: ComputeWorkspaceId,
) {
  const { target, snapshotDigest } = input;
  const binding = yield* checkBound(ports, authority, input.bindingRevision);
  const scope = sandboxScope(authority, target, "offload");
  if (
    !scope ||
    !sandboxScope(authority, binding.target, "offload") ||
    sameTarget(target, binding.target)
  )
    return yield* failure("denied", "grant");
  const { value: manifest } = yield* required(
    yield* ports.store.snapshots.get(snapshotDigest),
    "digest",
  );
  if (
    binding.snapshotDigest !== snapshotDigest ||
    (yield* ports.store.workspaces.get(binding.workspaceId))?.value.snapshotDigest !==
      manifest.digest ||
    fingerprint(manifest.bases.map((b) => b.root)) !== fingerprint(scope.roots)
  )
    return yield* failure("snapshot_mismatch", "workspace");
  const checked = yield* verifyAccess(ports, authority, target, input.holdId);
  const copy = {
    ...binding,
    target,
    workspaceId,
    roots: scope.roots,
    provider: checked.target.provider,
    environmentId: checked.target.environmentId,
  };
  const access = workspaceAccess(ports, actor, authority, copy, "offload");
  const workspace = yield* ports.workspaces.restore(access, manifest);
  if (!matchesWorkspace(copy, workspace) || workspace.snapshotDigest !== snapshotDigest)
    return yield* failure("snapshot_mismatch", "digest");
  yield* written(yield* ports.store.workspaces.insert(workspace));
}, publicResult);

export function snapshots(ports: ControllerPorts) {
  const { store, policy } = ports;
  // The worker keeps only its last capture's content, so a second one waits for the first download.
  const locks = new Map<ThreadId, Semaphore.Semaphore>();
  const capture = (actor: ComputeActor, input: ComputeCaptureInput) =>
    Effect.suspend(() => {
      const lock = locks.get(input.threadId) ?? Semaphore.makeUnsafe(1);
      locks.set(input.threadId, lock);
      return lock.withPermit(captureOnce(actor, input));
    });
  const captureOnce = Effect.fn("ComputeService.capture")(function* (
    actor: ComputeActor,
    input: ComputeCaptureInput,
  ): Effect.fn.Return<ComputeCaptureResult, ComputeStoreError | ComputeFailure> {
    const { threadId, bindingRevision } = input;
    if (input.exceptions && actor.kind !== "client") return yield* failure("denied", "permission");
    const authority = yield* policy.resolve(actor, threadId);
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const scope = sandboxScope(authority, binding.target, "capture");
    if (!scope || !binding.roots.every((root) => scope.roots.includes(root)))
      return yield* failure("denied", "grant");
    const receipt = yield* newReceipt(authority.namespace, "capture", input);
    const old = yield* replay(store, receipt);
    if (old?.snapshotDigest) {
      const { value } = yield* required(yield* store.snapshots.get(old.snapshotDigest), "digest");
      return { kind: "captured", snapshot: summary(value) };
    }
    const previous = binding.snapshotDigest
      ? (yield* store.snapshots.get(binding.snapshotDigest))?.value
      : undefined;
    // What a person approved for the last snapshot stays approved while it is exactly the same.
    const exceptions = input.exceptions ?? (previous && captureExceptions(previous.entries));
    const access = workspaceAccess(ports, actor, authority, binding, "capture");
    const result = yield* ports.workspaces.capture(access, {
      ...input,
      ...(exceptions ? { exceptions } : {}),
    });
    if ("paths" in result) {
      if (actor.kind !== "client") return yield* failure("approval_required", "workspace");
      return { kind: "approval", exceptions: result };
    }
    if (actor.kind !== "client" && previous && content(previous) === content(result))
      return { kind: "captured", snapshot: summary(previous) };
    if (
      result.workspaceId !== binding.workspaceId ||
      result.policyRevision !== authority.policyRevision ||
      fingerprint(result.bases.map((b) => b.root)) !== fingerprint(binding.roots) ||
      result.entries.some(
        (entry) =>
          entry.root >= binding.roots.length ||
          (entry.approval === "exception" &&
            !exceptions?.paths.some((p) => p.root === entry.root && p.path === entry.path)),
      )
    )
      return yield* failure("snapshot_mismatch", "workspace");
    yield* store.transaction(
      Effect.gen(function* () {
        const live = yield* policy.resolve(actor, threadId);
        if (live.policyRevision !== authority.policyRevision)
          return yield* failure("denied", "policy");
        yield* openThread(store, threadId);
        const { row, status } = yield* readBinding(store, threadId, bindingRevision);
        if (
          !row ||
          status.binding?.state !== "bound" ||
          binding.snapshotDigest !== status.binding.snapshotDigest
        )
          return yield* failure("stale_binding", "workspace");
        const workspace = yield* required(
          yield* store.workspaces.get(binding.workspaceId),
          "workspace",
        );
        if (workspace.value.revision >= result.revision)
          return yield* failure("stale_binding", "workspace");
        yield* written(yield* store.snapshots.insert(result));
        yield* written(
          yield* store.workspaces.replace(
            { ...workspace.value, revision: result.revision, snapshotDigest: result.digest },
            workspace.version,
          ),
        );
        yield* written(
          yield* store.bindings.replace(
            { ...status, binding: { ...binding, snapshotDigest: result.digest } },
            row.version,
          ),
        );
        yield* written(
          yield* store.operations.insert({
            ...receipt,
            state: "succeeded",
            snapshotDigest: result.digest,
          }),
        );
      }),
    );
    return { kind: "captured", snapshot: summary(result) };
  }, publicResult);

  const snapshot = Effect.fn("ComputeService.snapshot")(function* (
    actor: ComputeActor,
    input: ComputeSnapshotInput,
  ) {
    const authority = yield* policy.resolve(actor, input.threadId);
    const {
      status: { binding },
    } = yield* readBinding(store, input.threadId);
    if (!binding || !sandboxScope(authority, binding.target, "capture"))
      return yield* failure("denied", "grant");
    const { value } = yield* required(yield* store.snapshots.get(input.digest), "digest");
    if (value.workspaceId !== binding.workspaceId && input.digest !== binding.snapshotDigest)
      return yield* failure("denied", "workspace");
    return {
      snapshot: summary(value),
      entries: value.entries.slice(input.offset, input.offset + input.limit),
      withheld: value.withheld.slice(0, 100),
    };
  }, publicResult);

  const runRecord = Effect.fn("ComputeService.runRecord")(function* (
    actor: ComputeActor,
    input: ComputeRunInput,
  ) {
    yield* policy.resolve(actor, input.threadId);
    const { value } = yield* required(yield* store.runs.get(input.attemptId));
    if (value.threadId !== input.threadId) return yield* failure("denied", "permission");
    return value;
  }, publicResult);
  return { capture, snapshot, runRecord };
}
