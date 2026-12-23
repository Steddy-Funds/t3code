import { useAtomValue } from "@effect/atom-react";
import {
  COMPUTE_NOT_SAVED,
  COMPUTE_PORTS_NOTE,
  computeActions,
  computeCostLabel,
  computeConnectionNote,
  computeEndReason,
  computeFailureCopy,
  computeLeftOutLabel,
  computeMoving,
  computeNeedsAttention,
  computePortLabel,
  computeProviderName,
  computeSharedLabel,
  computeShortName,
  computeStateLabel,
  computeTimeLeft,
  computeStayedLabel,
  computeWithheldLabel,
  NO_SANDBOX_SKILLS,
} from "@t3tools/client-runtime/state/compute";
import {
  computeAdministratorLabel,
  computeLimited,
  computeMoveNote,
  computeNextLabel,
  computeSwitchCost,
  computeSwitchNote,
} from "@t3tools/client-runtime/state/compute-start";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeOpenPort,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { BoxIcon, ChevronDownIcon, MonitorIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowMinuteMs } from "~/hooks/useNowMinute";
import {
  computeAdminAtom,
  computeEnvironment,
  openSandboxDialog,
  type SandboxDialogStep,
  useOpenThreadSandboxed,
  useSandboxHostName,
  useThreadCompute,
} from "~/state/compute";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { SandboxWork } from "./SandboxCommits";
import { NotReserved, Reservations } from "./SandboxReservations";
import { SandboxStart, useSandboxStart } from "./SandboxStart";
import {
  AskAgain,
  LastSaved,
  StartSandboxAgain,
  OtherProviders,
  SandboxMoveActions,
  SandboxSwitchActions,
  SaveToo,
  useSandboxSnapshot,
  useSandboxSwitch,
  useSandboxTime,
  useSaveProblem,
} from "./SandboxStatus";
import { useSandboxCapture, useSandboxRequest } from "./useSandboxRequest";

interface BoundProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
}

const NAME_TARGET = {
  target: "sandbox name",
  unavailableMessage: msg("Clipboard API is unavailable while copying the sandbox name."),
  failureMessage: msg("Failed to copy the sandbox name to the clipboard."),
};

/** The header's mark on a thread that runs in a sandbox or left it, and nothing on any other. */
export function SandboxBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const status = useThreadCompute(threadRef);
  const sandboxed = useOpenThreadSandboxed(threadRef);
  if (status === null) return sandboxed ? <UnreadCube threadRef={threadRef} /> : null;
  if (status.binding)
    return <BoundCube threadRef={threadRef} status={status} binding={status.binding} />;
  return status.onMachine ? <MachineCube threadRef={threadRef} status={status} /> : null;
}

type MachineProps = Pick<BoundProps, "threadRef" | "status">;

function MachineCube({ threadRef, status }: MachineProps) {
  const gt = useGT();
  const machine = useSandboxHostName(threadRef.environmentId)(threadRef.environmentId);
  const label = gt`Works on ${{ machine: status.onMachine?.name ?? machine }}, not in a sandbox`;
  return (
    <Cube tone="attention" icon={<MonitorIcon aria-hidden />} label={label} hint={label}>
      <MachineCard threadRef={threadRef} status={status} />
    </Cube>
  );
}

/** Where a thread works that left its sandbox for the machine, what is kept, and the way back. */
function MachineCard({ threadRef, status }: MachineProps) {
  const m = useMessages();
  const machine = useSandboxHostName(threadRef.environmentId)(threadRef.environmentId);
  const note = computeSwitchNote(status, machine, useSandboxTime(), m);
  return note ? (
    <div className="flex flex-col items-start gap-1">
      <span className="font-medium wrap-anywhere">{note.title}</span>
      <span className="text-muted-foreground wrap-anywhere">{note.detail}</span>
      {status.onMachine?.reason ? (
        <span className="text-muted-foreground wrap-anywhere">{status.onMachine.reason}</span>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        <SandboxSwitchActions threadRef={threadRef} status={status} />
      </div>
    </div>
  ) : null;
}

/** Thread details: where the thread runs. Absent on one that has always run on its own machine. */
export function ThreadDetailsSandbox({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const status = useThreadCompute(threadRef);
  const sandboxed = useOpenThreadSandboxed(threadRef);
  if (status === null ? !sandboxed : status.binding === null && !status.onMachine) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-sandbox-heading"
      title={gt`Sandbox`}
      actions={
        status?.binding ? <SandboxStanding status={status} binding={status.binding} /> : null
      }
    >
      <div className="px-2.5 text-xs">
        {status?.binding ? (
          <SandboxCard
            threadRef={threadRef}
            status={status}
            binding={status.binding}
            onShow={(step) => openSandboxDialog(threadRef, step)}
          />
        ) : status ? (
          <MachineCard threadRef={threadRef} status={status} />
        ) : (
          <UnreadCard threadRef={threadRef} />
        )}
      </div>
    </ThreadDetailsSection>
  );
}

function Cube({
  tone,
  icon,
  label,
  hint,
  words,
  open,
  onOpenChange,
  standing,
  children,
}: {
  readonly tone: "quiet" | "grey" | "attention";
  readonly icon?: ReactNode;
  readonly label: string;
  readonly hint: string;
  readonly words?: string | undefined;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly standing?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Popover {...(open === undefined ? {} : { open })} {...(onOpenChange ? { onOpenChange } : {})}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                size="micro"
                variant={
                  tone === "attention"
                    ? "ghost-warning"
                    : tone === "quiet"
                      ? "ghost"
                      : "ghost-muted"
                }
                aria-label={label}
                data-sandbox-badge
              />
            }
          />
        }
        label={hint}
      >
        {icon ?? <BoxIcon aria-hidden />}
        {words ? <span className="max-sm:hidden">{words}</span> : null}
      </SharedTooltipTrigger>
      <PopoverPopup align="start" width="md">
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex items-center justify-between gap-3">
            <PopoverTitle>
              <T>Sandbox</T>
            </PopoverTitle>
            {standing}
          </div>
          {children}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function BoundCube({ threadRef, status, binding }: BoundProps) {
  const { connection } = status;
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const host = useSandboxHostName(threadRef.environmentId)(binding.environmentId);
  const attention = computeNeedsAttention(binding, status);
  const problem = useSaveProblem(status);
  const note = computeConnectionNote(binding, status, useSandboxTime(), m);
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const state =
    problem && !attention ? m(COMPUTE_NOT_SAVED) : computeStateLabel(binding, connection, m);
  return (
    <Cube
      tone={
        attention || problem || left?.soon ? "attention" : connection === "ready" ? "quiet" : "grey"
      }
      label={gt`Sandbox: ${{ state }}`}
      hint={
        note
          ? note.title
          : binding.failure
            ? computeFailureCopy(binding.failure, m)
            : (problem ?? (left?.soon ? left.reason : null) ?? gt`Sandbox on ${{ host }}`)
      }
      words={problem ? state : left?.soon ? left.label : undefined}
      open={open}
      onOpenChange={setOpen}
      standing={<SandboxStanding status={status} binding={binding} />}
    >
      <SandboxCard
        threadRef={threadRef}
        status={status}
        binding={binding}
        onLeave={() => setOpen(false)}
        onShow={(step) => {
          setOpen(false);
          openSandboxDialog(threadRef, step);
        }}
      />
    </Cube>
  );
}

const useUnread = ({ environmentId, threadId }: ScopedThreadRef) =>
  useEnvironmentQuery(computeEnvironment.binding({ environmentId, input: { threadId } })).error !==
  null;

function UnreadCube({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const failed = useUnread(threadRef);
  const label = failed ? gt`Couldn’t read the sandbox` : gt`Sandbox`;
  return (
    <Cube tone={failed ? "attention" : "grey"} label={label} hint={label}>
      <UnreadCard threadRef={threadRef} />
    </Cube>
  );
}

/** The card before the server has said anything of the sandbox, or when it can't. */
function UnreadCard({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  return useUnread(threadRef) ? (
    <div role="alert" className="flex items-center justify-between gap-3">
      <span className="text-warning-foreground">{gt`Couldn’t read the sandbox`}</span>
      <AskAgain threadRef={threadRef} />
    </div>
  ) : (
    <div role="status" aria-label={gt`Loading`} className="flex flex-col gap-3 py-1">
      <Skeleton className="h-3 w-2/3" />
      <Skeleton className="h-3 w-1/2" />
      <Skeleton className="h-7 w-full" />
    </div>
  );
}

/** Beside the card's heading: the time left, or what the sandbox does in place of running. */
export function SandboxStanding({ status, binding }: Pick<BoundProps, "status" | "binding">) {
  const m = useMessages();
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  const attention = computeNeedsAttention(binding, status) || left?.soon;
  return (
    <span
      className={
        attention
          ? "text-warning-foreground text-xs tabular-nums"
          : "text-muted-foreground text-xs tabular-nums"
      }
    >
      {binding.state === "bound" && left
        ? left.label
        : computeStateLabel(binding, status.connection, m)}
    </span>
  );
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

/** Where the thread runs, what is saved of it, and the ways on. */
export function SandboxCard({
  threadRef,
  status,
  binding,
  onShow,
  onLeave,
}: BoundProps & {
  readonly onShow: (step: SandboxDialogStep) => void;
  readonly onLeave?: () => void;
}) {
  const { connection, targetName, hourlyMicros, leftOut, ports, sharedWith = [] } = status;
  const { environmentId } = threadRef;
  const m = useMessages();
  const hostName = useSandboxHostName(environmentId);
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  const provider = computeProviderName(binding.provider, m, status.adapterName);
  const place = `${provider} · ${hostName(binding.environmentId)}`;
  const formatTime = useSandboxTime();
  const move = computeMoveNote(status, hostName(environmentId), m);
  const change = computeSwitchNote(status, hostName(environmentId), formatTime, m);
  const switches = change !== null && move?.kind !== "moving";
  const going = switches ? change : move;
  const left = computeTimeLeft(status, useNowMinuteMs(), m);
  // A sandbox that never got ready holds no work yet, so the same one can be tried again.
  const retry =
    binding.state === "blocked" && binding.snapshotDigest === null && connection !== "stopped";
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col divide-y divide-border/65 *:py-2 *:first:pt-0 *:last:pb-0">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate">{place}</span>
          {targetName ? (
            <span className="text-muted-foreground wrap-anywhere">
              {[computeShortName(targetName), ...binding.roots].join(" · ")}
            </span>
          ) : null}
          {targetName && connection !== "stopped" ? (
            <span className="text-muted-foreground tabular-nums">
              {computeCostLabel(
                hourlyMicros === undefined
                  ? { kind: "unknown" }
                  : hourlyMicros === 0
                    ? { kind: "included" }
                    : { kind: "metered", hourlyMicros },
                m,
              )}
            </span>
          ) : null}
          {binding.state === "bound" && binding.skillDigest === null ? (
            <span className="text-muted-foreground">{m(NO_SANDBOX_SKILLS)}</span>
          ) : null}
          {left?.reason ? <span className="text-warning-foreground">{left.reason}</span> : null}
        </div>
        <Happened threadRef={threadRef} status={status} binding={binding} onLeave={onLeave} />
        {connection === "ready" ? (
          <SavedLine threadRef={threadRef} status={status} binding={binding} onShow={onShow} />
        ) : null}
        {connection === "ready" && leftOut ? (
          <div className="flex min-w-0 items-center justify-between gap-3">
            <span className="min-w-0 text-warning-foreground wrap-anywhere">
              {computeLeftOutLabel(leftOut, m)}
            </span>
            <SaveToo
              threadRef={threadRef}
              status={status}
              binding={binding}
              onApproval={(exceptions) => onShow({ kind: "approve", exceptions })}
            />
          </div>
        ) : null}
        {status.stayed ? (
          <p className="text-muted-foreground wrap-anywhere">
            {computeStayedLabel(status.stayed, hostName(environmentId), m)}
          </p>
        ) : null}
        <WithheldLine threadRef={threadRef} digest={binding.snapshotDigest} />
        {sharedWith[0] ? (
          <SharedLine environmentId={environmentId} first={sharedWith[0]} others={sharedWith} />
        ) : null}
        {ports ? <OpenPorts threadRef={threadRef} ports={ports} /> : null}
        <Reservations threadRef={threadRef} status={status} />
        <NotReserved
          threadRef={threadRef}
          status={status}
          binding={binding}
          onReserve={(option) => onShow({ kind: "reserve", option })}
        />
        {going ? (
          <div className="flex flex-col gap-1">
            <div role="status" className="flex flex-col gap-0.5">
              <span className="font-medium">{going.title}</span>
              <span className="text-muted-foreground wrap-anywhere">{going.detail}</span>
            </div>
            <div className="-ms-2 flex flex-wrap items-center gap-2 empty:hidden">
              {switches ? (
                <SandboxSwitchActions threadRef={threadRef} status={status} />
              ) : (
                <SandboxMoveActions threadRef={threadRef} status={status} binding={binding} />
              )}
            </div>
          </div>
        ) : null}
      </div>
      {allowed && retry ? <StartAgain threadRef={threadRef} binding={binding} /> : null}
      <div className="flex flex-col gap-2 empty:hidden">
        <SandboxWork threadRef={threadRef} onLeave={onLeave} />
        <SwitchToMachine
          threadRef={threadRef}
          status={status}
          binding={binding}
          onLeave={onLeave}
        />
        {allowed ? (
          <WaysOn threadRef={threadRef} status={status} binding={binding} onShow={onShow} />
        ) : null}
      </div>
    </div>
  );
}

/** Why a sandbox that is not ready isn't, and what the thread's next message does. */
function Happened({
  threadRef,
  status,
  binding,
  onLeave,
}: BoundProps & { readonly onLeave: (() => void) | undefined }) {
  const { environmentId } = threadRef;
  const gt = useGT();
  const m = useMessages();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const machine = useSandboxHostName(environmentId)(environmentId);
  const formatTime = useSandboxTime();
  const note = computeConnectionNote(binding, status, formatTime, m);
  const reason = status.ended ? computeEndReason(status.ended, formatTime, m) : null;
  if (note === null)
    return binding.failure ? (
      <p role="status" className="text-warning-foreground wrap-anywhere">
        {computeFailureCopy(binding.failure, m)}
      </p>
    ) : null;
  const blocked = status.cannotContinue?.reason;
  const next = computeNextLabel(status, m);
  const provider =
    blocked === "emptying" || blocked === "provider_off" || blocked === "provider_asks";
  const limited = computeLimited(status);
  return (
    <div className="flex flex-col items-start gap-2">
      <div className="flex w-full flex-col items-start gap-2">
        <div
          role="status"
          className="flex min-w-0 flex-col gap-0.5 text-muted-foreground wrap-anywhere"
        >
          {reason ? <span>{reason}</span> : null}
          <span>{note.detail}</span>
          {next ? <span>{next}</span> : null}
          {limited && !admin ? <span>{computeAdministratorLabel(machine, m)}</span> : null}
        </div>
        {status.connection === "unreachable" ? (
          <AskAgain threadRef={threadRef} />
        ) : admin && (limited || provider) ? (
          <Button
            size="xs"
            variant="outline"
            onClick={onLeave}
            render={<Link to="/settings/compute" search={{ machine: environmentId }} />}
          >
            {limited ? gt`Change limits` : gt`Open settings`}
          </Button>
        ) : null}
      </div>
      <StartSandboxAgain threadRef={threadRef} status={status} />
      {status.otherChoices ? (
        <OtherProviders
          threadRef={threadRef}
          bindingRevision={status.revision}
          choices={status.otherChoices}
        />
      ) : null}
    </div>
  );
}

function SavedLine({
  threadRef,
  status,
  binding,
  onShow,
}: BoundProps & { readonly onShow: (step: SandboxDialogStep) => void }) {
  const { savedAtMs, connection } = status;
  const gt = useGT();
  const formatTime = useSandboxTime();
  const problem = useSaveProblem(status);
  const allowed = useAtomValue(computeEnvironment.capture.permissionAtom(threadRef.environmentId));
  const { pending, error, save } = useSandboxCapture({
    threadRef,
    binding,
    onApproval: (exceptions) => onShow({ kind: "approve", exceptions }),
  });
  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-w-0 items-center justify-between gap-3">
        {problem ? (
          <span role="status" className="min-w-0 text-warning-foreground">
            {problem}
          </span>
        ) : savedAtMs === undefined ? (
          <span className="text-muted-foreground">
            <T>Not saved yet</T>
          </span>
        ) : (
          <span className="min-w-0 truncate">
            <SharedTooltipTrigger
              label={<LastSaved threadRef={threadRef} digest={binding.snapshotDigest} />}
              render={<InlineButton onClick={() => onShow("saved")} />}
            >
              {gt`Files saved ${{ time: formatTime(savedAtMs) }}`}
            </SharedTooltipTrigger>
          </span>
        )}
        {allowed && computeActions(binding, connection).has("capture") ? (
          <InlineButton disabled={pending} onClick={() => void save()}>
            {pending ? <T>Saving…</T> : <T>Save now</T>}
          </InlineButton>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Files with credentials that no save takes, also once the sandbox has ended. */
function WithheldLine({
  threadRef,
  digest,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly digest: ComputeBinding["snapshotDigest"];
}) {
  const m = useMessages();
  const page = useSandboxSnapshot(threadRef, digest);
  if (!page?.snapshot.withheldCount) return null;
  return (
    <p className="text-muted-foreground wrap-anywhere">
      {computeWithheldLabel(
        page.snapshot.withheldCount,
        page.withheld.map(({ path }) => path),
        m,
      )}
    </p>
  );
}

function SharedLine({
  environmentId,
  first,
  others,
}: {
  readonly environmentId: EnvironmentId;
  readonly first: ThreadId;
  readonly others: readonly ThreadId[];
}) {
  const m = useMessages();
  const sharer = useQuietThreadShell({ environmentId, threadId: first });
  return (
    <SharedTooltipTrigger
      label={
        <ul>
          {others.map((threadId) => (
            <SharerName key={threadId} environmentId={environmentId} threadId={threadId} />
          ))}
        </ul>
      }
      render={<div className="truncate" />}
    >
      {computeSharedLabel(others.length, sharer?.title, m)}
    </SharedTooltipTrigger>
  );
}

function SharerName(threadRef: ScopedThreadRef) {
  const gt = useGT();
  const thread = useQuietThreadShell(threadRef);
  return <li>{thread?.title ?? gt`A thread that isn’t loaded here`}</li>;
}

/** Takes the thread to its machine with the next message, and says first what that means. */
function SwitchToMachine({
  threadRef,
  status,
  binding,
  onLeave,
}: BoundProps & { readonly onLeave: (() => void) | undefined }) {
  const gt = useGT();
  const m = useMessages();
  const machine = useSandboxHostName(threadRef.environmentId)(threadRef.environmentId);
  const formatTime = useSandboxTime();
  const { allowed, pending, error, switchTo } = useSandboxSwitch(threadRef, status);
  if (!allowed || binding.state !== "bound" || computeMoving(status) || status.switching)
    return null;
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        size="sm-multiline"
        variant="outline"
        className="max-w-full wrap-anywhere"
        disabled={pending}
        onClick={() => switchTo("machine", onLeave ? { onDone: onLeave } : {})}
      >
        {gt`Switch to ${{ machine }}`}
      </Button>
      <span className="text-muted-foreground wrap-anywhere">
        {computeSwitchCost(status, machine, formatTime, m)}
      </span>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The next sandbox, and what few people need under More. */
function WaysOn({
  threadRef,
  status,
  binding,
  onShow,
}: BoundProps & { readonly onShow: (step: SandboxDialogStep) => void }) {
  const { connection, continues, cannotContinue, targetName } = status;
  const { environmentId } = threadRef;
  const gt = useGT();
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const { copyToClipboard } = useCopyToClipboard({ target: NAME_TARGET });
  const actions = computeActions(binding, connection);
  const moves = !computeMoving(status) && (actions.has("move") || actions.has("replace"));
  // Ended, and somebody had chosen it by hand: no message goes on without another choice.
  const choose = connection === "stopped" && !continues && !cannotContinue && moves;
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {choose ? (
          <Button size="sm" variant="outline" onClick={() => onShow("move")}>
            <T>Choose a sandbox…</T>
          </Button>
        ) : actions.has("move") ? (
          <Button size="sm" variant="outline" disabled={!moves} onClick={() => onShow("new")}>
            <T>New sandbox…</T>
          </Button>
        ) : null}
      </div>
      <Menu>
        <MenuTrigger render={<InlineButton tone="muted" className="self-start" />}>
          <T context="menu with more actions">More</T>
          <ChevronDownIcon aria-hidden className="size-3" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuItem onClick={() => onShow("return")}>{gt`Leave the sandbox…`}</MenuItem>
          {actions.has("move") || actions.has("replace") ? (
            <MenuItem onClick={() => onShow("move")}>
              <T>Move to a sandbox I choose…</T>
            </MenuItem>
          ) : null}
          {admin ? (
            <MenuItem onClick={() => onShow("access")}>
              <T context="menu item, what a thread may use">Access…</T>
            </MenuItem>
          ) : null}
          {targetName ? (
            <MenuItem onClick={() => copyToClipboard(targetName)}>
              <T>Copy sandbox name</T>
            </MenuItem>
          ) : null}
        </MenuPopup>
      </Menu>
    </>
  );
}

function StartAgain({ threadRef, binding }: Pick<BoundProps, "threadRef" | "binding">) {
  const { source, field } = useSandboxStart(threadRef, binding.roots, binding.revision === 1);
  const bind = useAtomCommand(computeEnvironment.bind, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  return (
    <div className="flex flex-col items-start gap-3">
      <SandboxStart {...field} />
      <Button
        size="sm"
        disabled={pending || source === null}
        onClick={() => {
          if (source === null) return;
          void send(
            bind({
              environmentId: threadRef.environmentId,
              input: {
                threadId: binding.threadId,
                expectedRevision: binding.revision,
                target: binding.target,
                source,
              },
            }),
          );
        }}
      >
        <T>Try again</T>
      </Button>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
