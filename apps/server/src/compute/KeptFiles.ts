import type {
  ComputeBindingStatus,
  ComputeDigest,
  ComputeKept,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { publicResult, readBinding } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";

export interface KeptFiles {
  readonly threadId: ThreadId;
  /** The save they are in. */
  readonly snapshotDigest: ComputeDigest;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly digest: ComputeDigest;
    readonly sizeBytes: number;
  }>;
}

const filesOf = ({ entries }: Pick<ComputeKept, "entries">): KeptFiles["files"] =>
  entries.flatMap(({ path, value }) =>
    value.kind === "file" ? [{ path, digest: value.digest, sizeBytes: value.sizeBytes }] : [],
  );

/** Reads what threads have in the `keep` folder beside their project, from their last saves. */
export const keptFiles = ({ store, workspaces }: ControllerPorts) => {
  /** The thread's own last save, in its sandbox or from before it left that. */
  const lastOf = Effect.fnUntraced(function* (
    { threadId, binding, keptIn }: ComputeBindingStatus,
    known?: ComputeDigest,
  ) {
    const digest = keptIn ?? binding?.snapshotDigest;
    if (!digest || digest === known) return null;
    const snapshot = (yield* store.snapshots.get(digest))?.value;
    if (!snapshot) return null;
    const { kept, workspaceId } = snapshot;
    if (kept) return kept.threadId === threadId ? { digest, kept } : null;
    // Before its first save, a thread can be bound to the save of the one it started from.
    return binding && binding.workspaceId !== workspaceId
      ? null
      : { digest, kept: { threadId, entries: [] } };
  });

  return {
    /** The threads whose last save is not the one in `known`. */
    keptSince: Effect.fn("ComputeService.keptSince")(function* (
      known: ReadonlyMap<ThreadId, ComputeDigest>,
    ) {
      const found: KeptFiles[] = [];
      const rows = [...(yield* store.bindings.active()), ...(yield* store.bindings.withKept())];
      for (const { value: status } of rows) {
        const { threadId } = status;
        const last = yield* lastOf(status, known.get(threadId));
        if (last) found.push({ threadId, snapshotDigest: last.digest, files: filesOf(last.kept) });
      }
      return found;
    }, publicResult),
    readKept: workspaces.readKept,
    /** Copies the folder to this machine for a thread that left its sandbox. Null if it has none. */
    keptHere: Effect.fn("ComputeService.keptHere")(function* (threadId: ThreadId) {
      const { status } = yield* readBinding(store, threadId);
      const last = yield* lastOf(status);
      return last?.kept.entries.length ? yield* workspaces.keptHere(threadId, last.kept) : null;
    }, publicResult),
  };
};
