import {
  computeFailureCopy,
  computeProviderName,
  computeShortName,
  computeStateLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { isHostPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon } from "lucide-react";
import { lazy, type ReactNode } from "react";

import {
  openSandboxDialog,
  useSandboxHostName,
  useThreadCompute,
  useThreadSandboxed,
} from "~/state/compute";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SandboxName } from "./SandboxView";

const SandboxFile = lazy(() => import("./SandboxFile"));

interface BoundProps {
  readonly threadRef: ScopedThreadRef;
  readonly binding: ComputeBinding;
  readonly name: ComputeBindingStatus["targetName"];
}

const needsAttention = (binding: ComputeBinding) =>
  binding.state !== "bound" || binding.failure !== undefined;

/** The header's mark on a thread that runs in a sandbox, and nothing on any other thread. */
export function SandboxBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <BoundBadge threadRef={threadRef} binding={status.binding} name={status.targetName} />
  ) : null;
}

function BoundBadge({ threadRef, binding, name }: BoundProps) {
  const gt = useGT();
  const m = useMessages();
  const host = useSandboxHostName(threadRef.environmentId)(binding.environmentId);
  const attention = needsAttention(binding);
  const state = computeStateLabel(binding.state, m);
  const place = gt`Runs in a sandbox: ${{ provider: computeProviderName(binding.provider, m) }} on ${{ host }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Badge
          variant={attention ? "warning" : "info"}
          size="sm"
          render={<button type="button" onClick={() => openSandboxDialog(threadRef)} />}
        />
      }
      label={
        binding.failure
          ? computeFailureCopy(binding.failure, m)
          : name
            ? `${place} · ${name}`
            : place
      }
    >
      <BoxIcon aria-hidden className="size-3" />
      <span className="max-w-32 truncate">{name ? computeShortName(name) : gt`Sandbox`}</span>
      {attention ? <span>· {state}</span> : null}
    </SharedTooltipTrigger>
  );
}

/** Above the files and changes of a sandboxed thread, which are read from its own machine. */
export function SandboxCopyNote({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  return useThreadSandboxed(threadRef) ? (
    <div className="shrink-0 p-2">
      <Alert size="compact" variant="info">
        <BoxIcon aria-hidden />
        <AlertDescription>
          <T>This is the main machine’s copy. The thread’s changes are in its sandbox.</T>
        </AlertDescription>
      </Alert>
    </div>
  ) : null;
}

/**
 * One file tab. A sandboxed thread's file comes from its sandbox when the path is below the
 * folders there, or when this machine has no such project file. Else this machine's `children`.
 */
export function SandboxFileOr({
  threadRef,
  cwd,
  path,
  children,
  ...view
}: {
  readonly threadRef: ScopedThreadRef;
  readonly cwd: string;
  readonly path: string;
  readonly revision: string | null;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const binding = useThreadCompute(threadRef)?.binding ?? null;
  const there = binding?.roots.some((root) => workspaceRelativeFilePath(path, root) !== null);
  const here = useProjectFileQuery(
    threadRef.environmentId,
    cwd,
    path,
    binding !== null && !there && !isHostPath(path),
    m,
  );
  if (binding === null || !(there || here.readError?.failure === "operation_failed"))
    return children;
  return (
    <SandboxFile
      {...view}
      threadRef={threadRef}
      binding={binding}
      path={there ? path : `${binding.roots[0]}/${path}`}
      missing={there ? null : children}
    />
  );
}

/** Thread details: where the thread runs. Absent while it runs on its own machine. */
export function ThreadDetailsSandbox({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <SandboxSection threadRef={threadRef} binding={status.binding} name={status.targetName} />
  ) : null;
}

function SandboxSection({ threadRef, binding, name }: BoundProps) {
  const gt = useGT();
  const m = useMessages();
  const host = useSandboxHostName(threadRef.environmentId)(binding.environmentId);
  return (
    <ThreadDetailsSection
      headingId="thread-details-sandbox-heading"
      title={gt`Sandbox`}
      actions={
        <Button variant="ghost-muted" size="xs" onClick={() => openSandboxDialog(threadRef)}>
          <T context="verb, change the sandbox">Manage</T>
        </Button>
      }
    >
      <div className="flex flex-col gap-1 px-2.5 text-xs">
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex min-w-0 font-medium">
            {name ? <SandboxName name={name} /> : gt`Sandbox`}
          </span>
          <Badge variant={needsAttention(binding) ? "warning" : "success"} size="sm">
            {computeStateLabel(binding.state, m)}
          </Badge>
        </span>
        <span className="text-muted-foreground wrap-anywhere">
          {computeProviderName(binding.provider, m)} · {host}
        </span>
        {binding.roots.map((root) => (
          <span key={root} className="font-mono text-muted-foreground wrap-anywhere">
            {root}
          </span>
        ))}
        {binding.failure ? (
          <p role="status" className="text-error-foreground">
            {computeFailureCopy(binding.failure, m)}
          </p>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
