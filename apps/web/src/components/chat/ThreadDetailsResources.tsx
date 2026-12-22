import { useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  formatAge,
  formatPercent,
  formatProcessMemory,
} from "@t3tools/client-runtime/state/machineFormat";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type ThreadId,
  type ThreadResourcePoint,
  type ThreadResources,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useAgentTreeSummary, useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { machineResources } from "../../state/machineResources";
import {
  queryUpdatedAt,
  useEnvironmentQueryRefresh,
  useEnvironmentQuerySelector,
} from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useTreeBurnRate } from "../../state/tokenBurnRates";
import { SeriesRing } from "../nodeResources/charts/SeriesRing";
import { documentVisibleAtom } from "../nodeResources/documentVisible";
import { ActivitySummary } from "../nodeResources/primitives/ActivitySummary";
import { Sparkline } from "../nodeResources/primitives/Sparkline";
import { Unmeasured } from "../nodeResources/primitives/Unmeasured";
import { seedSparkline } from "../nodeResources/primitives/SparklineSeries";
import { Skeleton } from "../ui/skeleton";
import {
  idleSummary,
  RESOURCE_STEP_MS,
  RESOURCE_WINDOW_POINTS,
} from "./ThreadDetailsResources.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const READERS = [
  (point: ThreadResourcePoint) => point.cpuPercent,
  (point: ThreadResourcePoint) => point.memoryBytes,
  (point: ThreadResourcePoint) => point.gpuUtilPercent,
] as const;

const resourcesOf = (result: AsyncResult.AsyncResult<ThreadResources, unknown>) =>
  AsyncResult.getOrElse(result, () => null);

/** A summary of the thread's resources; clicking it opens the machine tab focused on the thread. */
export function ThreadDetailsResources({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  // An older server has no thread resources.
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.machineOwnership === true;
  if (!canRead || !supported) return null;
  return <ResourcesSection environmentId={environmentId} threadId={threadId} />;
}

function ResourcesSection({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();

  // Read in parts: a refetch's `waiting` shows nothing here, so it renders nothing.
  const query = machineResources.threadResources(environmentId, threadId);
  const resources = useEnvironmentQuerySelector(query, resourcesOf);
  const updatedAt = useEnvironmentQuerySelector(query, queryUpdatedAt);
  const failed = useEnvironmentQuerySelector(query, AsyncResult.isFailure);
  const { refresh } = useEnvironmentQueryRefresh(query);
  const shell = useQuietThreadShell({ environmentId, threadId });
  const visible = useAtomValue(documentVisibleAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's 30 s measurements, which also cover terminals outside a turn
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(refresh, RESOURCE_STEP_MS);
    return () => clearInterval(timer);
  }, [visible, refresh]);

  const driver = useAtomValue(serverEnvironment.providersValueAtom(environmentId), (providers) =>
    shell === null
      ? undefined
      : providers?.find((provider) => provider.instanceId === shell.providerInstanceId)?.driver,
  );
  const openMachine = () =>
    useRightPanelStore.getState().openMachine({ environmentId, threadId }, environmentId, threadId);

  const body =
    resources === null ? (
      !failed ? (
        <div className="flex flex-col gap-1.5 px-2.5 py-1">
          <Skeleton className="h-3 w-3/5" />
          <Skeleton className="h-3.5" />
          <Skeleton className="h-3.5" />
        </div>
      ) : (
        <p role="alert" className="px-2.5 text-xs text-error-foreground">
          {gt`Could not read this thread's resources.`}
        </p>
      )
    ) : (
      <ResourcesBody
        resources={resources}
        updatedAt={updatedAt}
        cursor={driver === "cursor"}
        activity={<ThreadActivity environmentId={environmentId} threadId={threadId} />}
        onOpen={openMachine}
      />
    );
  return (
    <ThreadDetailsSection
      headingId="thread-details-resources-heading"
      title={gt`Resources`}
      actions={<span className="text-2xs text-muted-foreground">{gt`last 10 m`}</span>}
    >
      <div className="flex flex-col gap-2">{body}</div>
    </ThreadDetailsSection>
  );
}

/** What the thread's agent tree burns and how many of its agents work now. */
function ThreadActivity(threadRef: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const agents = useAgentTreeSummary(threadRef);
  const tokensPerMinute = useTreeBurnRate(threadRef);
  return (
    <ActivitySummary tokensPerMinute={agents.live > 0 ? tokensPerMinute : 0} agents={agents.live} />
  );
}

function ResourcesBody({
  resources,
  updatedAt,
  cursor,
  activity,
  onOpen,
}: {
  readonly resources: ThreadResources;
  readonly updatedAt: number;
  readonly cursor: boolean;
  readonly activity: ReactNode;
  readonly onOpen: () => void;
}) {
  const gt = useGT();

  // Seeded once per answer, so the sparklines draw on arrival and stay still in between.
  const ring = SeriesRing.create({ columns: READERS.length, capacity: RESOURCE_WINDOW_POINTS });
  seedSparkline(ring, resources.history, READERS, RESOURCE_STEP_MS, updatedAt);
  const current = resources.current;

  if (cursor && (current === null || current.processCount === 0)) {
    return (
      <OpenMachineButton summary={gt`No processes`} onOpen={onOpen}>
        <span className="flex-1 text-muted-foreground">
          {gt`Cursor runs inside the T3 server, so only the shells it starts are counted. None are running now. To count a dev server it started, ask the agent to claim it.`}
        </span>
      </OpenMachineButton>
    );
  }
  if (current === null || current.processCount === 0) {
    const idle = idleSummary(resources.history);
    const parts = [
      "0 processes",
      idle.lastActiveMs === null ? null : `last active ${formatAge(idle.lastActiveMs)} ago`,
      idle.peakCpuPercent === null || idle.peakMemoryBytes === null
        ? null
        : `peak ${formatPercent(idle.peakCpuPercent)} CPU, ${formatProcessMemory(idle.peakMemoryBytes)}`,
    ].filter((part) => part !== null);
    return (
      <OpenMachineButton
        summary={parts.join(", ")}
        onOpen={onOpen}
        graph={
          resources.history.length > 0 ? (
            <Sparkline ring={ring} idle label={() => parts.join(", ")} />
          ) : null
        }
      >
        <span className="min-w-0 flex-1 text-muted-foreground">{parts.join(" · ")}</span>
      </OpenMachineButton>
    );
  }

  const metrics = [
    {
      label: "CPU",
      column: 0,
      // Null when an idle read had no earlier sample to measure against.
      value: current.cpuPercent === null ? null : formatPercent(current.cpuPercent),
    },
    { label: gt`Mem`, column: 1, value: formatProcessMemory(current.memoryBytes) },
    ...(current.gpuUtilPercent === null
      ? []
      : [{ label: "GPU", column: 2, value: formatPercent(current.gpuUtilPercent) }]),
  ];
  const count = current.processCount === 1 ? "1 process" : `${current.processCount} processes`;
  const summary = [
    count,
    ...metrics.map((metric) => `${metric.label} ${metric.value ?? "unmeasured"}`),
  ].join(", ");
  return (
    <OpenMachineButton
      summary={summary}
      onOpen={onOpen}
      graph={
        <span className="grid grid-cols-[2.25rem_minmax(0,1fr)_3.25rem] items-center gap-x-2 gap-y-1">
          {metrics.map((metric) => (
            <MetricRow key={metric.label} ring={ring} {...metric} />
          ))}
        </span>
      }
    >
      {activity}
      <span className="min-w-0 flex-1 truncate text-muted-foreground">
        <bdi>{count}</bdi>
      </span>
    </OpenMachineButton>
  );
}

/** The whole summary is one target; the machine tab holds the processes. */
function OpenMachineButton({
  summary,
  onOpen,
  graph = null,
  children,
}: {
  readonly summary: string;
  readonly onOpen: () => void;
  readonly graph?: ReactNode;
  readonly children: ReactNode;
}) {
  const gt = useGT();

  return (
    <button
      type="button"
      aria-label={gt`${{ summary }}. Show on the machine tab`}
      onClick={onOpen}
      className="flex w-full flex-col gap-1.5 rounded-lg bg-foreground/[0.035] px-2.5 py-2 text-start text-xs tabular-nums outline-none hover:bg-foreground/[0.07] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <span className="flex min-w-0 items-start gap-2">
        {children}
        <ChevronRightIcon
          aria-hidden
          className="size-4 shrink-0 text-muted-foreground rtl:rotate-180"
        />
      </span>
      {graph}
    </button>
  );
}

function MetricRow({
  ring,
  label,
  column,
  value,
}: {
  readonly ring: SeriesRing;
  readonly label: string;
  readonly column: number;
  /** Null when unmeasured; the cell shows a dash. */
  readonly value: string | null;
}) {
  return (
    <>
      <span className="text-muted-foreground">{label}</span>
      <Sparkline ring={ring} column={column} label={() => `${label} ${value ?? "unmeasured"}`} />
      <bdi dir="ltr" className="text-end">
        {value ?? <Unmeasured />}
      </bdi>
    </>
  );
}
