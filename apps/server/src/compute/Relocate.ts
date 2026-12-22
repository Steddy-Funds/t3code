import type { ComputeMove } from "@t3tools/contracts";

import { END_NOTICES, LASTS, MOVE_AGAIN_AFTER, NEW_BEFORE_END } from "./Limits.ts";

/** What T3 knows of a thread and its sandbox as a turn starts, before any of it has run. */
export interface Situation {
  readonly now: number;
  /** T3 made the sandbox, and nobody reserved it. One of a person's is left only by them. */
  readonly madeByT3: boolean;
  /** The setting lets T3 move threads, and nobody chose that this one stays. */
  readonly mayMove: boolean;
  /** The thread does a task in the files of the thread that gave it, which stay where that is. */
  readonly inParentsFiles: boolean;
  /** Another turn or a command works in its files. A dev server or terminal ends with a move. */
  readonly heldByWork: boolean;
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
  if (!at.madeByT3 || !at.mayMove || at.inParentsFiles || at.heldByWork) return null;
  if (at.failedAtMs !== null && at.now - at.failedAtMs < MOVE_AGAIN_AFTER) return null;
  const left = at.endsAtMs === null || at.getsMoreTime ? Infinity : at.endsAtMs - at.now;
  // It has ended, and the thread goes on from its last save as after any other end.
  if (left <= 0) return null;
  if (left <= LASTS) return { why: "ends", makesNew: at.emptying || left <= NEW_BEFORE_END };
  return at.emptying ? { why: "emptying", makesNew: true } : null;
};

/** How many of the notices before its end are due with this much time left. */
export const noticesDue = (leftMs: number) => END_NOTICES.filter((at) => leftMs <= at).length;
