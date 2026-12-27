import type { MessageResolver } from "~/i18n/messages";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";
import { formatGiB, type MachineIndicatorView } from "@t3tools/client-runtime/state/machineFormat";
import type { MachineProcessTable } from "@t3tools/client-runtime/state/machineProcessFrames";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type MachineStatusSnapshot,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ReactNode } from "react";

import { useEnvironment } from "~/state/environments";
import { machineIndicator, machineResources } from "~/state/machineResources";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { useEnvironmentBurnRate } from "~/state/tokenBurnRates";

import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { InlineButton } from "../ui/button";
import { MachineCardBody, type MachineLimits, type MachineProcessList } from "./MachineCardBody";
import { OS_LABELS } from "./osLabels";
import { ownerNamesAtom } from "./ownership/ownerNames";
import { ActivitySummary } from "./primitives/ActivitySummary";
import { runningThreadCountAtom } from "./runningThreads";

const LIVE_SAMPLES = { intervalMs: 1000 } as const;
const TOP_PROCESSES = { intervalMs: 2000, top: 5 } as const;

type ProcessesResult = AsyncResult.AsyncResult<MachineProcessTable, unknown>;
const NO_PROCESSES: Atom.Atom<ProcessesResult> = Atom.make(AsyncResult.initial());

/**
 * The machine card's content. Mount it only while the card is open: it holds live streams.
 * `onOpenTaskManager` runs when its Task manager link is followed; without it there is no link,
 * for a frame that draws its own.
 */
export function MachineHoverCard({
  environmentId,
  onOpenTaskManager,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpenTaskManager?: () => void;
}) {
  const gt = useGT();
  const indicator = useAtomValue(machineIndicator.machineIndicatorAtom(environmentId));
  const environment = useEnvironment(environmentId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const thresholds = config?.settings.machineResources.thresholds;
  const limits: MachineLimits | undefined = thresholds && {
    loadPerCore: thresholds.loadPerCore,
    memoryUsedPercent: thresholds.memoryUsedPercent,
  };
  const os = config ? OS_LABELS[config.environment.platform.os] : null;
  const label = environment?.label ?? null;
  const kind = resolveEnvironmentMachineKind(environment?.serverConfig ?? null);
  const link = onOpenTaskManager ? (
    <TaskManagerLink environmentId={environmentId} onOpen={onOpenTaskManager} />
  ) : null;
  return (
    <div className="w-[372px] max-w-full">
      {indicator.unreachable ? (
        <>
          <MachineCardHeader environmentId={environmentId} label={label} kind={kind} details={os} />
          <MachineCardBody view={indicator} snapshot={null} processes={{ status: "loading" }} />
          <MachineCardFooter link={link}>
            <span className="min-w-0 truncate text-muted-foreground">
              {gt`Reconnect to view live processes`}
            </span>
          </MachineCardFooter>
        </>
      ) : (
        <LiveMachineCard
          environmentId={environmentId}
          view={indicator}
          label={label}
          kind={kind}
          os={os}
          limits={limits}
          link={link}
        />
      )}
    </div>
  );
}

function LiveMachineCard({
  environmentId,
  view,
  label,
  kind,
  os,
  limits,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly view: MachineIndicatorView;
  readonly label: string | null;
  readonly kind: EnvironmentMachineKind;
  readonly os: string | null;
  readonly limits: MachineLimits | undefined;
  readonly link: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  // The verdict stream already holds the latest totals, so the card fills before live samples land.
  const cached = latestSnapshot(useAtomValue(machineResources.machine(environmentId)));
  const live = latestSnapshot(useAtomValue(machineResources.machine(environmentId, LIVE_SAMPLES)));
  const snapshot = live ?? cached;
  const canReadDiagnostics = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const processesResult = useAtomValue(
    canReadDiagnostics
      ? machineResources.machineProcesses(environmentId, TOP_PROCESSES)
      : NO_PROCESSES,
  );
  const runningThreadCount = useAtomValue(runningThreadCountAtom(environmentId));
  const tokensPerMinute = useEnvironmentBurnRate(environmentId);
  const ownerNames = useAtomValue(ownerNamesAtom(environmentId));
  const totals = snapshot?.totals ?? null;
  const cores = totals?.cpuCount ?? 0;
  const details = [
    os,
    totals
      ? gt`${plural({ cores }, { one: part`${{ cores }} core`, other: part`${{ cores }} cores` })}`
      : null,
    totals ? `${formatGiB(totals.memoryTotalBytes)} GiB` : null,
  ].filter((part) => part !== null);
  return (
    <>
      <MachineCardHeader
        environmentId={environmentId}
        label={label}
        kind={kind}
        details={details.length > 0 ? details.join(" · ") : null}
      />
      <MachineCardBody
        view={view}
        snapshot={snapshot}
        processes={canReadDiagnostics ? processList(processesResult, m) : { status: "needs-scope" }}
        ownerNames={ownerNames}
        {...(limits ? { limits } : {})}
      />
      <MachineCardFooter link={link}>
        <ActivitySummary tokensPerMinute={tokensPerMinute} agents={runningThreadCount} showIdle />
      </MachineCardFooter>
    </>
  );
}

function MachineCardFooter({
  link,
  children,
}: {
  readonly link: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 border-t border-border px-3 py-2.5 text-xs">
      {children}
      {link}
    </div>
  );
}

function TaskManagerLink({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  return (
    <InlineButton
      onClick={onOpen}
      render={<Link to="/machines/$environmentId" params={{ environmentId }} />}
    >
      {gt`Task manager`}
      <ArrowRightIcon aria-hidden className="size-3 rtl:rotate-180" />
    </InlineButton>
  );
}

function MachineCardHeader({
  environmentId,
  label,
  kind,
  details,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
  readonly kind: EnvironmentMachineKind;
  readonly details: string | null;
}) {
  const gt = useGT();

  return (
    <div className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2.5 text-xs">
      <EnvironmentMachineIcon
        aria-hidden
        kind={kind}
        environmentId={environmentId}
        className="size-4 shrink-0 text-muted-foreground"
      />
      <span className="max-w-3/5 shrink-0 font-semibold text-foreground wrap-anywhere">
        {label ?? gt`Machine`}
      </span>
      {details ? (
        <bdi dir="ltr" className="min-w-0 truncate text-muted-foreground">
          {details}
        </bdi>
      ) : null}
    </div>
  );
}

function latestSnapshot(
  result: AsyncResult.AsyncResult<MachineStatusSnapshot, unknown>,
): MachineStatusSnapshot | null {
  return Option.getOrNull(AsyncResult.value(result));
}

function processList(result: ProcessesResult, m: MessageResolver): MachineProcessList {
  const table = Option.getOrNull(AsyncResult.value(result));
  if (table !== null) {
    // The T3 subtree always holds the server itself, so an empty table means no monitor.
    return table.rows.length === 0
      ? { status: "needs-monitor" }
      : { status: "ready", source: table.source, rows: table.rows };
  }
  if (AsyncResult.isFailure(result)) {
    return { status: "error", message: errorMessage(result.cause, m) };
  }
  return { status: "loading" };
}

function errorMessage(cause: Cause.Cause<unknown>, m: MessageResolver): string {
  const error = Cause.squash(cause);
  return error instanceof Error && error.message
    ? error.message
    : m(msg("Process list unavailable"));
}
