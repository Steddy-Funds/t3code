import {
  isRuntimeModeAbove,
  type ComputeBindingStatus,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { delegation, effectiveAuthority, isFull, localParent } from "./Authority.ts";
import { ComputeStore } from "./ComputeStore.ts";
import {
  failure,
  mayRunInSandbox,
  ownGrants,
  publicResult,
  sandboxScope,
  written,
} from "./Core.ts";

// Commit the ceiling with thread.created. A child cannot gain a later grant by changing modes.
export const recordComputeChild = Effect.fn("ComputePolicy.recordChild")(function* (
  child: OrchestrationV2AppThread,
  /** It gets files of its own, so the parent's sandbox is not its place. */
  separate: boolean,
  /** An agent started it, and the user holds those below Full access on machines. */
  withoutMachines: boolean,
) {
  const parentId = localParent(child);
  if (!parentId) return;
  const store = yield* ComputeStore;
  const threads = yield* ProjectionStoreV2;
  if (yield* store.delegations.get(child.id)) return;
  const parent = yield* threads
    .findThread(parentId)
    .pipe(Effect.mapError(() => failure("unavailable", "storage")));
  const above = (yield* store.bindings.get(parentId))?.value;
  const current = above?.binding;
  if ((!parent || parent.deletedAt) && !current) return;
  const authority = yield* effectiveAuthority(
    store,
    threads,
    { kind: "thread", threadId: parentId },
    parentId,
  ).pipe(
    // The child inherits nothing, but its thread is still created.
    Effect.orElseSucceed(() => ({
      threadId: parentId,
      runtimeMode: child.runtimeMode,
      interactionMode: child.interactionMode,
      grants: [],
    })),
  );
  // It must not use the parent's sandbox while its own is still being made either.
  const apart = separate && !(isFull(authority) && isFull(child));
  const grants = ownGrants(authority.grants, current?.target).filter(
    ({ scope }) =>
      !(apart && scope.kind === "sandbox") && !(withoutMachines && scope.kind === "raw"),
  );
  const edge = delegation({ ...authority, grants }, child, yield* Clock.currentTimeMillis);
  yield* written(yield* store.delegations.insert(edge));
  const wishes = (above?.pickedAdapterId || above?.ownSandbox) && {
    ...(above.pickedAdapterId && { pickedAdapterId: above.pickedAdapterId }),
    ...(above.ownSandbox && { ownSandbox: above.ownSandbox }),
  };
  if (!current || separate) {
    if (wishes)
      yield* written(
        yield* store.bindings.insert({
          threadId: child.id,
          revision: 0,
          binding: null,
          ...wishes,
        }),
      );
    return;
  }
  const safe =
    current.state === "bound" &&
    child.projectId === parent?.projectId &&
    child.worktreePath === parent.worktreePath &&
    child.branch === parent.branch &&
    child.lineage.relationshipToParent !== null &&
    !child.linkOrigin &&
    !child.delegatedFrom &&
    sandboxScope(authority, current.target, "bind") !== undefined;
  const there = (yield* store.targets.get(current.target.targetId))?.value;
  const mode = { runtimeMode: child.runtimeMode, interactionMode: child.interactionMode };
  const wouldBeRoot =
    there?.docker === true &&
    mayRunInSandbox(mode) &&
    isRuntimeModeAbove(authority.runtimeMode, child.runtimeMode);
  // They share the workspace, and its worker refuses a revision older than the last one it saw.
  const status: ComputeBindingStatus = {
    threadId: child.id,
    revision: current.revision,
    ...wishes,
    binding: {
      ...current,
      threadId: child.id,
      ...(safe && !wouldBeRoot
        ? { state: "bound" as const }
        : {
            state: "blocked" as const,
            failure: wouldBeRoot
              ? failure("denied", "docker")
              : failure("unsupported_surface", "workspace"),
          }),
    },
  };
  yield* written(yield* store.bindings.insert(status));
}, publicResult);
