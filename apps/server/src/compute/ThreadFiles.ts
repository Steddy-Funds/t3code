import type {
  ComputeChanges,
  ComputeChangesInput,
  ComputeChangesRequest,
  ComputeCommitChangesInput,
  ComputeFailure,
  ComputeFilesInput,
  ComputeSearchFilesInput,
} from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";

import type { ComputeActor, ComputeWorkspacePort } from "./ComputePorts.ts";
import { failure, fingerprint, publicResult, readBinding, required } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { sharedReads } from "./SharedReads.ts";
import { validPath } from "./workspace/Policy.ts";
import { checkBound, isGone, workspaceAccess } from "./WorkspaceAccess.ts";

/** Whether the sandbox stays shut to this thread, so that only its last save is left to show. */
export const isShut = ({ code, reason }: ComputeFailure) => {
  switch (code) {
    case "unavailable":
      // The sandbox answered with `workspace`: what went wrong there says more than an old save.
      return reason !== "storage" && reason !== "workspace";
    case "denied":
      return reason === "grant";
    case "no_capacity":
      return reason === "lease" || reason === "unknown_cost";
    case "budget_exceeded":
      return reason === "rate";
    default:
      return false;
  }
};

/** The sandbox started before an update that this read needs. */
const isOlder = ({ code, reason }: ComputeFailure) =>
  code === "unsupported_surface" && reason === "outdated";

/** Reads of a thread's own files. None of them waits for a save or takes part in one. */
export function threadFiles(ports: ControllerPorts) {
  const { store, policy, workspaces } = ports;
  const shared = sharedReads<ComputeChanges>();

  const view = Effect.fn("ComputeController.view")(function* <A>(
    actor: ComputeActor,
    { threadId, bindingRevision }: ComputeChangesInput,
    read: (
      from: Parameters<ComputeWorkspacePort["changes"]>[0],
      root: string,
    ) => Effect.Effect<A, ComputeFailure>,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const { status } = yield* readBinding(store, threadId, bindingRevision);
    const bound = status.binding;
    if (!bound) return yield* failure("stale_binding", "workspace");
    const [root = ""] = bound.roots;
    const saved = Effect.gen(function* () {
      const { value } = yield* required(
        bound.snapshotDigest ? yield* store.snapshots.get(bound.snapshotDigest) : null,
        "digest",
      );
      const savedAtMs = status.savedAtMs ?? value.verifiedAtMs;
      return { ...(yield* read(value, root)), savedAtMs };
    });
    if (bound.state !== "bound" || (yield* isGone(store, bound))) return yield* saved;
    return yield* checkBound(ports, authority, bindingRevision).pipe(
      Effect.flatMap((binding) =>
        read(workspaceAccess(ports, actor, authority, binding, "read"), root),
      ),
      // Without a save, why the sandbox can't be read says more.
      Effect.catchIf(
        (error) => bound.snapshotDigest !== null && (isShut(error) || isOlder(error)),
        (error) => (isOlder(error) ? Effect.mapError(saved, () => error) : saved),
      ),
    );
  });

  /** An agent names its files from the sandbox's root. */
  const within = (root: string, path: string) => {
    const at = path === root ? "" : (workspaceRelativeFilePath(path, root) ?? path);
    return at === "" || validPath(at) ? Effect.succeed(at) : failure("denied", "roots");
  };

  return {
    files: Effect.fn("ComputeService.files")(
      (actor: ComputeActor, input: ComputeFilesInput) =>
        view(actor, input, (from, root) =>
          Effect.flatMap(within(root, input.path), (path) => workspaces.files(from, path)),
        ),
      publicResult,
    ),
    file: Effect.fn("ComputeService.file")(
      (actor: ComputeActor, input: ComputeFilesInput) =>
        view(actor, input, (from, root) =>
          Effect.flatMap(within(root, input.path), (path) => workspaces.file(from, path)),
        ),
      publicResult,
    ),
    searchFiles: Effect.fn("ComputeService.searchFiles")(
      (actor: ComputeActor, { query, limit, ...input }: ComputeSearchFilesInput) =>
        view(actor, input, (from) => workspaces.searchFiles(from, { query, limit })),
      publicResult,
    ),
    changes: Effect.fn("ComputeService.changes")(function* (
      actor: ComputeActor,
      { known, ...input }: ComputeChangesRequest,
    ) {
      const { savedAtMs, ...found } = yield* view(
        actor,
        input,
        (from): Effect.Effect<ComputeChanges, ComputeFailure> => {
          const read = workspaces.changes(from);
          return "request" in from ? shared(from.workspaceId, read) : read;
        },
      );
      const digest = fingerprint(found);
      const same = known === digest && { files: [], patch: "", unchanged: true as const };
      return { ...found, ...same, digest, ...(savedAtMs !== undefined && { savedAtMs }) };
    }, publicResult),
    commitChanges: Effect.fn("ComputeService.commitChanges")(
      (actor: ComputeActor, input: ComputeCommitChangesInput) =>
        view(actor, input, (from) => workspaces.commitChanges(from, input.commit)),
      publicResult,
    ),
  };
}
