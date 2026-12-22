import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeMove,
  ComputeSandboxTarget,
  ComputeTargetRef,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { currentBudget } from "./Accounting.ts";
import { readBinding, taskParent, type Store } from "./Core.ts";
import { STOP_AHEAD_MS } from "./Drivers.ts";
import { getsMoreTime, type Refusals } from "./Extension.ts";
import { END_NOTICES, LASTS, MOVE_AGAIN_AFTER, NEW_BEFORE_END } from "./Limits.ts";
import { connectionOf } from "./Placement.ts";
import { isQuiet, ownJobs, startOf } from "./Reclaim.ts";
import type { ControllerPorts } from "./Routing.ts";

/** What T3 knows of a thread and its sandbox as a turn starts, before any of it has run. */
export interface Situation {
  readonly now: number;
  /** T3 made the sandbox, and nobody reserved it. One of a person's is left only by them. */
  readonly madeByT3: boolean;
  /** The setting lets T3 move threads, and nobody chose that this one stays. */
  readonly mayMove: boolean;
  /** The thread does a task in the files of the thread that gave it, which stay where that is. */
  readonly inParentsFiles: boolean;
  /** Null for one that isn't made for a time. */
  readonly endsAtMs: number | null;
  readonly getsMoreTime: boolean;
  /** Its provider takes no new sandboxes and gives up those it has. */
  readonly emptying: boolean;
  /** When T3 last failed to move the thread out of this sandbox. */
  readonly failedAtMs: number | null;
}

export interface Relocation {
  readonly why: NonNullable<ComputeMove["why"]>;
  /** A sandbox may be made for it. Otherwise it only joins one that runs. */
  readonly makesNew: boolean;
}

/** Whether T3 moves a thread before its turn runs, and why. Null where it stays. */
export const relocation = (at: Situation): Relocation | null => {
  if (!at.madeByT3 || !at.mayMove || at.inParentsFiles) return null;
  if (at.failedAtMs !== null && at.now - at.failedAtMs < MOVE_AGAIN_AFTER) return null;
  const left = at.endsAtMs === null || at.getsMoreTime ? Infinity : at.endsAtMs - at.now;
  // It has ended, and the thread goes on from its last save as after any other end.
  if (left <= 0) return null;
  if (left <= LASTS) return { why: "ends", makesNew: at.emptying || left <= NEW_BEFORE_END };
  return at.emptying ? { why: "emptying", makesNew: true } : null;
};

/** How many of the notices before its end are due with this much time left. */
export const noticesDue = (leftMs: number) => END_NOTICES.filter((at) => leftMs <= at).length;

/** When T3 stops a sandbox, which is a little before its provider would. */
export const endOf = ({ expiresAtMs }: ComputeSandboxTarget) =>
  expiresAtMs === null ? null : expiresAtMs - STOP_AHEAD_MS;

/** The start that made a sandbox, where T3 made it by itself and nobody reserved it since. */
const ownStart = Effect.fn("ComputeRelocate.ownStart")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  const start = yield* startOf(store, target);
  if (!start) return null;
  const holds = yield* store.holds.forTarget(target.targetId);
  return holds.some(({ value }) => value.operationId !== start.operationId) ? null : start;
});

/** Whether the setting and the kind of its sandbox let T3 move a thread by itself. */
export const movesByItself = Effect.fn("ComputeRelocate.movesByItself")(function* (
  store: Store,
  { target }: ComputeBinding,
) {
  return (
    (yield* currentBudget(store))?.value.policy.moveByItself !== false &&
    (yield* ownStart(store, target)) !== null
  );
});

/**
 * Whether a thread leaves its sandbox now, for a turn of it that waits for the answer. `held` where
 * that has to wait for other work in its files.
 */
export const readRelocation = Effect.fn("ComputeRelocate.read")(function* (
  { store, policy }: Pick<ControllerPorts, "store" | "policy">,
  refusals: Refusals,
  { threadId, binding, stays, move, switching }: ComputeBindingStatus,
  failedAtMs: number | null,
) {
  if (binding?.state !== "bound" || binding.emptiedAtMs !== undefined) return null;
  if ((move && !move.problem) || (switching && !switching.problem)) return null;
  const { target: at, workspaceId } = binding;
  const target = (yield* store.targets.get(at.targetId))?.value;
  const now = yield* Clock.currentTimeMillis;
  const connection = connectionOf(target, at, now);
  if (!target || connection === "stopped" || connection === "unreachable") return null;
  const start = yield* ownStart(store, at);
  if (!start) return null;
  const situation = {
    now,
    madeByT3: true,
    mayMove: !stays && (yield* currentBudget(store))?.value.policy.moveByItself !== false,
    inParentsFiles: false,
    endsAtMs: endOf(target),
    getsMoreTime: yield* getsMoreTime(store, refusals, target, start),
    emptying: (yield* store.adapters.get(target.adapterId))?.value.draining === true,
    failedAtMs,
  };
  // Most turns end here, before anything more is read.
  if (!relocation(situation)) return null;
  const parent = yield* taskParent(store, threadId);
  const parents = parent && (yield* readBinding(store, parent)).status.binding;
  const inParentsFiles = parents !== null && parents.workspaceId === workspaceId;
  const leaves = relocation({ ...situation, inParentsFiles });
  return leaves && { ...leaves, binding, held: yield* isHeld({ store, policy }, binding) };
});

/**
 * Whether another turn, or a command that would be cut off, works in a thread's files. A dev server
 * or terminal ends with a move, and its agent is told.
 */
export const isHeld = Effect.fn("ComputeRelocate.isHeld")(function* (
  ports: Pick<ControllerPorts, "store" | "policy">,
  binding: ComputeBinding,
) {
  if (!(yield* isQuiet(ports, binding, undefined, binding.threadId))) return true;
  return (yield* ownJobs(ports.store, binding)).some(
    ({ value }) => value.kind !== "service" && value.kind !== "terminal",
  );
});
