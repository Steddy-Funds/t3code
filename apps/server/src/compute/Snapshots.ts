import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureInput,
  ComputeCaptureResult,
  ComputeFailure,
  ComputeOffloadInput,
  ComputeSaveProblem,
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
  commandRoot,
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
import { deployments, type Starts } from "./Deploy.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import type { ByUser } from "./Dispatch.ts";
import type { jobs } from "./Jobs.ts";
import { offloadWork, type jobFiles } from "./OffloadWork.ts";
import { parentUnsaved } from "./Start.ts";
import type { ControllerPorts } from "./Routing.ts";
import {
  ASKED,
  BETWEEN,
  EMPTY,
  isTold,
  longestSave,
  QUICK,
  RECLAIM,
  UNATTENDED,
} from "./workspace/AutoCapture.ts";
import { allLeftOut, KeptPatience, PATIENT } from "./workspace/Kept.ts";
import { approvedIn, contentDigest, sortEntries, wasShown } from "./workspace/Manifest.ts";
import {
  checkBound,
  hidesFrom,
  isGone,
  matchesWorkspace,
  verifyAccess,
  workspaceAccess,
} from "./WorkspaceAccess.ts";

function summary(manifest: ComputeSnapshotManifest): ComputeSnapshotSummary {
  const { digest, workspaceId, revision, withheldCount, verifiedAtMs } = manifest;
  const { refsLeft } = manifest;
  const leftOut = allLeftOut(manifest);
  return {
    ...(refsLeft && { refsLeft }),
    ...(leftOut && { leftOut }),
    digest,
    workspaceId,
    revision,
    withheldCount,
    verifiedAtMs,
    pathCount: manifest.entries.length,
  };
}

const filesOf = (
  { bases, entries, withheld, withheldCount, kept }: ComputeSnapshotManifest,
  without: ReadonlyArray<{ readonly root: number; readonly path: string }>,
) =>
  fingerprint([
    bases,
    sortEntries(entries.filter((entry) => !without.some(isAt(entry)))),
    withheld,
    withheldCount,
    kept,
  ]);

const isAt = (at: { readonly root: number; readonly path: string }) => (file: typeof at) =>
  file.root === at.root && file.path === at.path;

/** The files `previous` has that `next` leaves out for a saved value. */
const lostFiles = (previous: ComputeSnapshotManifest, { leftOut }: ComputeSnapshotManifest) => {
  const held = leftOut?.files.filter(({ savedValue }) => savedValue) ?? [];
  return previous.entries.filter((entry) => entry.value.kind === "file" && held.some(isAt(entry)));
};

/** Null where the thread changed its sandbox or its rights meanwhile. */
function problemOf({ code, reason }: ComputeFailure): ComputeSaveProblem["reason"] | null {
  if (code === "stale_binding" || code === "request_conflict") return null;
  if (code === "denied" && reason !== "roots") return null;
  if (reason === "merge" || reason === "submodule") return reason;
  return code === "invalid_request" && reason === "quota" ? "size" : "other";
}

export const restoreOffload = Effect.fn("ComputeController.restoreOffload")(function* (
  ports: ControllerPorts,
  actor: ComputeActor,
  authority: ComputeAuthority,
  input: ComputeOffloadInput,
  workspaceId: ComputeWorkspaceId,
  /** A person's command has a folder of its own, so it takes no other files' place. */
  how: ReturnType<typeof jobFiles>["keep"] | ByUser,
) {
  // A thread on this machine has no binding to take its files from.
  const keep = typeof how === "function" ? how : null;
  const here = typeof how === "function" ? undefined : how.here;
  const { target, snapshotDigest, threadId } = input;
  const binding = here ? null : yield* checkBound(ports, authority, input.bindingRevision);
  const scope = sandboxScope(authority, target, "offload");
  if (
    !scope ||
    (binding &&
      (!sandboxScope(authority, binding.target, "offload") || sameTarget(target, binding.target)))
  )
    return yield* failure("denied", "grant");
  const { value: manifest } = yield* required(
    yield* ports.store.snapshots.get(snapshotDigest),
    "digest",
  );
  if (
    (binding && binding.snapshotDigest !== snapshotDigest) ||
    manifest.bases.length !== scope.roots.length
  )
    return yield* failure("snapshot_mismatch", "workspace");
  const checked = yield* verifyAccess(ports, authority, target, input.holdId);
  const copy: ComputeBinding = {
    ...(binding ?? {
      threadId,
      revision: input.bindingRevision,
      state: "bound" as const,
      policyRevision: authority.policyRevision,
      snapshotDigest,
      skillDigest: null,
    }),
    target,
    workspaceId,
    roots: keep ? scope.roots : scope.roots.map((root) => commandRoot(root, workspaceId)),
    provider: checked.target.provider,
    environmentId: checked.target.environmentId,
  };
  const access = workspaceAccess(ports, actor, authority, copy, "offload");
  if (keep) yield* keep(actor, authority, copy, "offload");
  // What a job wrote to the `keep` folder would not come back, so it gets none.
  const { kept: _, ...project } = manifest;
  const workspace = yield* ports.workspaces.restore(access, project);
  if (!matchesWorkspace(copy, workspace) || workspace.snapshotDigest !== snapshotDigest)
    return yield* failure("snapshot_mismatch", "digest");
  // The job's own changes are those since this snapshot.
  yield* written(
    yield* ports.store.workspaces.insert({ ...workspace, parentSnapshot: snapshotDigest }),
  );
}, publicResult);

const within = <A, E, R>(durationMs: number, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: durationMs,
      orElse: () => Effect.fail(failure("unavailable", "channel")),
    }),
  );

const isBetween = (actor: ComputeActor, { clientRequestId }: ComputeCaptureInput) =>
  actor.kind === "t3" && clientRequestId.startsWith(BETWEEN);

export function snapshots(
  ports: ControllerPorts,
  jobAccess: ReturnType<typeof jobs>["access"],
  files: ReturnType<typeof jobFiles>,
  starts: Starts,
) {
  const { store, policy } = ports;
  // The worker keeps only a workspace's last captured content, so a second capture, also one of a
  // subagent there, waits for the first download.
  const locks = new Map<ComputeWorkspaceId, Semaphore.Semaphore>();
  const lockOf = (id: ComputeWorkspaceId) => {
    const lock = locks.get(id) ?? Semaphore.makeUnsafe(1);
    locks.set(id, lock);
    return lock;
  };
  const saving = new Set<{ readonly targetId: string }>();
  const { commits, bringCommits, noteWork, readCommits } = commitsOut(ports, lockOf);
  const saveFiles = Effect.fnUntraced(function* (actor: ComputeActor, input: ComputeCaptureInput) {
    const { binding } = (yield* readBinding(store, input.threadId)).status;
    if (!binding) return yield* captureOnce(actor, input);
    const startedAtMs = yield* Clock.currentTimeMillis;
    const { targetId } = binding.target;
    const between = isBetween(actor, input);
    const save = Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (between && [...saving].some((other) => other.targetId === targetId))
          return Effect.fail(failure("unavailable", "workspace"));
        const entry = { targetId };
        saving.add(entry);
        return Effect.succeed(entry);
      }),
      () => lockOf(binding.workspaceId).withPermit(captureOnce(actor, input)),
      (entry) => Effect.sync(() => saving.delete(entry)),
    );
    const exit = yield* Effect.exit(actor.kind === "client" ? save : within(longestSave, save));
    // The turn goes on, and its own save tells how it went.
    if (between) return yield* exit;
    // A capture that needs a decision still leaves the commits readable. A lost sandbox does not.
    if (Option.getOrNull(Exit.findErrorOption(exit))?.code !== "unavailable")
      yield* within(60_000, noteWork(actor, input)).pipe(
        Effect.catch(({ code, reason }) =>
          Effect.logDebug("Sandbox commits not read", { threadId: input.threadId, code, reason }),
        ),
      );
    const failed = Option.getOrNull(Exit.findErrorOption(exit));
    if (failed) yield* noteProblem(input.threadId, failed, startedAtMs);
    return yield* exit;
  }, publicResult);
  /** A save that nobody asked for fails without a word, so the thread says it. */
  const noteProblem = Effect.fnUntraced(function* (
    threadId: ThreadId,
    failed: ComputeFailure,
    startedAtMs: number,
  ) {
    const reason = problemOf(failed);
    if (!reason) return;
    // One that hung kept the thread unsaved from its start.
    const sinceMs = reason === "other" ? startedAtMs : yield* Clock.currentTimeMillis;
    yield* store
      .transaction(
        Effect.gen(function* () {
          const { row, status } = yield* readBinding(store, threadId);
          if (status.binding?.state !== "bound" || status.saveProblem?.reason === reason) return;
          const next = { ...status, saveProblem: { reason, sinceMs } };
          if (row) yield* store.bindings.replace(next, row.version);
        }),
      )
      .pipe(
        Effect.catch((error) => Effect.logWarning("Save problem not noted", { threadId, error })),
      );
  });
  const capture = Effect.fnUntraced(function* (actor: ComputeActor, input: ComputeCaptureInput) {
    const result = yield* saveFiles(actor, input);
    if (result.kind === "approval" && actor.kind !== "client")
      return yield* failure("approval_required", "workspace");
    if (result.kind === "approval") return result;
    const hide = yield* hidesFrom(ports, actor, input.threadId);
    return { ...result, snapshot: hide.leftOut(result.snapshot) };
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
    // What a person approved for the last snapshot stays approved.
    const { approved, exceptions: known, digests } = approvedIn(previous);
    // A worker that doesn't know `approved` yet still takes all of it at once.
    const exceptions = input.exceptions ?? known;
    const savedAtMs = yield* Clock.currentTimeMillis;
    const access = workspaceAccess(ports, actor, authority, binding, "capture");
    const reclaims = [RECLAIM, EMPTY].some((id) => input.clientRequestId.startsWith(id));
    const isUnattended =
      input.clientRequestId.startsWith(UNATTENDED) && !input.clientRequestId.startsWith(BETWEEN);
    const patience = yield* KeptPatience;
    const saving = ports.workspaces.capture(access, {
      ...(exceptions && { exceptions }),
      approved: digests,
      // Only a person can be asked. Nobody else's save waits for an answer.
      leaveOut: actor.kind === "client" ? "unsavable" : "unapproved",
      ...(actor.kind === "t3" && QUICK.test(input.clientRequestId) && { quick: true as const }),
    });
    const result = yield* Effect.provideService(
      saving,
      KeptPatience,
      reclaims || isUnattended ? PATIENT : patience,
    );
    if ("paths" in result) return { kind: "approval", exceptions: result };
    const allowed = [...approved, ...(input.exceptions?.paths ?? [])];
    const asked = actor.kind !== "t3" || ASKED.test(input.clientRequestId);
    const between = isBetween(actor, input);
    /** Without what this save settles. A turn or a person sees what their own save left out. */
    const saved = ({
      saveProblem: _,
      untold,
      listed = (previous?.workspaceId === result.workspaceId && allLeftOut(previous)) || null,
      ...rest
    }: ComputeBindingStatus): ComputeBindingStatus => {
      const leftOut = allLeftOut(result);
      if (between) return { ...rest, ...(untold ? { untold } : { listed }) };
      if (asked || !leftOut) return rest;
      if (wasShown(leftOut, untold?.leftOut ?? listed ?? undefined))
        return untold ? { ...rest, untold } : rest;
      return { ...rest, untold: { sinceMs: savedAtMs, leftOut } };
    };
    if (
      actor.kind !== "client" &&
      previous &&
      previous.kept?.threadId === result.kept?.threadId &&
      contentDigest(previous) === contentDigest(result)
    ) {
      const { row, status } = yield* readBinding(store, threadId, bindingRevision);
      if (row) yield* store.bindings.replace({ ...saved(status), savedAtMs }, row.version);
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
            !allowed.some((p) => p.root === entry.root && p.path === entry.path)),
      )
    )
      return yield* failure("snapshot_mismatch", "workspace");
    const lost =
      previous && !asked && (reclaims || input.clientRequestId.startsWith(UNATTENDED))
        ? lostFiles(previous, result)
        : [];
    if (previous && lost.length) {
      const { row, status } = yield* readBinding(store, threadId, bindingRevision);
      const next = saved(status);
      // Before a deadline, newer work counts for more than an older state of these files.
      const keeps = reclaims || filesOf(previous, lost) === filesOf(result, []);
      if (keeps && (between || !isTold(next.untold, savedAtMs))) {
        if (row) yield* store.bindings.replace(next, row.version);
        return { kind: "captured", snapshot: summary(result) };
      }
    }
    yield* store.transaction(
      Effect.gen(function* () {
        const live = yield* policy.resolve(actor, threadId);
        if (!sandboxScope(live, binding.target, "capture"))
          return yield* failure("denied", "grant");
        const { row, status } = yield* readBinding(store, threadId, bindingRevision);
        if (
          !row ||
          status.binding?.state !== "bound" ||
          status.binding.emptiedAtMs !== undefined ||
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
        const { keptIn, ...now } = saved(status);
        // It was filled from there, so from here on its own saves say what is in the folder.
        const hasThem = workspace.value.keptFrom === keptIn && !result.kept?.older;
        yield* written(
          yield* store.bindings.replace(
            {
              ...now,
              ...(keptIn && !hasThem && { keptIn }),
              savedAtMs,
              binding: { ...status.binding, snapshotDigest: result.digest },
            },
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
    // The right to the sandbox ends with it. What the thread itself goes on with stays readable, and
    // so does everything saved of one whose folder was cleared.
    if (
      !binding ||
      (input.digest !== binding.snapshotDigest &&
        binding.emptiedAtMs === undefined &&
        !sandboxScope(authority, binding.target, "capture"))
    )
      return yield* failure("denied", "grant");
    const { value } = yield* required(yield* store.snapshots.get(input.digest), "digest");
    if (value.workspaceId !== binding.workspaceId && input.digest !== binding.snapshotDigest)
      return yield* failure("denied", "workspace");
    const hide = yield* hidesFrom(ports, actor, input.threadId);
    return {
      snapshot: hide.leftOut(summary(value)),
      entries: value.entries.slice(input.offset, input.offset + input.limit).map(hide.inPath),
      withheld: value.withheld.slice(0, 100).map(hide.inPath),
    };
  }, publicResult);

  const saveParent = Effect.fnUntraced(function* (threadId: ThreadId) {
    const parentId = yield* taskParent(store, threadId);
    if (!parentId || (yield* readBinding(store, threadId)).status.binding) return null;
    const { status } = yield* readBinding(store, parentId);
    if (!status.binding) return null;
    if (yield* isGone(store, status.binding))
      return { digest: status.binding.snapshotDigest ?? (yield* failure("not_found", "digest")) };
    return yield* saveFiles(
      { kind: "t3", threadId: parentId },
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
    if (saved.kind === "approval") {
      const paths = saved.exceptions.paths.map(({ path }) => path);
      return yield* parentUnsaved(failure("approval_required", "workspace"), paths);
    }
    const { digest } = saved.snapshot;
    // Without the parent's `keep` folder, which stays the parent's.
    const row = yield* store.snapshots.get(digest).pipe(
      publicResult,
      Effect.mapError((error) => parentUnsaved(error)),
    );
    const leftOut = row?.value.leftOut;
    // The task can name the saved value itself, so it needs no file that holds it.
    const needed = leftOut?.files.filter(({ savedValue }) => !savedValue) ?? [];
    if (!leftOut || leftOut.files.length - needed.length === leftOut.count) return digest;
    const named = (...reasons: ReadonlyArray<(typeof needed)[number]["reason"]>) =>
      needed.filter(({ reason }) => reasons.includes(reason)).map(({ path }) => path);
    const [links, repositories] = [named("link"), named("repository")];
    return yield* links.length
      ? parentUnsaved(failure("denied", "roots"), links)
      : repositories.length
        ? parentUnsaved(failure("unsupported_surface", "workspace"), repositories)
        : parentUnsaved(
            failure("approval_required", "workspace"),
            named("size", "hard_link", "name"),
          );
  });
  const bringChildWork = childWork(ports, { lockOf, capture, bringCommits, readCommits });
  const bringOffloadWork = offloadWork(ports, { lockOf, jobAccess, files });
  const { deploy } = deployments(ports, lockOf, starts);
  return {
    deploy,
    parentFiles,
    capture,
    commits,
    bringCommits,
    bringChildWork,
    bringOffloadWork,
    snapshot,
  };
}
