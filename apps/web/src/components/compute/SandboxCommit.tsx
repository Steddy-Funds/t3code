import type { ComputeBinding, ComputeCommits, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { computeEnvironment } from "~/state/compute";
import { useEnvironmentQuery } from "~/state/query";
import { FileSurfaceFailure, FileSurfaceLoading } from "../files/fileSurfaceChrome";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { ChangesView } from "./SandboxPanels";
import { shortCommit } from "./sandbox.logic";
import { useSandboxTime } from "./SandboxStatus";

/** What one commit in a sandbox changed, over the list it was opened from. */
export function SandboxCommit({
  threadRef: { environmentId, threadId },
  binding,
  commit: { id, subject },
  onBack,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly binding: ComputeBinding;
  readonly commit: ComputeCommits["commits"][number];
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const formatTime = useSandboxTime();
  const { data, error, refresh } = useEnvironmentQuery(
    computeEnvironment.commitChanges({
      environmentId,
      input: { threadId, bindingRevision: binding.revision, commit: id },
    }),
  );
  const { message = "", merge, savedAtMs } = data ?? {};
  // The list has the first line, cut when it is long.
  const rest = message.startsWith(subject) ? message.slice(subject.length).trim() : message;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onBack();
      }}
    >
      <DialogPopup className="h-[85dvh] max-w-5xl">
        <DialogHeader>
          <DialogTitle>{subject === "" ? shortCommit(id) : subject}</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{shortCommit(id)}</span>
            {merge ? <> · {gt`Merge commit, compared with its first parent`}</> : null}
            {savedAtMs === undefined ? null : (
              <> · {gt`From the last saved files (${{ time: formatTime(savedAtMs) }})`}</>
            )}
          </DialogDescription>
          {rest === "" ? null : (
            <p className="max-h-32 overflow-y-auto whitespace-pre-wrap text-sm wrap-anywhere">
              {rest}
            </p>
          )}
        </DialogHeader>
        <div className="@container/file-surface flex min-h-0 flex-1 flex-col overflow-hidden border-t bg-background">
          {data !== null ? (
            <ChangesView
              changes={data.changes}
              cacheKey={`sandbox:${environmentId}:${threadId}:${id}`}
              empty={<T>This commit changes no files.</T>}
            />
          ) : error === null ? (
            <FileSurfaceLoading />
          ) : (
            <FileSurfaceFailure message={error} onRetry={refresh} />
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onBack}>
            <T context="button, to the previous step">Back</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
