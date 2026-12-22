import { useAtomValue } from "@effect/atom-react";
import {
  COMPUTE_NOT_SAVED,
  computeActions,
  computeCanSaveToo,
  computeConnectionNote,
  computeEndReason,
  computeFailureCopy,
  computeLeftOutLabel,
  computeStayedLabel,
  computeMoving,
  computeNeedsAttention,
  computeProviderName,
  computeSaveProblemLabel,
  computeSharedLabel,
  computeStateLabel,
  computeTimeLeft,
  NO_SANDBOX_SKILLS,
} from "@t3tools/client-runtime/state/compute";
import {
  computeMoveNote,
  computeMoveWithout,
  computeSwitchNote,
} from "@t3tools/client-runtime/state/compute-start";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeMoveTo,
  ComputeOnMachine,
  ComputeSwitchInput,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { BoxIcon, MonitorIcon } from "lucide-react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import {
  computeEnvironment,
  computeReturnAtom,
  computeSwitchAtom,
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

/** The header's mark on a thread that runs in a sandbox or left it, and nothing on any other. */
export function SandboxBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  if (status?.binding)
    return <BoundBadge threadRef={threadRef} status={status} binding={status.binding} />;
  return status?.onMachine ? <MachineBadge onMachine={status.onMachine} /> : null;
}

function MachineBadge({ onMachine: { name } }: { readonly onMachine: ComputeOnMachine }) {
  const gt = useGT();
  const label = gt`Works on ${{ machine: name }}, not in a sandbox`;
  return (
    <SharedTooltipTrigger
      render={<Badge variant="warning" size="sm" role="img" aria-label={label} />}
      label={label}
    >
      <MonitorIcon aria-hidden className="size-3" />
    </SharedTooltipTrigger>
  );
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

/**
 * At the composer: what happened to a sandbox that is not ready, how a move or a switch goes, or that
 * the thread works on the machine, and the ways on.
 */
export function useSandboxBannerItem(
  threadRef: ScopedThreadRef | null,
): ComposerBannerStackItem | null {
  const m = useMessages();
  const formatTime = useSandboxTime();
  const hostName = useSandboxHostName(threadRef?.environmentId ?? null);
  const status = useThreadCompute(threadRef);
  if (threadRef === null || status === null) return null;
  const { binding, connection } = status;
  const change = computeSwitchNote(status, hostName(threadRef.environmentId), formatTime, m);
  const changeItem: ComposerBannerStackItem | null = change && {
    id: `sandbox:${threadRef.threadId}:switch:${change.kind}`,
    variant: change.kind === "failed" ? "warning" : change.kind === "waiting" ? "info" : "default",
    icon: change.kind === "machine" ? <MonitorIcon /> : <BoxIcon />,
    title: change.title,
    description: change.detail,
    actions: <SandboxSwitchActions threadRef={threadRef} status={status} />,
  };
  if (binding === null) return changeItem;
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
  if (changeItem !== null && move?.kind !== "moving") return changeItem;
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

/** Switches the thread between its sandbox and the machine with its next turn. */
export function useSandboxSwitch(
  { environmentId, threadId }: ScopedThreadRef,
  { revision }: Pick<ComputeBindingStatus, "revision">,
) {
  const allowed = useAtomValue(computeSwitchAtom(environmentId));
  const change = useAtomCommand(computeEnvironment.switch, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  const switchTo = (
    to: ComputeSwitchInput["to"],
    {
      onDone,
      withChildren,
    }: Pick<ComputeSwitchInput, "withChildren"> & { onDone?: () => void } = {},
  ) =>
    void send(
      change({
        environmentId,
        input: { threadId, bindingRevision: revision, to, ...(withChildren && { withChildren }) },
      }),
      onDone,
    );
  return { allowed, pending, error, switchTo };
}

/** Takes a switch back, tries one that failed again, or ends the work on the machine. */
function SandboxSwitchActions({ threadRef, status }: Pick<BoundProps, "threadRef" | "status">) {
  const { allowed, pending, error, switchTo } = useSandboxSwitch(threadRef, status);
  const { switching, onMachine, oneWay } = status;
  // Nothing would start there for it.
  if (!allowed || (!switching && (!onMachine || oneWay))) return null;
  const held = switching?.problem?.reason === "children";
  return (
    <>
      {error ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
      {switching?.problem ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={pending}
          onClick={() => switchTo(switching.to, held ? { withChildren: true } : {})}
        >
          {held ? <T>Switch anyway</T> : <T>Try again</T>}
        </Button>
      ) : null}
      {switching ? (
        <Button size="xs" variant="ghost" disabled={pending} onClick={() => switchTo(null)}>
          {switching.problem ? <T>Dismiss</T> : <T>Cancel</T>}
        </Button>
      ) : (
        <Button size="xs" variant="outline" disabled={pending} onClick={() => switchTo("sandbox")}>
          <T>Back to a sandbox</T>
        </Button>
      )}
    </>
  );
}

/** For a sandbox that ended and that T3 Code doesn’t replace by itself, since a person made it. */
function StartAgain({ threadRef, status }: Pick<BoundProps, "threadRef" | "status">) {
  const { allowed, pending, error, switchTo } = useSandboxSwitch(threadRef, status);
  const startsAgain = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const asked = status.switching?.to === "sandbox";
  if (!allowed || !startsAgain || (!asked && (status.continues || status.cannotContinue)))
    return null;
  return (
    <>
      {error ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
      <Button
        size="xs"
        variant={asked ? "ghost" : "outline"}
        disabled={pending}
        onClick={() => switchTo(asked ? null : "sandbox")}
      >
        {asked ? <T>Cancel</T> : <T>Start again</T>}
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
      {connection === "stopped" ? <StartAgain threadRef={threadRef} status={status} /> : null}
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

/** Thread details: where the thread runs. Absent on one that has always run on its own machine. */
export function ThreadDetailsSandbox({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  if (status?.binding)
    return <SandboxSection threadRef={threadRef} status={status} binding={status.binding} />;
  return status?.onMachine ? <MachineSection threadRef={threadRef} status={status} /> : null;
}

function MachineSection({ threadRef, status }: Pick<BoundProps, "threadRef" | "status">) {
  const gt = useGT();
  const m = useMessages();
  const formatTime = useSandboxTime();
  const machine = useSandboxHostName(threadRef.environmentId)(threadRef.environmentId);
  const note = computeSwitchNote(status, machine, formatTime, m);
  return note ? (
    <ThreadDetailsSection headingId="thread-details-sandbox-heading" title={gt`Sandbox`}>
      <div className="flex flex-col items-start gap-1 px-2.5 text-xs">
        <span className="font-medium wrap-anywhere">{note.title}</span>
        <span className="text-muted-foreground wrap-anywhere">{note.detail}</span>
        {status.onMachine?.reason ? (
          <span className="text-muted-foreground wrap-anywhere">{status.onMachine.reason}</span>
        ) : null}
        <SandboxSwitchActions threadRef={threadRef} status={status} />
      </div>
    </ThreadDetailsSection>
  ) : null;
}

function SandboxSection({ threadRef, status, binding }: BoundProps) {
  const { targetName: name, connection, savedAtMs, leftOut, sharedWith = [] } = status;
  const gt = useGT();
  const m = useMessages();
  const formatTime = useSandboxTime();
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const problem = useSaveProblem(status);
  const { environmentId } = threadRef;
  const [other] = sharedWith;
  const sharer = useThreadShell(other ? { environmentId, threadId: other } : null);
  const hostName = useSandboxHostName(threadRef.environmentId);
  const host = hostName(binding.environmentId);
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
        {status.stayed ? (
          <span className="text-muted-foreground wrap-anywhere">
            {computeStayedLabel(status.stayed, hostName(threadRef.environmentId), m)}
          </span>
        ) : null}
        {other ? (
          <span className="text-muted-foreground wrap-anywhere">
            {computeSharedLabel(sharedWith.length, sharer?.title, m)}
          </span>
        ) : null}
        <SandboxNote status={status} binding={binding} />
      </div>
      <SandboxWork threadRef={threadRef} />
    </ThreadDetailsSection>
  );
}
