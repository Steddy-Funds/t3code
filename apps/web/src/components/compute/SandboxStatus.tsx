import { useAtomValue } from "@effect/atom-react";
import {
  COMPUTE_NOT_SAVED,
  COMPUTE_PORTS_NOTE,
  computeActions,
  computeCanSaveToo,
  computeConnectionNote,
  computeEndReason,
  computeFailureCopy,
  computeLeftOutLabel,
  computeMoving,
  computeNeedsAttention,
  computePortLabel,
  computeProviderName,
  computeSaveProblemLabel,
  computeSharedLabel,
  computeStateLabel,
  computeTimeLeft,
  NO_SANDBOX_SKILLS,
} from "@t3tools/client-runtime/state/compute";
import { computeMoveNote, computeMoveWithout } from "@t3tools/client-runtime/state/compute-start";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeMoveTo,
  ComputeOpenPort,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon } from "lucide-react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import {
  computeEnvironment,
  openSandboxDialog,
  useSandboxHostName,
  useThreadCompute,
} from "~/state/compute";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SandboxWork } from "./SandboxCommits";
import { SandboxName } from "./SandboxView";
import { useSandboxCapture, useSandboxRequest } from "./useSandboxRequest";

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

/** Writes a time the way the reader's settings ask. */
export function useSandboxTime() {
  const m = useMessages();
  const format = useClientSettings((settings) => settings.timestampFormat);
  return (atMs: number) =>
    formatDayAwareTimestamp(new Date(atMs).toISOString(), format, undefined, undefined, m);
}

/** Why nothing in a running sandbox is saved, or null while it is. */
export function useSaveProblem({ connection, saveProblem, savedAtMs }: ComputeBindingStatus) {
  const m = useMessages();
  const formatTime = useSandboxTime();
  return connection === "ready" && saveProblem
    ? computeSaveProblemLabel(saveProblem, savedAtMs, formatTime, m)
    : null;
}

/** Saves what the last save left out, once a person has said yes to the files it asks for. */
export function SaveToo({
  threadRef,
  status: { connection, leftOut, saveProblem },
  binding,
  onApproval,
}: BoundProps & { readonly onApproval?: (exceptions: ComputeCaptureExceptions) => void }) {
  const allowed = useAtomValue(computeEnvironment.capture.permissionAtom(threadRef.environmentId));
  const { pending, error, save } = useSandboxCapture({
    threadRef,
    binding,
    onApproval: (exceptions) =>
      onApproval
        ? onApproval(exceptions)
        : openSandboxDialog(threadRef, { kind: "approve", exceptions }),
  });
  if (
    !allowed ||
    saveProblem ||
    leftOut === undefined ||
    !computeCanSaveToo(leftOut) ||
    !computeActions(binding, connection).has("capture")
  )
    return null;
  return (
    <>
      <Button size="xs" variant="outline" disabled={pending} onClick={() => void save()}>
        <T context="button that opens a confirmation, about files that were not saved">Save too…</T>
      </Button>
      {error ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
    </>
  );
}

/** What happened to a sandbox that is not ready, and what is saved of it. */
export function SandboxNote({ status, binding }: Pick<BoundProps, "status" | "binding">) {
  const m = useMessages();
  const formatTime = useSandboxTime();
  const note = computeConnectionNote(binding, status, formatTime, m);
  const reason = status.ended ? computeEndReason(status.ended, formatTime, m) : null;
  return note ? (
    <div role="status" className="flex flex-col gap-0.5">
      <span className="font-medium">{note.title}</span>
      <span className="text-muted-foreground wrap-anywhere">{note.detail}</span>
      {reason ? <span className="text-muted-foreground">{reason}</span> : null}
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
  const problem = useSaveProblem(status);
  const state =
    problem && !attention ? m(COMPUTE_NOT_SAVED) : computeStateLabel(binding, connection, m);
  const note = computeConnectionNote(binding, status, useSandboxTime(), m);
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const place = gt`Runs in a sandbox: ${{ provider: computeProviderName(binding.provider, m, status.adapterName) }} on ${{ host }}`;
  return (
    <SharedTooltipTrigger
      render={
        <Badge
          variant={attention || problem || left?.soon ? "warning" : note ? "secondary" : "info"}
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
            : (problem ?? (name ? `${place} · ${name}` : place))
      }
    >
      <BoxIcon aria-hidden className="size-3" />
      {/* The row at the composer says the rest. */}
      {note === null && (attention || problem || left?.soon) ? (
        <span className="max-sm:hidden">{attention || problem ? state : left?.label}</span>
      ) : null}
    </SharedTooltipTrigger>
  );
}

/** At the composer: what happened to a sandbox that is not ready, or how a move goes, and the ways on. */
export function useSandboxBannerItem(
  threadRef: ScopedThreadRef | null,
): ComposerBannerStackItem | null {
  const m = useMessages();
  const formatTime = useSandboxTime();
  const hostName = useSandboxHostName(threadRef?.environmentId ?? null);
  const status = useEnvironmentQueryData(
    threadRef === null
      ? null
      : computeEnvironment.binding({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        }),
  );
  if (threadRef === null || !status?.binding) return null;
  const { binding, connection } = status;
  const note = computeConnectionNote(binding, status, formatTime, m);
  if (note !== null) {
    const connecting = connection === "connecting";
    return {
      id: `sandbox:${threadRef.threadId}:${connection}`,
      variant: connecting ? "info" : computeNeedsAttention(binding, status) ? "warning" : "default",
      icon: <BoxIcon />,
      title: note.title,
      description: note.detail,
      ...(connecting
        ? {}
        : {
            actions: <SandboxWaysOn threadRef={threadRef} status={status} binding={binding} />,
          }),
    };
  }
  const move = computeMoveNote(status, hostName(threadRef.environmentId), m);
  if (move === null) return null;
  return {
    id: `sandbox:${threadRef.threadId}:${move.kind}`,
    variant: move.kind === "failed" ? "warning" : move.kind === "moved" ? "success" : "info",
    icon: <BoxIcon />,
    title: move.title,
    description: move.detail,
    ...(move.kind === "moved"
      ? {}
      : {
          actions: (
            <>
              {status.move?.unsaved === "approval" ? (
                <SaveToo threadRef={threadRef} status={status} binding={binding} />
              ) : null}
              <SandboxMoveActions threadRef={threadRef} status={status} binding={binding} />
            </>
          ),
        }),
  };
}

/** Takes back a move that is under way, or tries one that failed again. */
export function SandboxMoveActions({ threadRef, status, binding }: BoundProps) {
  const { environmentId, threadId } = threadRef;
  const allowed = useAtomValue(computeEnvironment.move.permissionAtom(environmentId));
  const move = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  // Once the thread changes over, the server takes nothing back.
  if (!allowed || status.move === undefined || binding.state !== "bound") return null;
  const { to, unsaved } = status.move;
  const moving = computeMoving(status);
  const withoutFiles = computeMoveWithout(status);
  const change = (next: ComputeMoveTo | null) =>
    void send(
      move({
        environmentId,
        input: {
          threadId,
          bindingRevision: binding.revision,
          to: next,
          ...(next && withoutFiles ? { withoutFiles } : {}),
        },
      }),
    );
  return (
    <>
      {error ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
      {moving ? null : (
        <Button size="xs" variant="ghost" disabled={pending} onClick={() => change(to)}>
          {unsaved === "approval" && withoutFiles ? <T>Move anyway</T> : <T>Try again</T>}
        </Button>
      )}
      <Button size="xs" variant="ghost" disabled={pending} onClick={() => change(null)}>
        {moving ? <T>Cancel</T> : <T>Dismiss</T>}
      </Button>
    </>
  );
}

function SandboxWaysOn({ threadRef, status, binding }: BoundProps) {
  const { connection, continues, cannotContinue } = status;
  const gt = useGT();
  const { environmentId } = threadRef;
  const machine = useSandboxHostName(environmentId)(environmentId);
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  return allowed ? (
    <>
      {!continues && !cannotContinue && computeActions(binding, connection).has("replace") ? (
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

/** Thread details: where the thread runs. Absent while it runs on its own machine. */
export function ThreadDetailsSandbox({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  return status?.binding ? (
    <SandboxSection threadRef={threadRef} status={status} binding={status.binding} />
  ) : null;
}

/** The machines' ports that the thread's sandbox reaches, each with a way to close it. */
function OpenPorts({
  threadRef: { environmentId, threadId },
  ports,
}: Pick<BoundProps, "threadRef"> & { readonly ports: ReadonlyArray<ComputeOpenPort> }) {
  const gt = useGT();
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.closePort.permissionAtom(environmentId));
  const closePort = useAtomCommand(computeEnvironment.closePort, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  return (
    <div className="flex flex-col gap-1">
      {ports.map((port) => (
        <span key={port.localPort} className="flex items-center justify-between gap-2">
          <span className="min-w-0 wrap-anywhere">{computePortLabel(port, m)}</span>
          {allowed ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Close localhost:${{ port: port.localPort }}`}
              disabled={pending}
              onClick={() =>
                void send(
                  closePort({ environmentId, input: { threadId, localPort: port.localPort } }),
                )
              }
            >
              <T context="verb, close an open network port">Close</T>
            </Button>
          ) : null}
        </span>
      ))}
      <span className="text-muted-foreground">{m(COMPUTE_PORTS_NOTE)}</span>
      {error ? (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}

function SandboxSection({ threadRef, status, binding }: BoundProps) {
  const { targetName: name, connection, savedAtMs, leftOut, ports, sharedWith = [] } = status;
  const gt = useGT();
  const m = useMessages();
  const formatTime = useSandboxTime();
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const problem = useSaveProblem(status);
  const { environmentId } = threadRef;
  const [other] = sharedWith;
  const sharer = useThreadShell(other ? { environmentId, threadId: other } : null);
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
          {left ? (
            <span className="shrink-0 text-muted-foreground tabular-nums">{left.label}</span>
          ) : null}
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
        {problem ? (
          <span className="text-warning-foreground">{problem}</span>
        ) : connection === "ready" && savedAtMs !== undefined ? (
          <span className="text-muted-foreground">
            {gt`Files saved ${{ time: formatTime(savedAtMs) }}`}
          </span>
        ) : null}
        {connection === "ready" && leftOut ? (
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-warning-foreground wrap-anywhere">
              {computeLeftOutLabel(leftOut, m)}
            </span>
            <SaveToo threadRef={threadRef} status={status} binding={binding} />
          </span>
        ) : null}
        {other ? (
          <span className="text-muted-foreground wrap-anywhere">
            {computeSharedLabel(sharedWith.length, sharer?.title, m)}
          </span>
        ) : null}
        {ports ? <OpenPorts threadRef={threadRef} ports={ports} /> : null}
        <SandboxNote status={status} binding={binding} />
      </div>
      <SandboxWork threadRef={threadRef} />
    </ThreadDetailsSection>
  );
}
