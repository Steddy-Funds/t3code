import type {
  ComputeBinding,
  ComputeCommitProblem,
  ComputeFailure,
  ComputeJob,
  ComputeJobInput,
  ComputeSandboxPermission,
  ComputeSnapshotManifest,
  ComputeTargetRef,
  ComputeWorkspace,
  ComputeWorkspaceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeAuthority, ComputeOffloadWork } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  publicResult,
  readBinding,
  required,
  sameTarget,
  storedGrantId,
  type Store,
  written,
} from "./Core.ts";
import { complete, withoutByUser, type jobs } from "./Jobs.ts";
import type { ControllerPorts } from "./Routing.ts";
import { isShut } from "./ThreadFiles.ts";
import { longestSave, silence } from "./workspace/AutoCapture.ts";
import { problemText, undoneText } from "./workspace/Commits.ts";
import { approvedIn } from "./workspace/Manifest.ts";
import { checkBound, hidesFrom, workspaceAccess } from "./WorkspaceAccess.ts";
import type { LockOf } from "./WorkspaceLock.ts";

type Jobs = ReturnType<typeof jobs>;

/** Whether these files can't be saved, however often it is tried. */
const cannotSave = (error: ComputeFailure) =>
  !isShut(error) && !["busy", "denied", "stale_binding"].includes(error.code);
/** Whether other files took the place of the job's. */
const isReplaced = ({ code, reason }: ComputeFailure) => code === "not_found" && reason === "roots";
const isMerge = ({ code, reason }: ComputeFailure) =>
  code === "unsupported_surface" && reason === "merge";
const isTooLarge = ({ code, reason }: ComputeFailure) =>
  code === "invalid_request" && reason === "quota";

/** The job can't change these commits, so what `problemText` says to do would not help. */
const refusedText = ({ path, count }: ComputeCommitProblem) => {
  const why = path
    ? `one of them has \`${path}\``
    : count
      ? `with the job's they are ${count}, and at most 100 go at once`
      : "Git's own check refuses them";
  return `The job's files can't come as a branch. This sandbox no longer has the commit the job started from, and T3 can't send your own commits up to it: ${why}.`;
};

interface JobSave {
  readonly snapshot: ComputeSnapshotManifest;
  /** Of an unfinished merge, with the conflict marks. */
  readonly unmerged?: true;
  /** Other files are in their place now, so nothing about them can change any more. */
  readonly replaced?: true;
}

/** The last job of each thread in a sandbox, whose files are still in the thread's folder there. */
export const lastJobs = Effect.fnUntraced(function* (store: Store, target: ComputeTargetRef) {
  const last = new Map<ThreadId, ComputeJob>();
  for (const { value: job } of yield* store.jobs.offloaded(target.targetId))
    if (sameTarget(job.target, target) && !last.has(job.threadId)) last.set(job.threadId, job);
  return last;
});

/** Whether its thread asked for the files of a job, and was told what is left. */
const isTold = ({ brought, unchanged }: ComputeWorkspace) =>
  brought !== undefined || unchanged === true;

/**
 * Whether the right a job ran by was taken away or is over. One that a thread only shares can also be
 * away for a while, as when no provider takes new sandboxes.
 */
const hasLostRight = Effect.fnUntraced(function* (store: Store, { operationId }: ComputeJob) {
  const grantId = (yield* store.operations.get(operationId))?.value.grantId;
  const grant = grantId && (yield* store.grants.get(storedGrantId(grantId)))?.value;
  if (!grant) return false;
  return grant.revokedAtMs !== null || grant.expiresAtMs <= (yield* Clock.currentTimeMillis);
});

/** Whether a job still works in a sandbox, or left files there that were never saved. */
export const holdsJobFiles = Effect.fn("ComputeController.holdsJobFiles")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  // Also a person's own command, which leaves no files.
  const running = yield* store.jobs.forTarget(target.targetId);
  if (running.some(({ value }) => sameTarget(value.target, target))) return true;
  for (const job of (yield* lastJobs(store, target)).values()) {
    const { exit, sourceSnapshotDigest: source, workspaceId } = job;
    const held = (yield* store.workspaces.get(workspaceId))?.value;
    if (!exit || !source || !held || isTold(held)) continue;
    if (!held.snapshotDigest || held.snapshotDigest === source) return true;
  }
  return false;
});

/**
 * The files that offloaded jobs leave. A thread has one folder in a sandbox, so the next job there,
 * or the thread itself, takes the place of the last one's.
 */
export function jobFiles(ports: ControllerPorts, settle: Jobs["settle"]) {
  const { store, policy, workspaces } = ports;
  const locks = new Map<string, Semaphore.Semaphore>();
  /** From the save of the last job's files until the next job is on record, nothing else may come. */
  const alone = ({ threadId, target }: Pick<ComputeBinding, "threadId" | "target">) => {
    const key = JSON.stringify([threadId, target.targetId]);
    const lock = locks.get(key) ?? Semaphore.makeUnsafe(1);
    locks.set(key, lock);
    return lock.withPermit;
  };

  /**
   * What the job left, saved again while its files are still there. The `last` save, before others
   * take their place, takes an unfinished merge as it is, and no earlier save stands in for it.
   */
  const saved = Effect.fnUntraced(function* (
    actor: ComputeActor,
    authority: ComputeAuthority,
    binding: Pick<ComputeBinding, "threadId" | "revision">,
    job: ComputeJob,
    source: ComputeSnapshotManifest,
    permission: ComputeSandboxPermission,
    last = false,
  ): Effect.fn.Return<JobSave, ComputeFailure | ComputeStoreError> {
    const { value, version } = yield* required(
      yield* store.workspaces.get(job.workspaceId),
      "workspace",
    );
    const { unmerged: wasUnmerged, ...workspace } = value;
    const { snapshotDigest, target, workspaceId, roots } = workspace;
    const kept =
      snapshotDigest && snapshotDigest !== job.sourceSnapshotDigest
        ? yield* store.snapshots.get(snapshotDigest)
        : null;
    const { exceptions, digests } = approvedIn(source);
    const access = workspaceAccess(
      ports,
      actor,
      authority,
      { ...binding, target, workspaceId, roots },
      permission,
    );
    const capture = Effect.fnUntraced(function* (unmerged?: true) {
      const snapshot = yield* workspaces.capture(access, {
        ...(exceptions && { exceptions }),
        approved: digests,
        leaveOut: "unapproved",
        unreplaced: true,
        ...(unmerged && { unmerged }),
      });
      if ("paths" in snapshot) return yield* failure("approval_required", "workspace");
      const save: JobSave = { snapshot, ...(unmerged && { unmerged }) };
      return save;
    });
    const found = yield* capture().pipe(
      Effect.catchIf(
        (error) => last && isMerge(error),
        () => capture(true),
      ),
      Effect.catchIf(
        (error) => kept !== null && (isReplaced(error) || (!last && isShut(error))),
        (error) => Effect.succeed(error),
      ),
    );
    if ("code" in found)
      return {
        snapshot: (yield* required(kept, "digest")).value,
        ...(wasUnmerged && { unmerged: wasUnmerged }),
        ...(isReplaced(found) && { replaced: true }),
      };
    yield* store.transaction(
      Effect.gen(function* () {
        const { snapshot, unmerged } = found;
        const { revision, digest: snapshotDigest } = snapshot;
        yield* written(yield* store.snapshots.insert(snapshot));
        yield* written(
          yield* store.workspaces.replace(
            { ...workspace, revision, snapshotDigest, ...(unmerged && { unmerged }) },
            version,
          ),
        );
      }),
    );
    return found;
  });

  /** What came of asking for its files. */
  const asked = Effect.fnUntraced(function* (
    id: ComputeWorkspaceId,
    outcome: Pick<ComputeWorkspace, "brought" | "unchanged">,
  ) {
    yield* store.transaction(
      Effect.gen(function* () {
        const { value, version } = yield* required(yield* store.workspaces.get(id), "workspace");
        const { unchanged: _, ...workspace } = value;
        yield* written(yield* store.workspaces.replace({ ...workspace, ...outcome }, version));
      }),
    );
  });

  /** Before other files take the folders of `next`, whose revision is the thread's current one. */
  const keep = Effect.fn("ComputeController.keepJobFiles")(function* (
    actor: ComputeActor,
    authority: ComputeAuthority,
    next: ComputeBinding,
    permission: ComputeSandboxPermission,
  ) {
    // Also a plain command works in that folder.
    const running = yield* withoutByUser(store, yield* store.jobs.forThread(next.threadId));
    for (const { value } of running)
      if (sameTarget(value.target, next.target) && !complete(yield* settle(value.jobId)))
        return yield* failure("busy", "job");
    for (const { value: job } of yield* store.jobs.offloaded(next.target.targetId, next.threadId)) {
      const { sourceSnapshotDigest } = job;
      if (!sourceSnapshotDigest || !sameTarget(job.target, next.target)) continue;
      const held = (yield* store.workspaces.get(job.workspaceId))?.value;
      if (!held?.roots.some((root) => next.roots.includes(root))) continue;
      if (!job.exit) return;
      const source = yield* store.snapshots.get(sourceSnapshotDigest);
      // Too many jobs came after it, and its files can no longer be told from the thread's.
      if (!source) return;
      yield* saved(actor, authority, next, job, source.value, permission, true).pipe(
        publicResult,
        // Without the job's files there, nothing is lost.
        Effect.catchIf(isReplaced, () => Effect.void),
        Effect.mapError((error) => (cannotSave(error) ? failure("busy", "unsaved") : error)),
      );
      // Those of earlier jobs were saved before this one's took their place.
      return;
    }
  }, publicResult);

  /**
   * Before a sandbox is stopped: saves what the last job of each thread left there, and names the
   * threads that would lose something, unless they asked for the files and were told what is left.
   */
  const keepAll = Effect.fn("ComputeController.keepAllJobFiles")(function* (
    target: ComputeTargetRef,
  ) {
    const lost = yield* Effect.forEach(
      (yield* lastJobs(store, target)).values(),
      Effect.fnUntraced(function* (job) {
        const { threadId, sourceSnapshotDigest } = job;
        const held = (yield* store.workspaces.get(job.workspaceId))?.value;
        const source = sourceSnapshotDigest && (yield* store.snapshots.get(sourceSnapshotDigest));
        if (!job.exit || !held || !source) return [];
        const save = Effect.gen(function* () {
          const actor = { kind: "t3", threadId } as const;
          const authority = yield* policy.resolve(actor, threadId);
          const { revision } = (yield* readBinding(store, threadId)).status;
          const { snapshot } = yield* saved(
            actor,
            authority,
            { threadId, revision },
            job,
            source.value,
            "capture",
            true,
          );
          const { files = [], count = 0 } = snapshot.leftOut ?? {};
          // No save ever takes a file with a saved value.
          return files.filter(({ savedValue }) => savedValue).length === count;
        }).pipe(
          alone({ threadId, target }),
          publicResult,
          // The files are gone, or the thread is, or its right to them.
          Effect.catchIf(
            ({ code }) => code === "not_found",
            () => Effect.succeed(true),
          ),
          Effect.catchIf(
            ({ code }) => code === "denied",
            (error) =>
              hasLostRight(store, job).pipe(
                publicResult,
                Effect.filterOrFail(
                  (isLost) => isLost,
                  () => error,
                ),
              ),
          ),
          Effect.tapError(({ code, reason }) =>
            Effect.logWarning("A job's files are not saved", { threadId, code, reason }),
          ),
          Effect.orElseSucceed(() => false),
          Effect.raceFirst(silence(store, target).pipe(Effect.as(false))),
          Effect.timeoutOrElse({ duration: longestSave, orElse: () => Effect.succeed(false) }),
        );
        return (yield* save) || isTold(held) ? [] : [threadId];
      }),
      { concurrency: 4 },
    );
    return lost.flat();
  }, publicResult);

  return { alone, saved, asked, keep, keepAll };
}

export const offloadWork = (
  ports: ControllerPorts,
  {
    lockOf,
    jobAccess,
    files,
  }: {
    readonly lockOf: LockOf;
    readonly jobAccess: Jobs["access"];
    readonly files: ReturnType<typeof jobFiles>;
  },
) =>
  Effect.fn("ComputeService.bringOffloadWork")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
  ) {
    const { store, workspaces } = ports;
    const { threadId } = input;
    const { authority, job } = yield* jobAccess(actor, input);
    if (!job.sourceSnapshotDigest) return yield* failure("invalid_request", "job");
    if (!complete(job)) return yield* failure("busy", "job");
    if (!job.exit) return { problem: "The job never started, so it changed nothing." };
    const before = (yield* store.workspaces.get(job.workspaceId))?.value.brought;
    // Without it, the thread's own uncommitted files would pass for the job's.
    const { value: source } = yield* required(
      yield* store.snapshots.get(job.sourceSnapshotDigest),
      "roots",
    );
    const { revision: bindingRevision } = (yield* readBinding(store, threadId)).status;
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const saved = yield* files.saved(actor, authority, binding, job, source, "offload").pipe(
      files.alone({ threadId, target: job.target }),
      publicResult,
      Effect.catchIf(
        (error) => isMerge(error) || isTooLarge(error),
        (error) => Effect.succeed(error),
      ),
    );
    if ("code" in saved)
      return {
        problem: isTooLarge(saved)
          ? "The job left more than T3 can save (2 GB of files that changed), so nothing was brought. Delete what you don't need in the job's folder, using compute_exec with the job's `target`. Then call bring_offload_work again."
          : "The job stopped in the middle of a merge, rebase, cherry-pick or stash, so nothing was brought. End that in the job's folder, using compute_exec with the job's `target`: commit it, or give it up, for example with `git merge --abort`. Then call bring_offload_work again. If another job goes there first, T3 saves these files as they are, with the conflict marks.",
      };
    const { snapshot, unmerged, replaced } = saved;
    const own = (yield* workspaces.branchName(threadId)).replace(/^t3\//, "t3-offload/");
    const read = (start: string | null | undefined) =>
      workspaces.commits(snapshot, {
        threadId,
        bindingRevision,
        own,
        apply: false,
        packed: true,
        uncommitted: true,
        ...(start && { start }),
      });
    // The thread's own commits before that are not the job's.
    const found = yield* read(source.bases[0]?.commit);
    const give = Effect.fnUntraced(function* ({ head, pack }: typeof found) {
      if (!pack) return null;
      const access = workspaceAccess(ports, actor, authority, binding, "bind");
      // A capture there would clear what is only half sent.
      return yield* lockOf(binding.workspaceId).withPermit(
        workspaces.receive(access, { branch: own, head, pack }),
      );
    });
    const { branch, refused } = yield* give(found).pipe(
      Effect.map((branch) => ({ branch, refused: undefined })),
      // The thread's sandbox no longer has the commit the job started from.
      Effect.catchIf(
        ({ code, reason }) => code === "not_found" && reason === "expired",
        Effect.fnUntraced(function* () {
          const all = yield* read(null);
          return { branch: yield* give(all), refused: all.problems[0] };
        }),
      ),
    );
    const hide = yield* hidesFrom(ports, actor, threadId);
    const { problems, undone, ...rest } = hide.commits(found);
    const [problem] = problems;
    const left = hide.leftOut(snapshot).leftOut?.files ?? [];
    const lacking = left.filter(({ savedValue }) => !savedValue).map(({ path }) => path);
    const holding = left.flatMap(({ path, savedValue }) =>
      savedValue ? [`${path} (${savedValue})`] : [],
    );
    const notes = [
      ...(unmerged && !problem && !refused
        ? [
            "The job stopped in the middle of a merge. Its files are as it left them: look for conflict marks (`<<<<<<<`) before you merge this branch.",
          ]
        : []),
      ...(undone ? [undoneText(undone)] : []),
      ...(before && found.pack && !refused
        ? ["T3 had already brought this job's files once. These are the ones it saved last."]
        : []),
    ];
    const wrong = refused
      ? refusedText({ ...refused, ...(refused.path && { path: hide.text(refused.path) }) })
      : problem
        ? `The job's files can't come: ${problemText(problem, rest)}`
        : left.length > 0
          ? [
              ...(holding.length > 0
                ? [
                    `These files hold a saved value, and T3 never takes one out of a sandbox: ${holding.join(", ")}. Take the value out of them in the job's folder, using compute_exec with the job's \`target\`, and have the program read the environment variable.`,
                  ]
                : []),
              ...(lacking.length > 0
                ? [
                    `T3 could not take these files along: ${lacking.join(", ")}. Print or shrink them in the job's folder, using compute_exec with the job's \`target\`.`,
                  ]
                : []),
            ].join(" ")
          : null;
    const work: ComputeOffloadWork = {
      ...(wrong && {
        problem: `${wrong} ${
          replaced
            ? "But a later job has that folder now, so for these files you have to run the job again."
            : refused
              ? "The files are still in the job's folder. Read them there, using compute_exec with the job's `target`, and make the same changes here."
              : "Then call bring_offload_work again."
        }`,
      }),
    };
    yield* files.asked(job.workspaceId, {
      ...(branch && { brought: branch }),
      ...(!found.pack && !wrong && !undone && { unchanged: true }),
    });
    if (found.pack && !branch && !refused)
      notes.push("The branch you have checked out already has what this job left.");
    return {
      ...work,
      ...(notes.length > 0 && { note: notes.join(" ") }),
      ...(branch && { branch: hide.text(branch) }),
    };
  }, publicResult);
