import { useAtomValue } from "@effect/atom-react";
import {
  computeActions,
  type ComputeConnection,
  computeConnection,
  computeConnectionNote,
  computeFailureCopy,
  computeNeedsAttention,
  computeProviderName,
  computeShortName,
  computeStateLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeBinding, ComputeBindingStatus, ScopedThreadRef } from "@t3tools/contracts";
import { isHostPath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon } from "lucide-react";
import { lazy, type ReactNode, useEffect } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  computeEnvironment,
  openSandboxDialog,
  useSandboxHostName,
  useThreadCompute,
  useThreadSandboxed,
} from "~/state/compute";
import { useEnvironmentQueryData } from "~/state/query";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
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
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}

interface StateProps {
  readonly binding: ComputeBinding;
  readonly connection: ComputeConnection | undefined;
}

export function SandboxState({ binding, connection }: StateProps) {
  const m = useMessages();
  const variant = computeNeedsAttention(binding, connection)
    ? "warning"
    : connection === "ready"
      ? "success"
      : "secondary";
  return (
    <Badge variant={variant} size="sm">
      {computeStateLabel(binding, connection, m)}
    </Badge>
  );
}

/** The snapshot's times and counts, or null without one or while it loads. */
export const useSandboxSnapshot = (
  { environmentId, threadId }: ScopedThreadRef,
  digest: ComputeBinding["snapshotDigest"],
) =>
  useEnvironmentQueryData(
    digest === null
      ? null
      : computeEnvironment.snapshot({
          environmentId,
          input: { threadId, digest, offset: 0, limit: 1 },
        }),
  );

type NoteProps = StateProps & Pick<BoundProps, "threadRef">;

function useSandboxNote({ threadRef, binding, connection }: NoteProps) {
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  return computeConnectionNote(
    binding,
    connection,
    page && formatDateTimeTimestamp(new Date(page.snapshot.verifiedAtMs).toISOString(), format),
    m,
  );
}

const SandboxSaved = (props: NoteProps) => useSandboxNote(props)?.detail;

/** What happened to a sandbox that is not ready, and what is saved of it. */
export function SandboxNote(props: NoteProps) {
  const { binding } = props;
  const m = useMessages();
  const note = useSandboxNote(props);
  return note ? (
    <div role="status" className="flex flex-col gap-0.5">
      <span className="font-medium">{note.title}</span>
      <span className="text-muted-foreground">{note.detail}</span>
    </div>
  ) : binding.failure ? (
    <p role="status" className="text-error-foreground">
      {computeFailureCopy(binding.failure, m)}
    </p>
  ) : null;
}

/** The header's mark on a thread that runs in a sandbox, and nothing on any other thread. */
export function SandboxBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <BoundBadge threadRef={threadRef} status={status} binding={status.binding} />
  ) : null;
}

function BoundBadge({ threadRef, status, binding }: BoundProps) {
  const name = status.targetName;
  const connection = computeConnection(status);
  const gt = useGT();
  const m = useMessages();
  const host = useSandboxHostName(threadRef.environmentId)(binding.environmentId);
  const attention = computeNeedsAttention(binding, connection);
  const state = computeStateLabel(binding, connection, m);
  const note = computeConnectionNote(binding, connection, null, m);
  const place = gt`Runs in a sandbox: ${{ provider: computeProviderName(binding.provider, m) }} on ${{ host }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Badge
          variant={attention ? "warning" : "info"}
          size="sm"
          data-sandbox-badge
          render={<button type="button" onClick={() => openSandboxDialog(threadRef)} />}
        />
      }
      label={
        note
          ? note.title
          : binding.failure
            ? computeFailureCopy(binding.failure, m)
            : name
              ? `${place} · ${name}`
              : place
      }
    >
      <BoxIcon aria-hidden className="size-3" />
      <span className="max-w-32 truncate max-sm:sr-only">
        {name ? computeShortName(name) : gt`Sandbox`}
      </span>
      {attention ? (
        <span>
          <span className="max-sm:hidden">· </span>
          {state}
        </span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

/** At the composer: what happened to a sandbox that is not ready, and the ways on. */
export function useSandboxBannerItem(
  threadRef: ScopedThreadRef | null,
): ComposerBannerStackItem | null {
  const m = useMessages();
  const environmentId = threadRef?.environmentId ?? null;
  const threadId = threadRef?.threadId ?? null;
  const status = useEnvironmentQueryData(
    environmentId === null || threadId === null
      ? null
      : computeEnvironment.binding({ environmentId, input: { threadId } }),
  );
  const connection = status ? computeConnection(status) : undefined;
  const connecting = connection === "connecting";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server again until the sandbox answers, which nothing announces
  useEffect(() => {
    if (!connecting || environmentId === null || threadId === null) return;
    const timer = setInterval(
      () =>
        appAtomRegistry.refresh(computeEnvironment.binding({ environmentId, input: { threadId } })),
      3000,
    );
    return () => clearInterval(timer);
  }, [connecting, environmentId, threadId]);
  const binding = status?.binding;
  const note = binding ? computeConnectionNote(binding, connection, null, m) : null;
  if (threadRef === null || !binding || note === null) return null;
  return {
    id: `sandbox:${threadRef.threadId}:${connection}`,
    variant: connecting ? "info" : "warning",
    icon: <BoxIcon />,
    title: note.title,
    description: <SandboxSaved threadRef={threadRef} binding={binding} connection={connection} />,
    ...(connecting
      ? {}
      : {
          actions: (
            <SandboxWaysOn threadRef={threadRef} binding={binding} connection={connection} />
          ),
        }),
  };
}

function SandboxWaysOn({ threadRef, binding, connection }: NoteProps) {
  const gt = useGT();
  const { environmentId } = threadRef;
  const machine = useSandboxHostName(environmentId)(environmentId);
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  return allowed ? (
    <>
      {computeActions(binding, connection).has("replace") ? (
        <Button size="xs" variant="ghost" onClick={() => openSandboxDialog(threadRef, "move")}>
          <T>Move to another sandbox…</T>
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" onClick={() => openSandboxDialog(threadRef, "return")}>
        {gt`Return to ${{ machine }}…`}
      </Button>
    </>
  ) : null;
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
    <SandboxSection threadRef={threadRef} status={status} binding={status.binding} />
  ) : null;
}

function SandboxSection({ threadRef, status, binding }: BoundProps) {
  const name = status.targetName;
  const connection = computeConnection(status);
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
          <SandboxState binding={binding} connection={connection} />
        </span>
        <span className="text-muted-foreground wrap-anywhere">
          {computeProviderName(binding.provider, m)} · {host}
        </span>
        {binding.roots.map((root) => (
          <span key={root} className="font-mono text-muted-foreground wrap-anywhere">
            {root}
          </span>
        ))}
        <SandboxNote threadRef={threadRef} binding={binding} connection={connection} />
      </div>
    </ThreadDetailsSection>
  );
}
