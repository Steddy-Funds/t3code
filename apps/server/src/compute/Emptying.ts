import {
  ComputeTargetId,
  type ComputeBinding,
  type ComputeDigest,
  type ComputeWorkspaceId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { goesOn } from "./Allowance.ts";
import { lastSave } from "./Bindings.ts";
import type { ComputeService } from "./ComputeService.ts";
import {
  failure,
  fingerprint,
  madeByThread,
  publicResult,
  readBinding,
  required,
  sameTarget,
  START,
  taskParent,
  threadRoot,
  written,
} from "./Core.ts";
import { doneIdleAfter, retryAfter } from "./Limits.ts";
import { isQuiet, ownJobs } from "./Reclaim.ts";
import type { ControllerPorts } from "./Routing.ts";
import { captureWithKept, EMPTY } from "./workspace/AutoCapture.ts";
import { contentDigest } from "./workspace/Manifest.ts";
import { isGone, workspaceAccess } from "./WorkspaceAccess.ts";

/**
 * Where a thread is whose folder was deleted. No sandbox has this name, so it reads as ended. Only
 * threads that shared the folder have the same.
 */
const nowhere = (id: ComputeWorkspaceId) => ({
  targetId: ComputeTargetId.make(`emptied:${id}`),
  generation: 1,
});

interface Left {
  readonly binding: ComputeBinding;
  /** No thread has worked in it. */
  readonly unused?: boolean;
  /** Those that go on from the save once their folder is deleted, as they were before. */
  readonly group?: ReadonlyArray<ComputeBinding>;
}

/**
 * Deletes the folders that threads leave in a sandbox that others keep running, so that its disk
 * lasts. A task's folder goes once it is over, and only while a snapshot has everything in it that
 * Git doesn't ignore. The worker decides that. The thread's next message goes on from the snapshot.
 */
export function emptying(ports: ControllerPorts, capture: ComputeService["Service"]["capture"]) {
  const { store, policy } = ports;
  /** A restart forgets these. They then stay until the sandbox ends. */
  const left = new Map<ComputeWorkspaceId, Left>();
  const retryAt = new Map<ComputeWorkspaceId, number>();
  /** What can't all be saved, and since when. Another try helps only once something has changed. */
  const kept = new Map<ComputeWorkspaceId, { readonly saves: string; readonly atMs: number }>();

  /** For a thread that works elsewhere with all its files, or a copy that a failed start left. */
  const emptyLater = (binding: ComputeBinding, unused = false) =>
    Effect.sync(() => {
      left.set(binding.workspaceId, { binding, unused });
      retryAt.delete(binding.workspaceId);
    });

  const savesOf = Effect.fn("ComputeEmptying.savesOf")(function* (
    group: ReadonlyArray<ComputeBinding>,
  ) {
    const saves = yield* Effect.forEach(group, ({ threadId }) => readBinding(store, threadId));
    return fingerprint(saves.map(({ status }) => status.binding?.snapshotDigest));
  });

  const hasChanged = Effect.fn("ComputeEmptying.hasChanged")(function* (
    id: ComputeWorkspaceId,
    group: ReadonlyArray<ComputeBinding>,
  ) {
    const last = kept.get(id);
    if (!last || last.saves !== (yield* savesOf(group))) return true;
    const sent = yield* Effect.forEach(group, ({ threadId }) =>
      store.operations.sentSince(threadId, last.atMs),
    );
    return sent.some((receipts) => receipts.length > 0);
  });

  const isOver = Effect.fn("ComputeEmptying.isOver")(function* (
    binding: ComputeBinding,
    now: number,
  ) {
    const { threadId } = binding;
    if (binding.state !== "bound" || (yield* taskParent(store, threadId)) === null) return false;
    // A person goes on writing there.
    if (yield* policy.isSideChat(threadId)) return false;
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
      const row = yield* store.targets.get(target.targetId);
      for (const group of groups.values()) {
        const folders = group.map(({ threadId }) => threadRoot(threadId, row?.value));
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
    // A task that waits for its own subagents goes on once they are done, wherever they work.
    const waits = Effect.fnUntraced(function* ({ threadId }: ComputeBinding) {
      for (const { value } of yield* store.delegations.below(threadId))
        if ((yield* store.runs.active(value.threadId)) || (yield* policy.inTurn(value.threadId)))
          return true;
      return false;
    });
    return yield* Effect.filter(found, (group) =>
      Effect.map(Effect.forEach(group, waits), (all) => !all.includes(true)),
    );
  });

  const contentOf = Effect.fn("ComputeEmptying.contentOf")(function* (digest: string | null) {
    const row = digest === null ? null : yield* store.snapshots.get(digest);
    return contentDigest((yield* required(row, "digest")).value);
  });

  const ask = Effect.fn("ComputeEmptying.ask")(function* (
    binding: ComputeBinding,
    revision: number,
    saved: ComputeDigest | null,
    check?: true,
  ) {
    const { threadId } = binding;
    const actor = { kind: "t3", threadId } as const;
    const authority = yield* policy.resolve(actor, threadId);
    const access = workspaceAccess(ports, actor, authority, { ...binding, revision }, "capture");
    yield* access.request({ kind: "empty", saved, ...(check && { check }) });
  });

  /** Changes the bindings of a group at once, if they are all as `isAsBefore` wants them. */
  const update = Effect.fn("ComputeEmptying.update")(function* (
    group: ReadonlyArray<ComputeBinding>,
    isAsBefore: (now: ComputeBinding, before: ComputeBinding) => boolean,
    change: (now: ComputeBinding, before: ComputeBinding) => ComputeBinding,
  ) {
    const rows = [];
    for (const before of group) {
      const { row, status } = yield* readBinding(store, before.threadId);
      const { binding } = status;
      if (!row || binding?.state !== "bound" || binding.revision !== before.revision) return false;
      if (status.move || !isAsBefore(binding, before)) return false;
      rows.push({ row, next: { ...status, binding: change(binding, before) } });
    }
    for (const { row, next } of rows)
      yield* written(yield* store.bindings.replace(next, row.version));
    return true;
  });

  const saveAndLeave = Effect.fn("ComputeEmptying.saveAndLeave")(function* (
    group: ReadonlyArray<ComputeBinding>,
    now: number,
  ) {
    const last = group.at(-1);
    if (!last || !(yield* hasChanged(last.workspaceId, group))) return;
    const { workspaceId, target } = last;
    const keep = Effect.map(savesOf(group), (saves) => {
      kept.set(workspaceId, { saves, atMs: now });
    });
    const results = yield* Effect.forEach(group, (binding) =>
      captureWithKept(capture, binding, `${EMPTY}${now}`),
    );
    if (results.includes("later")) return;
    if (results.some((result) => result !== "saved")) return yield* keep;
    const saved: ComputeBinding[] = [];
    for (const before of group) {
      const { binding } = (yield* readBinding(store, before.threadId)).status;
      if (binding) saved.push({ ...before, snapshotDigest: binding.snapshotDigest });
    }
    const contents = yield* Effect.forEach(saved, (one) => contentOf(one.snapshotDigest));
    const [content] = contents;
    if (!content || contents.length < group.length || contents.some((one) => one !== content))
      return;
    const whole = yield* ask(last, last.revision, content, true).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => error._tag === "ComputeFailure" && error.code === "unsupported_surface",
        () => Effect.succeed(false),
      ),
    );
    if (!whole) return yield* keep;
    const emptied = yield* store.transaction(
      Effect.gen(function* () {
        const emptiedAtMs = yield* Clock.currentTimeMillis;
        for (const binding of group) {
          const { status } = yield* readBinding(store, binding.threadId);
          const save = yield* lastSave(store, status);
          if (!save || save.partly || (yield* isGone(store, binding))) return false;
          if (!(yield* isQuiet(ports, binding, now))) return false;
        }
        const there = yield* store.bindings.forTarget(target.targetId);
        if (
          there.filter(({ value }) => value.binding?.workspaceId === workspaceId).length >
          group.length
        )
          return false;
        return yield* update(
          saved,
          (binding, before) =>
            sameTarget(binding.target, target) && binding.snapshotDigest === before.snapshotDigest,
          (binding) => ({ ...binding, target: nowhere(workspaceId), emptiedAtMs }),
        );
      }),
    );
    if (!emptied) return;
    kept.delete(workspaceId);
    retryAt.delete(workspaceId);
    left.set(workspaceId, { binding: saved.at(-1) ?? last, group: saved });
  });

  const empty = Effect.fn("ComputeEmptying.empty")(function* ({ binding, unused, group }: Left) {
    const { threadId, workspaceId, target, roots, snapshotDigest } = binding;
    // The worker is told this one, and a thread that comes back meanwhile has another.
    const { revision } = (yield* readBinding(store, threadId)).status;
    if (!(yield* isGone(store, binding))) {
      // A fork can have stayed in the same files, and a thread can have come back to them.
      const there = yield* store.bindings.forTarget(target.targetId);
      if (
        there.some(
          ({ value }) =>
            value.binding &&
            value.binding.state !== "blocked" &&
            (value.binding.workspaceId === workspaceId ||
              value.binding.roots.some((root) => roots.includes(root))),
        )
      )
        return yield* failure("stale_binding", "workspace");
      // A person's command there goes on without the thread, with the caches that go too.
      const jobs = yield* store.jobs.forTarget(target.targetId);
      if (jobs.some(({ value }) => value.threadId === threadId))
        return yield* failure("busy", "job");
      const saved = unused ? null : yield* contentOf(snapshotDigest);
      yield* ask(binding, revision, saved).pipe(
        // It deleted nothing, so the threads stay where they are.
        Effect.tapError(({ code }) =>
          group && (code === "unsupported_surface" || code === "snapshot_mismatch")
            ? store.transaction(
                update(
                  group,
                  ({ emptiedAtMs }) => emptiedAtMs !== undefined,
                  ({ emptiedAtMs: _, ...now }, before) => ({ ...now, target: before.target }),
                ),
              )
            : Effect.void,
        ),
      );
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
      for (const [id, one] of left) yield* attempt(id, now, empty(one));
      for (const group of yield* finished(now))
        if (group[0]) yield* attempt(group[0].workspaceId, now, saveAndLeave(group, now));
    }).pipe(
      publicResult,
      Effect.catch(({ code }) => Effect.logWarning("Finished tasks not checked", { code })),
      Effect.repeat(Schedule.spaced("30 seconds")),
    ),
  };
}
