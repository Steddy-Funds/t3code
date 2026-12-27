import { useAtomValue } from "@effect/atom-react";
import {
  computeActions,
  computeCanSaveToo,
  computeEndReason,
  computeFailureCopy,
  computeStateLabel,
  computeLostLabel,
  computeMoving,
  computeNeedsAttention,
  computeSandboxRow,
  LOST_AGAIN,
  computeSaveProblemLabel,
  computeWithheldLabel,
} from "@t3tools/client-runtime/state/compute";
import {
  computeAdministratorLabel,
  computeChoiceLabel,
  computeLimited,
  computeMoveNote,
  computeMoveWithout,
  computeNextLabel,
  computeSwitchNote,
} from "@t3tools/client-runtime/state/compute-start";
import type {
  ComputeBinding,
  ComputeBindingStatus,
  ComputeCaptureExceptions,
  ComputeMoveTo,
  ComputeSnapshotPage,
  ComputeStartChoice,
  ComputeSwitchInput,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { BoxIcon, ChevronDownIcon, EllipsisIcon, MonitorIcon } from "lucide-react";

import { useClientSettings } from "~/hooks/useSettings";
import type { MessageResolver } from "~/i18n/messages";
import {
  computeAdminAtom,
  computeEnvironment,
  computeReturnAtom,
  computeSwitchAtom,
  openSandboxDialog,
  useSandboxHostName,
  useThreadCompute,
} from "~/state/compute";
import { useEnvironmentQuery, useEnvironmentQueryData } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatDateTimeTimestamp, formatDayAwareTimestamp } from "~/timestampFormat";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { StopLookingFor } from "./StopLookingFor";
import { useSandboxCapture, useSandboxRequest } from "./useSandboxRequest";

export interface BoundProps {
  readonly threadRef: ScopedThreadRef;
  readonly status: ComputeBindingStatus;
  readonly binding: ComputeBinding;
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

/** The ways to have saved what the last save left out. A person says yes to the files it asks for. */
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
    !computeActions(binding, connection).has("capture")
  )
    return null;
  return (
    <>
      {computeCanSaveToo(leftOut) ? (
        <Button size="xs" variant="outline" disabled={pending} onClick={() => void save()}>
          <T context="button that opens a confirmation, about files that were not saved">
            Save too…
          </T>
        </Button>
      ) : null}
      <StopLookingFor threadRef={threadRef} found={leftOut.files} onDone={() => void save()} />
      {error ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
    </>
  );
}

export function nextSandboxLabel(status: ComputeBindingStatus, resolve: MessageResolver) {
  if (status.continues && status.next?.maxStartMicros)
    return resolve(msg`Next sandbox: ${{ sandbox: computeChoiceLabel(status.next, resolve) }}`);
  return computeNextLabel(status, resolve);
}

export function useSandboxBannerItem(
  threadRef: ScopedThreadRef | null,
  { embedded, sending }: { embedded: boolean; sending: boolean },
): ComposerBannerStackItem | null {
  const m = useMessages();
  const formatTime = useSandboxTime();
  const hostName = useSandboxHostName(threadRef?.environmentId ?? null);
  const status = useThreadCompute(threadRef);
  const admin = useAtomValue(computeAdminAtom(threadRef?.environmentId ?? null));
  if (threadRef === null || status === null) return null;
  const { binding, connection, leftOut } = status;
  const change = computeSwitchNote(status, hostName(threadRef.environmentId), formatTime, m);
  const changeItem: ComposerBannerStackItem | null =
    change && (embedded || change.kind === "failed")
      ? {
          id: `sandbox:${threadRef.threadId}:switch:${change.kind}`,
          variant:
            change.kind === "failed" ? "warning" : change.kind === "waiting" ? "info" : "default",
          icon: change.kind === "machine" ? <MonitorIcon /> : <BoxIcon />,
          title: change.title,
          description: change.detail,
          actions: <SandboxSwitchActions threadRef={threadRef} status={status} />,
        }
      : null;
  if (binding === null) return changeItem;
  const id = `sandbox:${threadRef.threadId}:${connection}`;
  if (binding.state === "bound" && connection === "connecting" && sending && !changeItem)
    return { id, variant: "info", icon: <BoxIcon />, title: <T>Waiting for the sandbox</T> };
  const quietRenewal =
    !embedded &&
    connection === "stopped" &&
    status.continues &&
    !status.cannotContinue &&
    !status.changedSinceSave &&
    !leftOut &&
    !status.ended?.again &&
    !status.next?.maxCostMicros &&
    !status.next?.maxStartMicros;
  const row = quietRenewal
    ? null
    : (computeSandboxRow(binding, status, formatTime, m) ??
      (binding.state === "blocked"
        ? binding.failure
          ? computeFailureCopy(binding.failure, m)
          : computeStateLabel(binding, connection, m)
        : null));
  if (row !== null) {
    const reason = status.ended ? computeEndReason(status.ended, formatTime, m) : null;
    const description = [
      status.ended?.again || status.againIfSilent ? m(LOST_AGAIN) : null,
      nextSandboxLabel(status, m),
      leftOut && connection === "stopped" ? computeLostLabel(leftOut, status.ended, m) : null,
      computeLimited(status) && !admin
        ? computeAdministratorLabel(hostName(threadRef.environmentId), m)
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id,
      variant: computeNeedsAttention(binding, status) ? "warning" : "default",
      icon: <BoxIcon />,
      title: reason ? (
        <SharedTooltipTrigger label={reason} render={<span />}>
          {row}
        </SharedTooltipTrigger>
      ) : (
        row
      ),
      ...(description ? { description } : {}),
      actions: <SandboxWaysOn threadRef={threadRef} status={status} binding={binding} />,
    };
  }
  const move = computeMoveNote(status, hostName(threadRef.environmentId), m);
  if (changeItem !== null && move?.kind !== "moving") return changeItem;
  if (move === null || (!embedded && move.kind !== "failed")) return null;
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
export function SandboxSwitchActions({
  threadRef,
  status,
}: Pick<BoundProps, "threadRef" | "status">) {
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

/**
 * Where else a thread's next sandbox can be made, each provider with its price.
 * Whatever a person presses here is the thread's provider from then on.
 */
export function OtherProviders({
  threadRef: { environmentId, threadId },
  bindingRevision,
  choices,
  onPicked,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bindingRevision: number;
  readonly choices: readonly ComputeStartChoice[];
  readonly onPicked?: () => void;
}) {
  const m = useMessages();
  const allowed = useAtomValue(computeEnvironment.move.permissionAtom(environmentId));
  const move = useAtomCommand(computeEnvironment.move, { reportFailure: false });
  const { pending, error, send } = useSandboxRequest();
  if (!allowed) return null;
  return (
    <>
      {error ? (
        <span role="alert" className="text-destructive text-xs">
          {error}
        </span>
      ) : null}
      <Menu>
        <MenuTrigger render={<Button size="xs" variant="outline" disabled={pending} />}>
          <T>Use another provider</T>
          <ChevronDownIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="start">
          {choices.map((choice) => (
            <MenuItem
              key={choice.adapterId}
              onClick={() =>
                void send(
                  move({
                    environmentId,
                    input: {
                      threadId,
                      bindingRevision,
                      to: { kind: "new", adapterId: choice.adapterId },
                    },
                  }),
                  onPicked,
                )
              }
            >
              {computeChoiceLabel(choice, m)}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    </>
  );
}

/** For a sandbox that ended and that T3 Code doesn’t replace by itself, since a person made it. */
export function StartSandboxAgain({ threadRef, status }: Pick<BoundProps, "threadRef" | "status">) {
  const { allowed, pending, error, switchTo } = useSandboxSwitch(threadRef, status);
  const startsAgain = useAtomValue(computeReturnAtom(threadRef.environmentId));
  const asked = status.switching?.to === "sandbox";
  if (!allowed || !startsAgain || status.connection !== "stopped") return null;
  if (!asked && (status.continues || status.cannotContinue)) return null;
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

/** The one next step, or none where the next message is it. The sandbox's card has the others. */
function SandboxWaysOn({ threadRef, status, binding }: BoundProps) {
  const { connection, continues, cannotContinue } = status;
  const gt = useGT();
  const { environmentId } = threadRef;
  const allowed = useAtomValue(computeEnvironment.unbind.permissionAtom(environmentId));
  const admin = useAtomValue(computeAdminAtom(environmentId));
  const replaces = computeActions(binding, connection).has("replace");
  if (connection === "unreachable")
    return (
      <>
        <AskAgain threadRef={threadRef} />
        {allowed ? (
          <Menu>
            <MenuTrigger
              render={<Button size="icon-xs" variant="ghost" aria-label={gt`More ways to go on`} />}
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              {replaces ? (
                <MenuItem onClick={() => openSandboxDialog(threadRef, "move")}>
                  <T>Move to another sandbox…</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => openSandboxDialog(threadRef, "return")}>
                {gt`Leave the sandbox…`}
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </>
    );
  const others = status.otherChoices ? (
    <OtherProviders
      threadRef={threadRef}
      bindingRevision={status.revision}
      choices={status.otherChoices}
    />
  ) : null;
  const again = <StartSandboxAgain threadRef={threadRef} status={status} />;
  if (!allowed || (continues && !cannotContinue))
    return (
      <>
        {again}
        {others}
      </>
    );
  return replaces && !cannotContinue ? (
    <>
      {again}
      <Button size="xs" variant="ghost" onClick={() => openSandboxDialog(threadRef, "move")}>
        <T>Choose a sandbox…</T>
      </Button>
    </>
  ) : (
    <>
      {again}
      {others}
      {admin && computeLimited(status) ? (
        <Button
          size="xs"
          variant="outline"
          render={<Link to="/settings/compute" search={{ machine: environmentId }} />}
        >
          {gt`Change limits`}
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" onClick={() => openSandboxDialog(threadRef, "return")}>
        {gt`Leave the sandbox…`}
      </Button>
    </>
  );
}

/** Asks the server about the sandbox now, and not at the next poll. */
export function AskAgain({
  threadRef: { environmentId, threadId },
}: {
  readonly threadRef: ScopedThreadRef;
}) {
  const { refresh, isPending } = useEnvironmentQuery(
    computeEnvironment.binding({ environmentId, input: { threadId } }),
  );
  return (
    <Button size="xs" variant="outline" disabled={isPending} onClick={refresh}>
      <T>Try again</T>
    </Button>
  );
}

/** When the last save was, how many files it holds, and which it left for their names. */
export function LastSaved({
  threadRef,
  digest,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly digest: ComputeBinding["snapshotDigest"];
}) {
  const gt = useGT();
  const format = useClientSettings((settings) => settings.timestampFormat);
  const page = useSandboxSnapshot(threadRef, digest);
  if (digest === null) return gt`Not saved yet`;
  if (page === null) return <Spinner size="xs" />;
  const { verifiedAtMs, pathCount } = page.snapshot;
  const at = formatDateTimeTimestamp(new Date(verifiedAtMs).toISOString(), format);
  return (
    <>
      {gt`${plural(
        { count: pathCount },
        {
          one: part`${{ at }}, ${{ count: pathCount }} changed file`,
          other: part`${{ at }}, ${{ count: pathCount }} changed files`,
        },
      )}`}
      <Withheld page={page} />
    </>
  );
}

export function Withheld({ page }: { readonly page: ComputeSnapshotPage }) {
  const m = useMessages();
  const { withheldCount } = page.snapshot;
  return withheldCount > 0 ? (
    <span className="block text-warning-foreground">
      {computeWithheldLabel(
        withheldCount,
        page.withheld.map(({ path }) => path),
        m,
      )}
    </span>
  ) : null;
}
