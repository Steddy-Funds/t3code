import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";
import type { Store } from "../Core.ts";
import { isGone } from "../WorkspaceAccess.ts";
import { FILES_KEPT_MS } from "./Retention.ts";

/**
 * Deletes the replaced and removed saved values of each project that none of its sandboxes and saves
 * can still hold: all of those were filled after the change.
 */
export const forgetRetiredValues = Effect.fn("ComputeWorkspaces.forgetRetiredValues")(function* (
  store: Store,
  projects: Pick<ProjectStoreV2["Service"], "list">,
  threads: Pick<ProjectionStoreV2["Service"], "findThread">,
  settings: Pick<ServerSettingsService["Service"], "retiredSavedValues" | "forgetSavedValues">,
) {
  // Whatever starts after this has no older value.
  const now = yield* Clock.currentTimeMillis;
  const waiting = yield* Effect.filter(yield* projects.list(), ({ projectId }) =>
    settings.retiredSavedValues(projectId).pipe(Effect.map((values) => values.length > 0)),
  );
  if (!waiting.length) return;

  const oldest = new Map<ProjectId, number>();
  const count = Effect.fnUntraced(function* (threadId: ThreadId, atMs: number) {
    const projectId = (yield* threads.findThread(threadId))?.projectId;
    if (projectId) oldest.set(projectId, Math.min(oldest.get(projectId) ?? now, atMs));
  });
  const { bindings, operations, runs, snapshots, workspaces } = store;

  for (const { value } of yield* bindings.active()) {
    const { binding, threadId } = value;
    if (!binding) continue;
    const gone = yield* isGone(store, binding);
    if (gone && !binding.snapshotDigest) continue;
    yield* count(threadId, (yield* workspaces.get(binding.workspaceId))?.value.filledAtMs ?? 0);
    if (gone) continue;
    // Outside its folder, a thread can have files from before that.
    const receipts = yield* operations.ofTarget(binding.target.targetId);
    const create = receipts.find((receipt) => receipt.value.verb === "create");
    yield* count(threadId, create?.value.createdAtMs ?? 0);
  }
  // Also those that a thread has left.
  for (const { value } of yield* operations.provisions(now)) {
    const { target, threadId, createdAtMs } = value;
    if (threadId && !(target && (yield* isGone(store, { target }))))
      yield* count(threadId, createdAtMs);
  }
  for (const { threadId, endedAtMs, snapshots: digests } of yield* runs.kept()) {
    if (endedAtMs !== null && endedAtMs < now - FILES_KEPT_MS) continue;
    for (const digest of digests) {
      const snapshot = (yield* snapshots.get(digest))?.value;
      if (!snapshot) continue;
      yield* count(threadId, (yield* workspaces.get(snapshot.workspaceId))?.value.filledAtMs ?? 0);
    }
  }
  for (const { projectId } of waiting)
    yield* settings.forgetSavedValues(projectId, oldest.get(projectId) ?? now);
});
