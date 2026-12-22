import type { ComputeBinding, ComputeWorkspaceId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { goesOn } from "./Allowance.ts";
import { lastSave } from "./Bindings.ts";
import type { ComputeService } from "./ComputeService.ts";
import {
  lineage,
  madeByThread,
  publicResult,
  readBinding,
  sameTarget,
  START,
  taskParent,
  threadRoot,
  written,
} from "./Core.ts";
import { doneIdleAfter, isQuiet, ownJobs, retryAfter } from "./Reclaim.ts";
import type { ControllerPorts } from "./Routing.ts";
import { captureQuietly } from "./workspace/AutoCapture.ts";
import { isGone, workspaceAccess } from "./WorkspaceAccess.ts";

/**
 * Deletes what threads leave in a sandbox that others keep running, so that its disk lasts. A task's
 * files go once it is over and a snapshot has all of them, from which its next message goes on.
 */
export function emptying(ports: ControllerPorts, capture: ComputeService["Service"]["capture"]) {
  const { store, policy } = ports;
  /** A restart forgets these. They then stay until the sandbox ends. */
  const left = new Map<ComputeWorkspaceId, ComputeBinding>();
  const retryAt = new Map<ComputeWorkspaceId, number>();

  /** For a thread that works in another sandbox now, with all its files. */
  const emptyLater = (binding: ComputeBinding) =>
    Effect.sync(() => {
      left.set(binding.workspaceId, binding);
      retryAt.delete(binding.workspaceId);
    });

  const isOver = Effect.fn("ComputeEmptying.isOver")(function* (
    binding: ComputeBinding,
    now: number,
  ) {
    const { threadId } = binding;
    if (binding.state !== "bound" || (yield* taskParent(store, threadId)) === null) return false;
    const endedAtMs = (yield* store.runs.latest(threadId))?.value.endedAtMs ?? null;
    return (
      endedAtMs !== null &&
      now - endedAtMs >= doneIdleAfter &&
      (yield* isQuiet(ports, binding)) &&
      // A service it left can still be watched.
      (yield* ownJobs(store, binding)).length === 0
    );
  });

  const canGoOn = Effect.fn("ComputeEmptying.canGoOn")(function* ({ threadId }: ComputeBinding) {
    const next = yield* goesOn(ports, threadId);
    return next !== null && !("problem" in next && next.problem.reason !== "no_room");
  });

  /** The workspaces that only tasks that are over have, in sandboxes that others still use. */
  const finished = Effect.fn("ComputeEmptying.finished")(function* (now: number) {
    const found: ComputeBinding[][] = [];
    for (const { value: receipt } of yield* store.operations.provisions(now)) {
      const { target } = receipt;
      if (!target || !madeByThread(receipt) || !receipt.clientRequestId.startsWith(START)) continue;
      const groups = new Map<ComputeWorkspaceId, ComputeBinding[]>();
      for (const { value } of yield* store.bindings.forTarget(target.targetId))
        if (value.binding && sameTarget(value.binding.target, target))
          groups.set(value.binding.workspaceId, [
            ...(groups.get(value.binding.workspaceId) ?? []),
            value.binding,
          ]);
      const over = [];
      for (const group of groups.values()) {
        const folders = group.map(({ threadId }) => threadRoot(threadId));
        if (
          group.every(({ roots }) => roots.every((root) => folders.includes(root))) &&
          (yield* Effect.forEach(group, (binding) => isOver(binding, now))).every(Boolean) &&
          (yield* Effect.forEach(group, canGoOn)).every(Boolean)
        )
          over.push(group);
      }
      // Otherwise the sandbox itself stops.
      if (over.length < groups.size) found.push(...over);
    }
    if (!found.length) return found;
    // A task that waits for its own subagents goes on once they are done.
    const awaited = new Set<ThreadId>();
    for (const { value } of yield* store.bindings.active()) {
      const { threadId } = value;
      if ((yield* store.runs.active(threadId)) || (yield* policy.inTurn(threadId)))
        for (const above of yield* lineage(store, threadId)) awaited.add(above);
    }
    return found.filter((group) => !group.some(({ threadId }) => awaited.has(threadId)));
  });

  const saveAndLeave = Effect.fn("ComputeEmptying.saveAndLeave")(function* (
    group: ReadonlyArray<ComputeBinding>,
    now: number,
  ) {
    const saved = yield* Effect.forEach(group, (binding) =>
      captureQuietly(capture, binding, `empty:${now}`),
    );
    if (saved.some((result) => result !== "saved")) return;
    const emptied = yield* store.transaction(
      Effect.gen(function* () {
        const emptiedAtMs = yield* Clock.currentTimeMillis;
        for (const { threadId, revision, workspaceId } of group) {
          const { row, status } = yield* readBinding(store, threadId);
          const { binding } = status;
          if (!row || binding?.state !== "bound" || binding.revision !== revision) return false;
          if (status.move || (yield* isGone(store, binding))) return false;
          const save = yield* lastSave(store, status);
          if (!save || save.partly || !(yield* isQuiet(ports, binding, now))) return false;
          const there = yield* store.bindings.forTarget(binding.target.targetId);
          if (
            there.some(
              ({ value }) =>
                value.binding?.workspaceId === workspaceId &&
                !group.some((known) => known.threadId === value.threadId),
            )
          )
            return false;
        }
        for (const { threadId } of group) {
          const { row, status } = yield* readBinding(store, threadId);
          if (row && status.binding)
            yield* written(
              yield* store.bindings.replace(
                { ...status, binding: { ...status.binding, emptiedAtMs } },
                row.version,
              ),
            );
        }
        return true;
      }),
    );
    const [first] = group;
    if (emptied && first) yield* emptyLater(first);
  });

  const empty = Effect.fn("ComputeEmptying.empty")(function* (binding: ComputeBinding) {
    const { threadId, workspaceId, target } = binding;
    const there = yield* store.bindings.forTarget(target.targetId);
    // A fork can have stayed in the same files.
    if (
      !(yield* isGone(store, binding)) &&
      !there.some(({ value }) => value.binding?.workspaceId === workspaceId)
    ) {
      const actor = { kind: "t3", threadId } as const;
      const { revision } = (yield* readBinding(store, threadId)).status;
      const authority = yield* policy.resolve(actor, threadId);
      const access = workspaceAccess(ports, actor, authority, { ...binding, revision }, "capture");
      yield* access.request({ kind: "empty" });
    }
    left.delete(workspaceId);
  });

  const attempt = (
    id: ComputeWorkspaceId,
    now: number,
    run: Effect.Effect<void, Effect.Error<ReturnType<typeof empty | typeof saveAndLeave>>>,
  ) => {
    if (now < (retryAt.get(id) ?? 0)) return Effect.void;
    retryAt.set(id, now + retryAfter);
    return run.pipe(
      publicResult,
      Effect.catch(({ code }) => {
        // Only an answer can come later. Whatever else is refused stays refused.
        if (code !== "unavailable" && code !== "busy") left.delete(id);
        return Effect.logInfo("Files of a thread not deleted from a sandbox", { id, code });
      }),
      // Not awaited: a sandbox that hangs must not hold up the others.
      Effect.forkChild,
      Effect.asVoid,
    );
  };

  return {
    emptyLater,
    emptyUnused: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const [id, at] of retryAt) if (at <= now) retryAt.delete(id);
      for (const [id, binding] of left) yield* attempt(id, now, empty(binding));
      for (const group of yield* finished(now))
        if (group[0]) yield* attempt(group[0].workspaceId, now, saveAndLeave(group, now));
    }).pipe(
      publicResult,
      Effect.catch(({ code }) => Effect.logWarning("Finished tasks not checked", { code })),
      Effect.repeat(Schedule.spaced("30 seconds")),
    ),
  };
}
