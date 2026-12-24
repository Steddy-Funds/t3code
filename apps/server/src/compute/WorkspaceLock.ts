import type { ComputeWorkspaceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Semaphore from "effect/Semaphore";

import { isPatient, KeptCut, KeptPatience, NO_PATIENCE } from "./workspace/Kept.ts";

type Holds = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
interface WorkspaceLock {
  readonly withPermit: Holds;
  /** For a save, which can wait for files of the `keep` folder. */
  readonly forSave: Holds;
}
export type LockOf = (id: ComputeWorkspaceId) => WorkspaceLock;

/**
 * One at a time in a workspace, so that no older state of it is ever written over a newer one. Only
 * the wait for files of the `keep` folder holds up nobody: whoever comes ends it, and the save is
 * written with the files that are here. A patient save has time itself, so it ends none.
 */
function workspaceLock(): WorkspaceLock {
  const turn = Semaphore.makeUnsafe(1);
  const wanted = Latch.makeUnsafe(false);
  let waiting = 0;
  let savesWaiting = 0;
  /** By a save that is next. */
  let wasCut = false;
  const cut = Effect.tap(wanted.await, () =>
    Effect.sync(() => {
      wasCut = savesWaiting > 0;
    }),
  );
  const hold = <A, E, R>(effect: Effect.Effect<A, E, R>, hurries: boolean) =>
    Effect.suspend(() => {
      let waits = false;
      const wait = Effect.sync(() => {
        if (!hurries) return;
        waits = true;
        waiting++;
        wanted.openUnsafe();
      });
      const arrive = Effect.sync(() => {
        if (!waits) return;
        waits = false;
        if (--waiting === 0) wanted.closeUnsafe();
      });
      return Effect.acquireUseRelease(
        wait,
        () => turn.withPermit(Effect.andThen(arrive, effect)),
        () => arrive,
      );
    });
  return {
    withPermit: (effect) => hold(effect, true),
    forSave: (effect) =>
      Effect.flatMap(KeptPatience, (patience) => {
        const hurries = !isPatient(patience);
        let waits = hurries;
        const started = Effect.sync(() => {
          if (waits) savesWaiting--;
          waits = false;
        });
        const save = Effect.suspend(() => {
          // The one before was just fetching the same files. What is left of them comes later.
          const own = hurries && wasCut ? NO_PATIENCE : patience;
          wasCut = false;
          return started.pipe(
            Effect.andThen(effect),
            Effect.provideService(KeptPatience, own),
            Effect.provideService(KeptCut, cut),
          );
        });
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            if (hurries) savesWaiting++;
          }),
          () => hold(save, hurries),
          () => started,
        );
      }),
  };
}

export function workspaceLocks(): LockOf {
  const locks = new Map<ComputeWorkspaceId, WorkspaceLock>();
  return (id) => {
    const lock = locks.get(id) ?? workspaceLock();
    locks.set(id, lock);
    return lock;
  };
}
