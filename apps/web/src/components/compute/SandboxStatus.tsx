import { useAtomValue } from "@effect/atom-react";
import {
  computeActions,
  computeConnectionNote,
  computeFailureCopy,
  computeNeedsAttention,
  computeProviderName,
  computeStateLabel,
  computeStopReason,
  NO_SANDBOX_SKILLS,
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

export function SandboxState({ status, binding }: Pick<BoundProps, "status" | "binding">) {
  const m = useMessages();
  const variant = computeNeedsAttention(binding, status)
    ? "warning"
    : status.connection === "ready"
      ? "success"
      : "secondary";
  return (
    <Badge variant={variant} size="sm">
      {computeStateLabel(binding, status.connection, m)}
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

function useSandboxNote({ threadRef, status, binding }: BoundProps) {
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const page = useSandboxSnapshot(threadRef, binding.snapshotDigest);
  return computeConnectionNote(
    binding,
    status,
    page && formatDateTimeTimestamp(new Date(page.snapshot.verifiedAtMs).toISOString(), format),
    m,
  );
}

const SandboxSaved = (props: BoundProps) => useSandboxNote(props)?.detail;

/** What happened to a sandbox that is not ready, and what is saved of it. */
export function SandboxNote(props: BoundProps) {
  const { status, binding } = props;
  const m = useMessages();
  const note = useSandboxNote(props);
  const format = useClientSettings((settings) => settings.timestampFormat);
  const { stoppedByT3 } = status;
  return note ? (
    <div role="status" className="flex flex-col gap-0.5">
      <span className="font-medium">{note.title}</span>
      <span className="text-muted-foreground">{note.detail}</span>
      {stoppedByT3 ? (
        <span className="text-muted-foreground">
          {computeStopReason(
            stoppedByT3,
            formatDateTimeTimestamp(new Date(stoppedByT3.atMs).toISOString(), format),
            m,
          )}
        </span>
      ) : null}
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
  const { connection, targetName: name } = status;
  const gt = useGT();
  const m = useMessages();
  const host = useSandboxHostName(threadRef.environmentId)(binding.environmentId);
  const attention = computeNeedsAttention(binding, status);
  const state = computeStateLabel(binding, connection, m);
  const note = computeConnectionNote(binding, status, null, m);
  const place = gt`Runs in a sandbox: ${{ provider: computeProviderName(binding.provider, m, status.adapterName) }} on ${{ host }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Badge
          variant={attention ? "warning" : note ? "secondary" : "info"}
          size="sm"
          data-sandbox-badge
          render={
            <button
              type="button"
              aria-label={gt`Sandbox: ${{ state }}`}
              onClick={() => openSandboxDialog(threadRef)}
            />
          }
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
      {/* The row at the composer says the rest. */}
      {attention && note === null ? <span className="max-sm:hidden">{state}</span> : null}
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
  const connection = status?.connection;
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
  const note = binding ? computeConnectionNote(binding, status, null, m) : null;
  if (threadRef === null || !binding || note === null) return null;
  return {
    id: `sandbox:${threadRef.threadId}:${connection}`,
    variant: connecting ? "info" : computeNeedsAttention(binding, status) ? "warning" : "default",
    icon: <BoxIcon />,
    title: note.title,
    description: <SandboxSaved threadRef={threadRef} status={status} binding={binding} />,
    ...(connecting
      ? {}
      : {
          actions: <SandboxWaysOn threadRef={threadRef} status={status} binding={binding} />,
        }),
  };
}

function SandboxWaysOn({ threadRef, status, binding }: BoundProps) {
  const { connection, continues = false } = status;
  const gt = useGT();
  const { environmentId } = threadRef;
  const machine = useSandboxHostName(environmentId)(environmentId);
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  return allowed ? (
    <>
      {!continues && computeActions(binding, connection).has("replace") ? (
        <Button size="xs" variant="ghost" onClick={() => openSandboxDialog(threadRef, "move")}>
          {connection === "stopped" ? <T>Choose a sandbox…</T> : <T>Move to another sandbox…</T>}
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
          <T>This thread’s files are in its sandbox. These are the main machine’s.</T>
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
          <SandboxState status={status} binding={binding} />
        </span>
        <span className="text-muted-foreground wrap-anywhere">
          {computeProviderName(binding.provider, m, status.adapterName)} · {host}
        </span>
        {binding.roots.map((root) => (
          <span key={root} className="font-mono text-muted-foreground wrap-anywhere">
            {root}
          </span>
        ))}
        {binding.state === "bound" && binding.skillDigest === null ? (
          <span className="text-muted-foreground">{m(NO_SANDBOX_SKILLS)}</span>
        ) : null}
        <SandboxNote threadRef={threadRef} status={status} binding={binding} />
      </div>
    </ThreadDetailsSection>
  );
}
