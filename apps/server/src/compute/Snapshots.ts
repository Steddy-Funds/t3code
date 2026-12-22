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
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { ThreadId } from "@t3tools/contracts";
import { childWork } from "./ChildWork.ts";
import { commitsOut } from "./Commits.ts";
import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import {
  failure,
  fingerprint,
  newReceipt,
  operationId,
  publicResult,
  readBinding,
  replay,
  required,
  sameTarget,
  sandboxScope,
  taskParent,
  written,
} from "./Core.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { parentUnsaved } from "./Start.ts";
import type { ControllerPorts } from "./Routing.ts";
import { captureExceptions, sortEntries } from "./workspace/Manifest.ts";
import {
  checkBound,
  isGone,
  matchesWorkspace,
  verifyAccess,
  workspaceAccess,
} from "./WorkspaceAccess.ts";

function summary(manifest: ComputeSnapshotManifest): ComputeSnapshotSummary {
  const { digest, workspaceId, revision, checkpointId, withheldCount, verifiedAtMs } = manifest;
  const { refsLeft } = manifest;
  return {
    ...(refsLeft && { refsLeft }),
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
  // The worker keeps only a workspace's last captured content, so a second capture, also one of a
  // subagent there, waits for the first download.
  const locks = new Map<ComputeWorkspaceId, Semaphore.Semaphore>();
  const lockOf = (id: ComputeWorkspaceId) => {
    const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
    locks.set(id, lock);
    return lock;
  };
  const { commits, bringCommits, noteWork, readCommits } = commitsOut(ports, lockOf);
  const saveFiles = Effect.fnUntraced(function* (actor: ComputeActor, input: ComputeCaptureInput) {
    const { binding } = (yield* readBinding(store, input.threadId)).status;
    if (!binding) return yield* captureOnce(actor, input);
    const exit = yield* Effect.exit(
      lockOf(binding.workspaceId).withPermit(captureOnce(actor, input)),
    );
    // A capture that needs a decision still leaves the commits readable. A lost sandbox does not.
    if (Option.getOrNull(Exit.findErrorOption(exit))?.code !== "unavailable")
      yield* noteWork(actor, input).pipe(
        Effect.catch(({ code, reason }) =>
          Effect.logDebug("Sandbox commits not read", { threadId: input.threadId, code, reason }),
        ),
      );
    return yield* exit;
  }, publicResult);
  const capture = Effect.fnUntraced(function* (actor: ComputeActor, input: ComputeCaptureInput) {
    const result = yield* saveFiles(actor, input);
    if (result.kind === "approval" && actor.kind !== "client")
      return yield* failure("approval_required", "workspace");
    return result;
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
    const approved = previous?.entries ?? [];
    const savedAtMs = yield* Clock.currentTimeMillis;
    let exceptions = input.exceptions ?? captureExceptions(approved);
    const access = workspaceAccess(ports, actor, authority, binding, "capture");
    const request = () =>
      ports.workspaces.capture(access, { ...input, ...(exceptions ? { exceptions } : {}) });
    let result = yield* request();
    if ("paths" in result && !input.exceptions) {
      // Some of them may be gone since. The digest shows whether the rest is unchanged.
      const { digest, paths } = result;
      const rest = captureExceptions(
        approved.filter((entry) =>
          paths.some(({ root, path }) => root === entry.root && path === entry.path),
        ),
      );
      if (rest?.digest === digest) {
        exceptions = rest;
        result = yield* request();
      }
    }
    if ("paths" in result) return { kind: "approval", exceptions: result };
    if (actor.kind !== "client" && previous && content(previous) === content(result)) {
      const { row, status } = yield* readBinding(store, threadId, bindingRevision);
      if (row) yield* store.bindings.replace({ ...status, savedAtMs }, row.version);
      return { kind: "captured", snapshot: summary(previous) };
    }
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
            { ...status, savedAtMs, binding: { ...binding, snapshotDigest: result.digest } },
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
  const saveParent = Effect.fnUntraced(function* (threadId: ThreadId) {
    const parentId = yield* taskParent(store, threadId);
    if (!parentId || (yield* readBinding(store, threadId)).status.binding) return null;
    const { status } = yield* readBinding(store, parentId);
    if (!status.binding) return null;
    if (yield* isGone(store, status.binding))
      return { digest: status.binding.snapshotDigest ?? (yield* failure("not_found", "digest")) };
    return yield* saveFiles(
      { kind: "thread", threadId: parentId },
      {
        threadId: parentId,
        bindingRevision: status.revision,
        clientRequestId: operationId(),
      },
    );
  }, publicResult);
  const parentFiles = Effect.fn("ComputeService.parentFiles")(function* (threadId: ThreadId) {
    const saved = yield* saveParent(threadId).pipe(
      Effect.tapError(({ code, reason }) =>
        Effect.logWarning("Could not save the parent's files", { threadId, code, reason }),
      ),
      Effect.mapError((error) => parentUnsaved(error)),
    );
    if (!saved || "digest" in saved) return saved?.digest ?? null;
    if (saved.kind === "captured") return saved.snapshot.digest;
    const paths = saved.exceptions.paths.map(({ path }) => path);
    return yield* parentUnsaved(failure("approval_required", "workspace"), paths);
  });
  const bringChildWork = childWork(ports, { lockOf, capture, bringCommits, readCommits });
  return { parentFiles, capture, commits, bringCommits, bringChildWork, snapshot, runRecord };
}
