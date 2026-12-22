import type {
  ComputeBindingStatus,
  ComputeFailure,
  ComputeReturnInput,
  ComputeReturnResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { bindings } from "./Bindings.ts";
import type { commitsOut } from "./Commits.ts";
import type { ComputeActor, ComputeReturnPlaces } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure, operationId, publicResult, readBinding, required } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { isGone } from "./WorkspaceAccess.ts";

const listed = 50;

export const returns = (
  { store, workspaces }: ControllerPorts,
  { leave, mayLeave }: Pick<ReturnType<typeof bindings>, "leave" | "mayLeave">,
  {
    capture,
    bringCommits,
  }: Pick<ReturnType<typeof commitsOut>, "bringCommits"> &
    Pick<ComputeService["Service"], "capture">,
) =>
  Effect.fn("ComputeService.returnToMachine")(function* (
    actor: ComputeActor,
    input: ComputeReturnInput,
    places: ComputeReturnPlaces,
  ): Effect.fn.Return<ComputeReturnResult, ComputeFailure | ComputeStoreError> {
    if (actor.kind !== "client") return yield* failure("denied", "permission");
    const { threadId, bindingRevision, clientRequestId, changes, newWorktree, fromLastSave } =
      input;
    const bound = { threadId, bindingRevision };
    const { binding } = (yield* readBinding(store, threadId, bindingRevision)).status;
    if (!binding) return yield* failure("stale_binding", "workspace");
    // Said before anything is made on the machine.
    yield* mayLeave(threadId);
    if (!fromLastSave && !(yield* isGone(store, binding)))
      // Nobody is asked about files a save leaves out: they are still in the sandbox.
      yield* capture({ kind: "t3", threadId }, { ...bound, clientRequestId: operationId() });
    const { status } = yield* readBinding(store, threadId, bindingRevision);
    const digest = status.binding?.snapshotDigest;
    const { value: snapshot } = yield* required(
      digest ? yield* store.snapshots.get(digest) : null,
      "digest",
    );
    // A turn that began meanwhile would go on in the sandbox, after the save.
    yield* mayLeave(threadId);
    const { leftOut, withheldCount } = snapshot;
    const done = (
      left: ComputeBindingStatus,
      folder?: { path: string; branch: string | null },
    ) => ({
      kind: "returned" as const,
      status: left,
      ...(folder && { worktreePath: folder.path }),
      ...(folder?.branch && { branch: folder.branch }),
      ...(leftOut && { leftOut }),
      ...(withheldCount && { withheldCount }),
    });
    const go = Effect.fnUntraced(function* (
      folder: { path: string; branch: string | null },
      cameAlong: NonNullable<ComputeBindingStatus["cameAlong"]>,
    ) {
      // First, so that a return that ends here goes on in this folder when it is asked for again.
      yield* places.use(folder);
      return done(yield* leave(actor, { ...bound, clientRequestId }, { cameAlong }), folder);
    });

    if (places.own && !newWorktree) {
      const arrived = yield* workspaces.arrive(places.own, snapshot, { changes });
      if (arrived.kind === "problems") return arrived;
      if (arrived.kind === "clash") {
        const { files, diverged } = arrived;
        return {
          kind: "clash",
          files: files.slice(0, listed),
          count: files.length,
          ...(diverged && { diverged }),
        };
      }
      const { branch, commits, uncommitted } = arrived;
      return yield* go({ path: places.own, branch }, { commits, uncommitted });
    }

    const found = yield* bringCommits(actor, { ...bound, saved: true, push: false });
    if (found.problems.length) return { kind: "problems", commits: found };
    const commits = found.head !== found.base;
    if (!commits && !(changes && found.uncommitted))
      return done(yield* leave(actor, { ...bound, clientRequestId }));
    const inTheWay = failure("busy", "workspace");
    const into = (start: Parameters<ComputeReturnPlaces["create"]>[0]) =>
      places.create(start, (folder) =>
        Effect.gen(function* () {
          const arrived = yield* workspaces.arrive(folder.path, snapshot, { changes });
          if (arrived.kind !== "arrived") return yield* inTheWay;
          return yield* go(folder, { commits, uncommitted: arrived.uncommitted });
        }),
      );
    const intoNewBranch = Effect.flatMap(workspaces.branchName(threadId), (newRefName) =>
      into({ refName: found.head, newRefName }),
    );
    // A branch can be checked out in one folder only.
    if (!commits || (yield* workspaces.isCheckedOut(threadId, found.branch)))
      return yield* intoNewBranch;
    return yield* into({ refName: found.branch }).pipe(
      // The person went on there, in a file that has uncommitted changes in the sandbox.
      Effect.catchIf(
        (error) => error === inTheWay,
        () => intoNewBranch,
      ),
    );
  }, publicResult);
