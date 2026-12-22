import type { ComputeJobInput, ComputeWorkspaceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import type { ComputeActor, ComputeOffloadWork } from "./ComputePorts.ts";
import { failure, publicResult, readBinding, required } from "./Core.ts";
import type { jobs } from "./Jobs.ts";
import type { ControllerPorts } from "./Routing.ts";
import { problemText } from "./workspace/Commits.ts";
import { approvedIn } from "./workspace/Manifest.ts";
import { checkBound, workspaceAccess } from "./WorkspaceAccess.ts";

export const offloadWork = (
  ports: ControllerPorts,
  {
    lockOf,
    jobAccess,
  }: {
    readonly lockOf: (id: ComputeWorkspaceId) => Semaphore.Semaphore;
    readonly jobAccess: ReturnType<typeof jobs>["access"];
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
    if (!job.exit) return yield* failure("busy", "job");
    // Without it, the thread's own uncommitted files would pass for the job's.
    const { value: source } = yield* required(
      yield* store.snapshots.get(job.sourceSnapshotDigest),
      "digest",
    );
    const { exceptions, digests } = approvedIn(source);
    const { revision: bindingRevision } = (yield* readBinding(store, threadId)).status;
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const { value: workspace } = yield* required(
      yield* store.workspaces.get(job.workspaceId),
      "workspace",
    );
    const { target, workspaceId, roots } = workspace;
    const copy = { ...binding, target, workspaceId, roots };
    const saved = yield* lockOf(workspaceId).withPermit(
      workspaces.capture(workspaceAccess(ports, actor, authority, copy, "offload"), {
        ...(exceptions && { exceptions }),
        approved: digests,
        leaveOut: "unapproved",
      }),
    );
    if ("paths" in saved) return yield* failure("approval_required", "workspace");
    const own = (yield* workspaces.branchName(threadId)).replace(/^t3\//, "t3-offload/");
    const found = yield* workspaces.commits(saved, {
      threadId,
      bindingRevision,
      own,
      apply: false,
      packed: true,
      uncommitted: true,
    });
    const { head, pack } = found;
    const [problem] = found.problems;
    const left = saved.leftOut?.files.map(({ path }) => path) ?? [];
    const work: ComputeOffloadWork = {
      ...(problem && { problem: `The job's files can't come: ${problemText(problem, found)}` }),
      ...(!problem &&
        left.length > 0 && {
          problem: `T3 could not take these files along: ${left.join(", ")}. Have a job print or shrink them.`,
        }),
    };
    if (!pack) return work;
    // A capture there would clear what is only half sent.
    const branch = yield* lockOf(binding.workspaceId).withPermit(
      workspaces.receive(workspaceAccess(ports, actor, authority, binding, "bind"), {
        branch: own,
        head,
        pack,
      }),
    );
    return { ...work, ...(branch && { branch }) };
  }, publicResult);
