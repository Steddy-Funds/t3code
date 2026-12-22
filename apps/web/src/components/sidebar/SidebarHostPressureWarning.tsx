import { MachineHoverTarget } from "../nodeResources/MachineHoverTarget";
import { machineIndicator } from "../../state/machineResources";
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hostReportsMoveBlockers, threadCanMoveNow } from "@t3tools/client-runtime/state/peerLinks";
import {
  canHideHostPressureUntilClear,
  type HostPressureHide,
  HostPressureDismissals,
  hideHostPressure,
  hostPressureExplanation,
  hostPressureSummary,
  hostPressureTitle,
  macOSMemoryMessage,
  shownHostPressureKinds,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  HOST_PRESSURE_KINDS,
  type HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  hostPressureRanking,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { ArrowRightIcon, TriangleAlertIcon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatBytes } from "../../lib/formatBytes";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
import { canMoveThreadsAtom, openThreadHandoffDialog } from "../../state/threadHandoff";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useForceStopThread } from "../chat/useForceStopThread";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

type GT = ReturnType<typeof useGT>;
type Strained = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly kind: EnvironmentMachineKind;
  readonly pressure: HostPressure;
  /** Visible warnings, most actionable first. */
  readonly kinds: ReadonlyArray<HostPressureKind>;
};

const DISMISSALS_KEY = "t3code:host-pressure-dismissals";

export const SidebarHostPressureWarning = memo(function SidebarHostPressureWarning() {
  const gt = useGT();
  const m = useMessages();
  const configs = useServerConfigs();
  const pressures = useAtomValue(environmentHostPressureAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissals, setDismissals] = useLocalStorage(DISMISSALS_KEY, [], HostPressureDismissals);
  // A timed hide ends on the minute it is due.
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const strained = [...configs].flatMap(([environmentId, config]): ReadonlyArray<Strained> => {
    const pressure = pressures.get(environmentId);
    // A disconnected machine's last sample is stale, not a current warning.
    const connected = presentations.get(environmentId)?.connection.phase === "connected";
    if (!connected || pressure === undefined) return [];
    const kinds = shownHostPressureKinds(dismissals, { environmentId, pressure }, now);
    return kinds.length > 0
      ? [
          {
            environmentId,
            label: config.environment.label,
            kind: resolveEnvironmentMachineKind(config),
            pressure,
            kinds,
          },
        ]
      : [];
  });
  const only = strained.length === 1 ? strained[0]! : null;
  if (strained.length === 0) return null;
  // One icon in the footer utility row, so warnings never shift the thread list above.
  const fullTitle = m(
    only === null ? hostPressureSummary(strained) : hostPressureTitle(only.kinds[0]!, only.label),
  );
  // The click time, not the minute tick, so an hour is a full hour.
  const hide = (choice: HostPressureHide) =>
    setDismissals((current) => hideHostPressure(current, strained, choice, Date.now()));
  const canHideUntilClear = canHideHostPressureUntilClear(strained);
  return (
    <SidebarMenuItem className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0 @max-[14.5rem]:[[data-sidebar-update]+&]:-ms-0.5">
      <Popover>
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  size="icon"
                  type="button"
                  aria-label={fullTitle}
                  data-host-pressure={strained.map((entry) => entry.environmentId).join(" ")}
                />
              }
            />
          }
          label={fullTitle}
        >
          <span className="inline-flex text-warning-foreground">
            <TriangleAlertIcon className="size-4" />
          </span>
        </SharedTooltipTrigger>
        <PopoverPopup side="top" align="end" padding="compact" width="md">
          {only === null ? (
            <MachinesDetails strained={strained} />
          ) : (
            <>
              <KindExplanations
                kinds={only.kinds}
                pressure={only.pressure}
                machineName={only.label}
                action={<TaskManagerButton environmentId={only.environmentId} />}
              />
              {only.pressure.heaviestAgents.length > 0 ? (
                <div className="-mx-3 mt-3 border-t border-border/60 px-3">
                  <AgentList environmentId={only.environmentId} pressure={only.pressure} />
                </div>
              ) : null}
            </>
          )}
          <div
            role="group"
            aria-label={gt`Dismiss notice`}
            className="-mx-3 mt-3 flex flex-wrap items-center gap-1 border-t border-border/60 px-3 pt-2 text-xs text-muted-foreground"
          >
            <span aria-hidden className="me-1">
              <T>Dismiss</T>
            </span>
            {canHideUntilClear ? (
              <Button variant="secondary" size="compact" onClick={() => hide("untilClear")}>
                <T>Until it clears</T>
              </Button>
            ) : null}
            <Button
              variant="ghost-muted"
              size="compact"
              aria-label={gt`For 1 hour`}
              onClick={() => hide("hour")}
            >
              <T>1 hour</T>
            </Button>
            <Button
              variant="ghost-muted"
              size="compact"
              aria-label={gt`Until tomorrow`}
              onClick={() => hide("tomorrow")}
            >
              <T>Tomorrow</T>
            </Button>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
});

function KindExplanations(props: {
  readonly kinds: ReadonlyArray<HostPressureKind>;
  readonly pressure: HostPressure | null;
  readonly machineName: string | null;
  /** Shown beside the first title. */
  readonly action?: ReactNode;
}) {
  const m = useMessages();
  return props.kinds.map((kind, index) => (
    <div key={kind} className={index === 0 ? undefined : "mt-3"}>
      <div className="flex items-baseline justify-between gap-3">
        <PopoverTitle>
          <span className="wrap-anywhere">{m(hostPressureTitle(kind, props.machineName))}</span>
        </PopoverTitle>
        {index === 0 && props.action ? (
          <span className="shrink-0 text-xs">{props.action}</span>
        ) : null}
      </div>
      <p className="mt-1 max-w-64 text-2xs text-muted-foreground">
        {m(hostPressureExplanation(kind, props.pressure, formatBytes))}
      </p>
    </div>
  ));
}

function TaskManagerButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const available = useAtomValue(
    machineIndicator.machineIndicatorAtom(environmentId),
    (state) => state.show,
  );
  if (!available) return null;
  return (
    <MachineHoverTarget environmentId={environmentId} side="right">
      <InlineButton>
        <T>Task manager</T>
        <ArrowRightIcon aria-hidden className="size-3 rtl:rotate-180" />
      </InlineButton>
    </MachineHoverTarget>
  );
}

/** Each problem is explained once; each machine then lists its own problems and agents. */
function MachinesDetails(props: { readonly strained: ReadonlyArray<Strained> }) {
  const m = useMessages();
  const kinds = HOST_PRESSURE_KINDS.filter((kind) =>
    props.strained.some((entry) => entry.kinds.includes(kind)),
  );
  return (
    <>
      <KindExplanations kinds={kinds} pressure={null} machineName={null} />
      {props.strained.map((entry) => (
        <section
          key={entry.environmentId}
          className="-mx-3 mt-3 border-t border-border/60 px-3 pt-2"
        >
          <div className="flex items-center gap-1.5 text-xs">
            <EnvironmentMachineIcon
              aria-hidden
              kind={entry.kind}
              environmentId={entry.environmentId}
              className="size-4 shrink-0 text-muted-foreground"
            />
            <p className="min-w-0 truncate font-medium">{entry.label}</p>
            <span className="ms-auto flex shrink-0">
              <TaskManagerButton environmentId={entry.environmentId} />
            </span>
          </div>
          {kinds.length > 1 ? (
            <p className="mt-1 flex flex-wrap gap-1">
              {entry.kinds.map((kind) => (
                <Badge key={kind} variant="error" size="sm">
                  {m(hostPressureTitle(kind, null))}
                </Badge>
              ))}
            </p>
          ) : null}
          {entry.kinds.includes("memory") && entry.pressure.macOSMemory ? (
            <p className="mt-1 text-2xs text-muted-foreground">
              {m(macOSMemoryMessage(entry.pressure.macOSMemory, formatBytes))}
            </p>
          ) : null}
          <AgentList environmentId={entry.environmentId} pressure={entry.pressure} />
        </section>
      ))}
    </>
  );
}

function AgentList(props: {
  readonly environmentId: EnvironmentId;
  readonly pressure: HostPressure;
}) {
  const rankedBy = hostPressureRanking(props.pressure);
  if (props.pressure.heaviestAgents.length === 0) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1">
      {props.pressure.heaviestAgents.map((agent, index) => (
        <HostPressureAgentRow
          key={agent.threadId ?? `${agent.agent}:${index}`}
          environmentId={props.environmentId}
          agent={agent}
          rankedBy={rankedBy}
        />
      ))}
    </ul>
  );
}

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  gt: GT,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : gt`${plural(
        { count: agent.cpuCores },
        {
          one: part`${{ count: agent.cpuCores }} core`,
          other: part`${{ count: agent.cpuCores }} cores`,
        },
      )}`;
}

function HostPressureAgentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly agent: HostPressureAgent;
  readonly rankedBy: "memory" | "cpu";
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const threadId = props.agent.threadId;
  const threadRef = threadId === null ? null : scopeThreadRef(props.environmentId, threadId);
  const thread = useQuietThreadShell(threadRef);
  const forceStop = useForceStopThread(props.environmentId);
  const reportsBlockers = hostReportsMoveBlockers(useServerConfigs().get(props.environmentId));
  const canMove =
    useAtomValue(canMoveThreadsAtom(props.environmentId)) &&
    reportsBlockers &&
    thread !== null &&
    threadCanMoveNow(thread);
  const name =
    thread?.title ??
    (threadId === null ? gt`${{ agent: props.agent.agent }} (shared)` : props.agent.agent);
  return (
    <li className="flex min-w-0 items-center gap-2 text-xs">
      {threadRef === null ? (
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{name}</span>
      ) : (
        <span className="min-w-0 flex-1 truncate *:max-w-full">
          <InlineButton
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              })
            }
          >
            <span className="truncate">{name}</span>
          </InlineButton>
        </span>
      )}
      <bdi className="shrink-0 text-muted-foreground tabular-nums">
        {hostPressureAgentUsage(gt, props.agent, props.rankedBy)}
      </bdi>
      {threadRef !== null && canMove ? (
        <PopoverClose
          render={<InlineButton tone="muted" />}
          onClick={() => openThreadHandoffDialog(threadRef)}
        >
          <T>Move</T>
        </PopoverClose>
      ) : null}
      {threadId !== null && forceStop.canForceStop ? (
        <InlineButton
          tone="destructive"
          disabled={forceStop.stoppingThreadId === threadId}
          onClick={() => void forceStop.forceStopThread(threadId)}
        >
          {forceStop.stoppingThreadId === threadId ? <T>Force stopping...</T> : <T>Force stop</T>}
        </InlineButton>
      ) : null}
    </li>
  );
}
