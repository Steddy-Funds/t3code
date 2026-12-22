import type { ComputeChangesInput, ComputeFailure, ComputeFilesInput } from "@t3tools/contracts";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";

import type { ComputeActor, ComputeWorkspacePort } from "./ComputePorts.ts";
import { failure, publicResult, readBinding, required } from "./Core.ts";
import type { ControllerPorts } from "./Routing.ts";
import { checkBound, isGone, workspaceAccess } from "./WorkspaceAccess.ts";

/** Reads of a thread's own files. None of them waits for a save or takes part in one. */
export function threadFiles(ports: ControllerPorts) {
  const { store, policy, workspaces } = ports;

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
    const binding = yield* checkBound(ports, authority, bindingRevision);
    const access = workspaceAccess(ports, actor, authority, binding, "read");
    return yield* read(access, root).pipe(
      Effect.catchIf(
        (error) => error.code === "unavailable" && error.reason !== "storage",
        // Without a save, why the sandbox can't be read says more.
        (error) => (bound.snapshotDigest ? saved : Effect.fail(error)),
      ),
    );
  });

  /** An agent names its files from the sandbox's root. */
  const within = (root: string, path: string) =>
    path === root ? "" : (workspaceRelativeFilePath(path, root) ?? path);

  return {
    files: Effect.fn("ComputeService.files")(
      (actor: ComputeActor, input: ComputeFilesInput) =>
        view(actor, input, (from, root) => workspaces.files(from, within(root, input.path))),
      publicResult,
    ),
    file: Effect.fn("ComputeService.file")(
      (actor: ComputeActor, input: ComputeFilesInput) =>
        view(actor, input, (from, root) => workspaces.file(from, within(root, input.path))),
      publicResult,
    ),
    changes: Effect.fn("ComputeService.changes")(
      (actor: ComputeActor, input: ComputeChangesInput) =>
        view(actor, input, (from) => workspaces.changes(from)),
      publicResult,
    ),
  };
}
