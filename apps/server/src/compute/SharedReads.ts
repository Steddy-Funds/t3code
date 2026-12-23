import type { ComputeFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";

/**
 * One read per key at a time. Whoever asks while one runs shares the next, which begins after it
 * and so sees what changed meanwhile. A read ends once nobody waits for it any more. It runs with the
 * rights of whoever asked first, so when it fails the others ask again.
 */
export function sharedReads<A>() {
  interface Read {
    readonly fiber: Fiber.Fiber<A, ComputeFailure>;
    readers: number;
  }
  const locks = new Map<string, Semaphore.Semaphore>();
  const next = new Map<string, Read>();
  const join = (key: string, read: Effect.Effect<A, ComputeFailure>) =>
    Effect.suspend(() => {
      const found = next.get(key);
      if (found) {
        found.readers++;
        return Effect.succeed({ joined: found, own: false });
      }
      const lock = locks.get(key) ?? Semaphore.makeUnsafe(1);
      locks.set(key, lock);
      let begun = false;
      const begin = Effect.suspend(() => {
        begun = true;
        next.delete(key);
        return read;
      });
      return Effect.map(Effect.forkDetach(lock.withPermit(begin)), (fiber) => {
        const joined: Read = { fiber, readers: 1 };
        if (!begun) next.set(key, joined);
        return { joined, own: true };
      });
    });
  const leave = (key: string, read: Read) =>
    Effect.suspend(() => {
      if (--read.readers > 0) return Effect.void;
      if (next.get(key) === read) next.delete(key);
      return Fiber.interrupt(read.fiber);
    });
  const share = (
    key: string,
    read: Effect.Effect<A, ComputeFailure>,
  ): Effect.Effect<A, ComputeFailure> =>
    Effect.acquireUseRelease(
      join(key, read),
      ({ joined, own }) =>
        Fiber.join(joined.fiber).pipe(
          Effect.map((found) => ({ found })),
          Effect.catchIf(
            () => !own,
            () => Effect.succeed(null),
          ),
        ),
      ({ joined }) => leave(key, joined),
    ).pipe(Effect.flatMap((result) => (result ? Effect.succeed(result.found) : share(key, read))));
  return share;
}
