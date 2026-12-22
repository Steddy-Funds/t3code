import { fleetUnsavedLoss, fleetUnsavedNote } from "@t3tools/client-runtime/state/compute-fleet";
import type { ComputeFailure, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";

import { useThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useSandboxTime } from "./SandboxStatus";

/** The threads whose work kept their sandbox from being stopped, and what each would lose. */
export function UnsavedThreads({
  environmentId,
  unsaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly unsaved: NonNullable<ComputeFailure["unsaved"]>;
}) {
  const m = useMessages();
  const savedTime = useSandboxTime();
  return (
    <div role="alert" className="flex max-w-full flex-col gap-1 text-sm">
      <p className="font-medium">{fleetUnsavedNote(unsaved.length, m)}</p>
      <ul className="flex flex-col gap-1">
        {unsaved.map((thread) => (
          <li key={thread.threadId} className="flex min-w-0 flex-col">
            <ComputeThreadLink threadRef={{ environmentId, threadId: thread.threadId }} />
            <span className="text-muted-foreground wrap-anywhere">
              {fleetUnsavedLoss(thread, savedTime, m)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ComputeThreadLink({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const title = useThreadShell(threadRef)?.title;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      dir="auto"
      className="truncate underline-offset-4 hover:underline"
    >
      {title ?? gt`Thread ${{ id: threadRef.threadId.slice(-8) }}`}
    </Link>
  );
}
