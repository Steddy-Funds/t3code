import type {
  ComputeBinding,
  ComputeFailure,
  ComputeJob,
  ComputeJobInput,
  ComputeSandboxPermission,
  ComputeSnapshotManifest,
  ComputeWorkspaceId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeAuthority, ComputeOffloadWork } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import { failure, publicResult, readBinding, required, sameTarget, written } from "./Core.ts";
import { complete, type jobs } from "./Jobs.ts";
import type { ControllerPorts } from "./Routing.ts";
import { problemText, undoneText } from "./workspace/Commits.ts";
import { approvedIn } from "./workspace/Manifest.ts";
import { checkBound, workspaceAccess } from "./WorkspaceAccess.ts";

type Jobs = ReturnType<typeof jobs>;

/** Whether the save itself failed, and not the way to the sandbox or the right to it. */
const cannotSave = ({ code, reason }: ComputeFailure) =>
  code === "unavailable" ? reason === "workspace" : code !== "denied" && code !== "stale_binding";

/**
 * The files that offloaded jobs leave. A thread has one folder in a sandbox, so the next job there,
 * or the thread itself, takes the place of the last one's.
 */
export function jobFiles(ports: ControllerPorts, settle: Jobs["settle"]) {
  const { store, workspaces } = ports;
  const locks = new Map<string, Semaphore.Semaphore>();
  /** From the save of the last job's files until the next job is on record, nothing else may come. */
  const alone = ({ threadId, target }: Pick<ComputeBinding, "threadId" | "target">) => {
    const key = JSON.stringify([threadId, target.targetId]);
    const lock = locks.get(key) ?? Semaphore.makeUnsafe(1);
    locks.set(key, lock);
    return lock.withPermit;
  };

  /** What the job left: its save, or a new one while its files are still there. */
  const saved = Effect.fnUntraced(function* (
    actor: ComputeActor,
    authority: ComputeAuthority,
    binding: ComputeBinding,
    job: ComputeJob,
    source: ComputeSnapshotManifest,
    permission: ComputeSandboxPermission,
  ): Effect.fn.Return<ComputeSnapshotManifest, ComputeFailure | ComputeStoreError> {
    const { value: workspace, version } = yield* required(
      yield* store.workspaces.get(job.workspaceId),
      "workspace",
    );
    const { snapshotDigest, target, workspaceId, roots } = workspace;
    const kept =
      snapshotDigest && snapshotDigest !== job.sourceSnapshotDigest
        ? yield* store.snapshots.get(snapshotDigest)
        : null;
    if (kept) return kept.value;
    const { exceptions, digests } = approvedIn(source);
    const copy = { ...binding, target, workspaceId, roots };
    const result = yield* workspaces.capture(
      workspaceAccess(ports, actor, authority, copy, permission),
      {
        ...(exceptions && { exceptions }),
        approved: digests,
        leaveOut: "unapproved",
        unreplaced: true,
      },
    );
    if ("paths" in result) return yield* failure("approval_required", "workspace");
    yield* store.transaction(
      Effect.gen(function* () {
        yield* written(yield* store.snapshots.insert(result));
        const { revision, digest } = result;
        yield* written(
          yield* store.workspaces.replace(
            { ...workspace, revision, snapshotDigest: digest },
            version,
          ),
        );
      }),
    );
    return result;
  });

  /** Before other files take the folders of `next`, whose revision is the thread's current one. */
  const keep = Effect.fn("ComputeController.keepJobFiles")(function* (
    actor: ComputeActor,
    authority: ComputeAuthority,
    next: ComputeBinding,
    permission: ComputeSandboxPermission,
  ) {
    for (const { value } of yield* store.jobs.offloaded(next.threadId, next.target.targetId)) {
      const { sourceSnapshotDigest } = value;
      if (!sourceSnapshotDigest || !sameTarget(value.target, next.target)) continue;
      const held = (yield* store.workspaces.get(value.workspaceId))?.value.roots;
      if (!held?.some((root) => next.roots.includes(root))) continue;
      const job = yield* settle(value.jobId);
      if (!complete(job)) return yield* failure("busy", "job");
      if (!job.exit) return;
      yield* Effect.gen(function* () {
        const source = yield* required(yield* store.snapshots.get(sourceSnapshotDigest), "digest");
        yield* saved(actor, authority, next, job, source.value, permission);
      }).pipe(
        publicResult,
        // Without the job's files there, nothing is lost.
        Effect.catchIf(
          ({ code, reason }) => code === "not_found" && reason === "roots",
          () => Effect.void,
        ),
        Effect.mapError((error) => (cannotSave(error) ? failure("busy", "unsaved") : error)),
      );
      // Those of earlier jobs were saved before this one's took their place.
      return;
    }
  }, publicResult);

  return { alone, saved, keep };
}

export const offloadWork = (
  ports: ControllerPorts,
  {
    lockOf,
    jobAccess,
    files,
  }: {
    readonly lockOf: (id: ComputeWorkspaceId) => Semaphore.Semaphore;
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
    // Without it, the thread's own uncommitted files would pass for the job's.
    const { value: source } = yield* required(
      yield* store.snapshots.get(job.sourceSnapshotDigest),
      "digest",
    );
    const { revision: bindingRevision } = (yield* readBinding(store, threadId)).status;
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const saved = yield* files
      .saved(actor, authority, binding, job, source, "offload")
      .pipe(files.alone({ threadId, target: job.target }));
    const own = (yield* workspaces.branchName(threadId)).replace(/^t3\//, "t3-offload/");
    const read = (start: string | null | undefined) =>
      workspaces.commits(saved, {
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
    const [problem] = found.problems;
    const left = saved.leftOut?.files.map(({ path }) => path) ?? [];
    const work: ComputeOffloadWork = {
      ...(problem && { problem: `The job's files can't come: ${problemText(problem, found)}` }),
      ...(!problem &&
        left.length > 0 && {
          problem: `T3 could not take these files along: ${left.join(", ")}. Have a job print or shrink them.`,
        }),
      ...(found.undone && { note: undoneText(found.undone) }),
    };
    const give = Effect.fnUntraced(function* ({ head, pack }: typeof found) {
      if (!pack) return null;
      const access = workspaceAccess(ports, actor, authority, binding, "bind");
      // A capture there would clear what is only half sent.
      return yield* lockOf(binding.workspaceId).withPermit(
        workspaces.receive(access, { branch: own, head, pack }),
      );
    });
    const branch = yield* give(found).pipe(
      // The thread's sandbox no longer has the commit the job started from.
      Effect.catchIf(
        ({ code, reason }) => code === "not_found" && reason === "expired",
        () => Effect.flatMap(read(null), give),
      ),
    );
    return { ...work, ...(branch && { branch }) };
  }, publicResult);
