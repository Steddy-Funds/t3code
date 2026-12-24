import type {
  ComputeBindingStatus,
  ComputeFailure,
  ComputeReturnInput,
  ComputeReturnResult,
  ComputeSnapshotManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { bindings } from "./Bindings.ts";
import type { commitsOut } from "./Commits.ts";
import type { ComputeActor, ComputeReturnPlaces } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import type { ComputeService } from "./ComputeService.ts";
import { failure, fingerprint, operationId, publicResult, readBinding, required } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { isGone } from "./WorkspaceAccess.ts";
import { untilKept } from "./workspace/AutoCapture.ts";
import { allLeftOut } from "./workspace/Kept.ts";
import { ownTool, staysInSandbox } from "./workspace/Policy.ts";

const listed = 50;

const inTheWay = (files: readonly string[]) => ({
  files: files.slice(0, listed),
  count: files.length,
});

const stayedThere = (snapshot: ComputeSnapshotManifest, own: readonly string[] = []) => {
  const { withheldCount } = snapshot;
  const leftOut = allLeftOut(snapshot);
  const count = (leftOut?.count ?? 0) + own.length;
  const files = [...(leftOut?.files ?? []), ...own.map(ownTool)].slice(0, 100);
  return {
    ...(count > 0 && { leftOut: { count, files } }),
    ...(withheldCount && { withheldCount }),
  };
};

export const returns = (
  { store, policy, workspaces }: ControllerPorts,
  { leave, left, mayLeave }: Pick<ReturnType<typeof bindings>, "leave" | "left" | "mayLeave">,
  {
    capture,
    bringCommits,
  }: Pick<ReturnType<typeof commitsOut>, "bringCommits"> &
    Pick<ComputeService["Service"], "capture">,
) => {
  /** Whether the sandbox took back a change it had started with. No entry says so. */
  const undid = Effect.fn("ComputeController.undid")(function* ({
    workspaceId,
    entries,
    leftOut,
  }: ComputeSnapshotManifest) {
    const { parentSnapshot } = (yield* store.workspaces.get(workspaceId))?.value ?? {};
    const first = parentSnapshot && (yield* store.snapshots.get(parentSnapshot))?.value;
    // One that a save left out is still there.
    const now = new Set([...entries, ...(leftOut?.files ?? [])].map(({ path }) => path));
    return first ? first.entries.some(({ path }) => !now.has(path)) : false;
  });
  /** The project's own skills and commands that the sandbox changed. A return doesn't bring them. */
  const keptThere = Effect.fn("ComputeController.keptThere")(function* ({
    workspaceId,
    entries,
  }: ComputeSnapshotManifest) {
    const own = entries.filter(staysInSandbox);
    if (!own.length) return [];
    const { changesFrom, parentSnapshot } = (yield* store.workspaces.get(workspaceId))?.value ?? {};
    const first =
      changesFrom === "machine" && parentSnapshot
        ? (yield* store.snapshots.get(parentSnapshot))?.value
        : undefined;
    const known = new Set(first?.entries.map((entry) => fingerprint(entry)));
    const changed = own.filter((entry) => !known.has(fingerprint(entry)));
    return [...new Set(changed.map(({ path }) => path))];
  });
  return Effect.fn("ComputeService.returnToMachine")(function* (
    actor: ComputeActor,
    input: ComputeReturnInput,
    places: ComputeReturnPlaces,
  ): Effect.fn.Return<ComputeReturnResult, ComputeFailure | ComputeStoreError> {
    if (actor.kind !== "client") return yield* failure("denied", "permission");
    const { threadId, bindingRevision, clientRequestId, changes, newWorktree, fromLastSave } =
      input;
    const bound = { threadId, bindingRevision };
    const before = yield* left(actor, { ...bound, clientRequestId });
    if (before) {
      const digest = before.cameAlong?.snapshotDigest;
      const saved = digest && (yield* store.snapshots.get(digest))?.value;
      return {
        kind: "returned",
        status: before,
        ...(places.own && { worktreePath: places.own }),
        ...(saved &&
          stayedThere(
            yield* workspaces.withoutValues(threadId, saved),
            changes ? yield* keptThere(saved) : [],
          )),
      };
    }
    const { binding } = (yield* readBinding(store, threadId, bindingRevision)).status;
    if (!binding) return yield* failure("stale_binding", "workspace");
    // Said before anything is made on the machine.
    yield* mayLeave(threadId);
    const attemptId = (yield* store.runs.latest(threadId))?.value.attemptId;
    if (!fromLastSave && !(yield* isGone(store, binding)))
      // Nobody is asked about files a save leaves out: they are still in the sandbox.
      yield* untilKept(
        Effect.suspend(() =>
          capture({ kind: "t3", threadId }, { ...bound, clientRequestId: operationId() }),
        ),
        1,
      );
    const { status } = yield* readBinding(store, threadId, bindingRevision);
    const digest = status.binding?.snapshotDigest;
    const { value } = yield* required(digest ? yield* store.snapshots.get(digest) : null, "digest");
    const snapshot = yield* workspaces.withoutValues(threadId, value);
    // A turn that began meanwhile would go on in the sandbox, after the save.
    yield* mayLeave(threadId);
    const kept = changes ? yield* keptThere(snapshot) : [];
    const arrived = { digest: snapshot.digest, attemptId };
    const done = (
      status: ComputeBindingStatus,
      folder?: { path: string; branch: string | null },
    ) => ({
      kind: "returned" as const,
      status,
      ...(folder && { worktreePath: folder.path }),
      ...(folder?.branch && { branch: folder.branch }),
      ...stayedThere(snapshot, kept),
    });
    const go = Effect.fnUntraced(function* (
      folder: { path: string; branch: string | null },
      cameAlong: NonNullable<ComputeBindingStatus["cameAlong"]>,
    ) {
      // First, so that a return that ends here goes on in this folder when it is asked for again.
      yield* places.use(folder);
      const { digest: snapshotDigest } = arrived;
      const options = { arrived, cameAlong: { ...cameAlong, snapshotDigest } };
      return done(yield* leave(actor, { ...bound, clientRequestId }, options), folder);
    });

    if (places.own && !newWorktree) {
      const other = yield* policy.atWorkIn(threadId, places.own);
      if (other?.own) return yield* failure("busy", "job");
      if (other) {
        const thread = { threadId: other.threadId, title: other.title };
        return { kind: "clash", files: [], count: 0, thread };
      }
      const arrival = yield* workspaces.arrive(places.own, snapshot, {
        threadId,
        changes,
        ...(status.work?.named && { brought: status.work.branch }),
      });
      if (arrival.kind === "problems") return arrival;
      if (arrival.kind === "clash") {
        const { files, diverged, ...why } = arrival;
        return { ...why, ...inTheWay(files), ...(diverged && { diverged }) };
      }
      const { branch, commits, uncommitted } = arrival;
      return yield* go({ path: places.own, branch }, { commits, uncommitted });
    }

    const found = yield* bringCommits(actor, { ...bound, saved: true, push: false });
    if (found.problems.length) return { kind: "problems", commits: found };
    const commits = found.head !== found.base;
    if (!commits && !(changes && (found.uncommittedFiles?.length || (yield* undid(snapshot)))))
      return done(yield* leave(actor, { ...bound, clientRequestId }, { arrived }));
    const refused = failure("busy", "workspace");
    let clashes: readonly string[] = [];
    const into = (start: Parameters<ComputeReturnPlaces["create"]>[0]) =>
      places.create(start, (folder) =>
        Effect.gen(function* () {
          const arrival = yield* workspaces.arrive(folder.path, snapshot, {
            threadId,
            changes,
          });
          clashes = arrival.kind === "clash" ? arrival.files : [];
          if (arrival.kind !== "arrived") return yield* refused;
          return yield* go(folder, { commits, uncommitted: arrival.uncommitted });
        }),
      );
    const intoNewBranch = Effect.flatMap(workspaces.branchName(threadId), (newRefName) =>
      into({ refName: found.head, newRefName }),
    ).pipe(
      Effect.catchIf(
        (error) => error === refused && clashes.length > 0,
        () =>
          Effect.succeed({
            kind: "clash" as const,
            ...inTheWay(clashes),
            inNewWorktree: true as const,
          }),
      ),
    );
    // A branch can be checked out in one folder only.
    if (!commits || (yield* workspaces.isCheckedOut(threadId, found.branch)))
      return yield* intoNewBranch;
    return yield* into({ refName: found.branch }).pipe(
      // The person went on there, in a file that has uncommitted changes in the sandbox.
      Effect.catchIf(
        (error) => error === refused,
        () => intoNewBranch,
      ),
    );
  }, publicResult);
};
