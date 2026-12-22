import { part, plural, useGT, useMessages } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import {
  formatAge,
  formatGiB,
  formatPercent,
  formatPerCore,
  formatProcessMemory,
  gpuRowValues,
  gpuTrippedRule,
  type MachineIndicatorView,
  type MachineProcessSummary,
  memoryUsedBytes,
  memoryUsedPercent,
  type TopProcess,
  topProcessesByName,
} from "@t3tools/client-runtime/state/machineFormat";
import type {
  GpuDeviceSample,
  MachineStatusSnapshot,
  MachineTotalsSummary,
  MachineVerdictReason,
  ProcessOwner,
} from "@t3tools/contracts";
import type { ReactNode } from "react";

import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";

import { MachineVerdictLine } from "./MachineVerdictLine";
import { ownersSummary } from "./ownership/processOwners";
import type { OwnerNames } from "./primitives/OwnerLabel";

export type MachineProcessList =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly source: "t3" | "host";
      readonly rows: ReadonlyArray<
        MachineProcessSummary & { readonly owner?: ProcessOwner | undefined }
      >;
    }
  | { readonly status: "needs-monitor" }
  | { readonly status: "needs-scope" }
  | { readonly status: "error"; readonly message: string };

export interface MachineLimits {
  readonly loadPerCore: number;
  readonly memoryUsedPercent: number;
}

const TOP_ROWS = 3;

/**
 * The hover card's content under its header: verdict, CPU and load, memory, GPUs, top processes.
 * `snapshot` null means the first snapshot hasn't arrived. Unreachable shows the last one dimmed.
 */
export function MachineCardBody({
  view,
  snapshot,
  processes,
  limits,
  ownerNames,
}: {
  readonly view: MachineIndicatorView;
  readonly snapshot: Pick<MachineStatusSnapshot, "totals" | "sample"> | null;
  /** Absent hides the section, as on a frozen snapshot. */
  readonly processes?: MachineProcessList;
  /** The machine's thresholds, when the caller knows them. */
  readonly limits?: MachineLimits;
  /** Resolves owner names; rows from a server with ownership then show who owns each top entry. */
  readonly ownerNames?: OwnerNames;
}) {
  const totals = snapshot?.totals ?? null;
  const staleAge = view.unreachable && view.lastSeen ? formatAge(view.lastSeen.ageMs) : null;
  const rule = view.unreachable ? null : view.reason?.rule;
  const stressed = !view.unreachable && view.verdict === "stressed";
  return (
    <div className="divide-y divide-border text-xs">
      <MachineVerdictLine
        view={view}
        className={cn("block px-3 py-2.5", stressed && "bg-(--machine-stress)/10")}
      />
      {snapshot === null && !view.unreachable ? (
        <TotalsSkeleton />
      ) : totals ? (
        <div className={cn("divide-y divide-border", view.unreachable && "opacity-50")}>
          <CpuSection
            totals={totals}
            perCore={snapshot?.sample?.perCore}
            limits={limits}
            staleAge={staleAge}
            loadTripped={rule === "load"}
            cpuTripped={rule === "cpu"}
            stressed={stressed}
          />
          <MemorySection
            totals={totals}
            limits={limits}
            staleAge={staleAge}
            tripped={rule === "memory" || rule === "memoryPressure"}
          />
          {snapshot?.sample?.gpus && snapshot.sample.gpus.length > 0 ? (
            <GpuSection
              gpus={snapshot.sample.gpus}
              reason={view.unreachable ? null : view.reason}
            />
          ) : null}
        </div>
      ) : null}
      {view.unreachable || processes === undefined ? null : (
        <ProcessesSection processes={processes} ownerNames={ownerNames} />
      )}
    </div>
  );
}

function Section({ children }: { readonly children: ReactNode }) {
  return <div className="px-3 py-2.5">{children}</div>;
}

function SectionTitle({
  title,
  value,
  className,
}: {
  readonly title: ReactNode;
  readonly value?: ReactNode;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "mb-1.5 flex items-baseline gap-1.5 text-2xs font-medium text-muted-foreground",
        className,
      )}
    >
      {title}
      {value === undefined ? null : (
        <bdi dir="ltr" className="ms-auto text-foreground tabular-nums">
          {value}
        </bdi>
      )}
    </div>
  );
}

function withAge(value: string, staleAge: string | null): string {
  return staleAge ? `${value} · ${staleAge} old` : value;
}

function CpuSection({
  totals,
  perCore,
  limits,
  staleAge,
  loadTripped,
  cpuTripped,
  stressed,
}: {
  readonly totals: MachineTotalsSummary;
  readonly perCore: ReadonlyArray<number> | undefined;
  readonly limits: MachineLimits | undefined;
  readonly staleAge: string | null;
  readonly loadTripped: boolean;
  readonly cpuTripped: boolean;
  readonly stressed: boolean;
}) {
  const gt = useGT();

  const cpu = totals.cpuUtilization === null ? null : formatPercent(totals.cpuUtilization * 100);
  const tripped = (on: boolean) => (on ? "text-error-foreground" : undefined);
  const load = totals.load;
  const { cpuCount } = totals;
  const details = [
    gt`per core`,
    gt`${plural({ cpuCount }, { one: part`${{ cpuCount }} core`, other: part`${{ cpuCount }} cores` })}`,
    limits ? gt`limit ${{ limit: limits.loadPerCore }}` : null,
  ].filter((part) => part !== null);
  return (
    <Section>
      <SectionTitle
        title="CPU"
        value={
          cpu === null ? undefined : (
            <span className={tripped(cpuTripped)}>{withAge(cpu, staleAge)}</span>
          )
        }
      />
      {load ? (
        <div className="flex items-baseline gap-2 tabular-nums">
          <span className="text-muted-foreground">{gt`Load`}</span>
          <span className={tripped(loadTripped)}>{formatPerCore(load.one, totals.cpuCount)}</span>
          <span className={cn("font-semibold", tripped(loadTripped))}>
            {formatPerCore(load.five, totals.cpuCount)}
          </span>
          <span>{formatPerCore(load.fifteen, totals.cpuCount)}</span>
          <span className="truncate text-muted-foreground">{details.join(" · ")}</span>
        </div>
      ) : null}
      {perCore && perCore.length > 0 ? <PerCoreStrip values={perCore} stressed={stressed} /> : null}
    </Section>
  );
}

function PerCoreStrip({
  values,
  stressed,
}: {
  readonly values: ReadonlyArray<number>;
  readonly stressed: boolean;
}) {
  return (
    <div
      className={cn(
        "mt-2 grid h-3 auto-cols-fr grid-flow-col",
        values.length > 48 ? "gap-px" : "gap-0.5",
        stressed ? "text-(--machine-stress)" : "text-primary",
      )}
    >
      {values.map((percent, index) => (
        <i
          // oxlint-disable-next-line react/no-array-index-key -- the index is the core number
          key={index}
          className="block rounded-xs"
          style={{
            backgroundColor: `color-mix(in oklab, currentColor ${Math.max(5, Math.round(percent))}%, var(--accent))`,
          }}
        />
      ))}
    </div>
  );
}

function MemorySection({
  totals,
  limits,
  staleAge,
  tripped,
}: {
  readonly totals: MachineTotalsSummary;
  readonly limits: MachineLimits | undefined;
  readonly staleAge: string | null;
  readonly tripped: boolean;
}) {
  const gt = useGT();

  const usedPercent = memoryUsedPercent(totals);
  const used = `${formatGiB(memoryUsedBytes(totals))} / ${formatGiB(totals.memoryTotalBytes)} GiB`;
  // macOS counts cache as used, so pressure replaces the percent and the RAM limit.
  const usesPressure = totals.memoryPressure !== null;
  const gib = formatGiB(totals.memoryAvailableBytes);
  const available = [
    gt`${{ gib }} GiB available`,
    !usesPressure && limits ? gt`limit ${{ limit: `${limits.memoryUsedPercent}%` }}` : null,
  ].filter((part) => part !== null);
  const pressure =
    totals.memoryPressure === "warn" || totals.memoryPressure === "critical"
      ? `Pressure ${totals.memoryPressure}`
      : null;
  return (
    <Section>
      <SectionTitle
        title={gt`Memory`}
        value={
          <span className={cn(tripped && "text-error-foreground")}>
            {withAge(usesPressure ? used : `${used} · ${formatPercent(usedPercent)}`, staleAge)}
          </span>
        }
      />
      <div className="flex h-1.5 overflow-hidden rounded-full bg-accent">
        <span
          className={cn("block h-full", tripped ? "bg-(--machine-stress)" : "bg-primary")}
          style={{ width: `${Math.min(100, usedPercent)}%` }}
        />
      </div>
      <div className="mt-1 flex gap-2 text-2xs text-muted-foreground">
        <bdi>{available.join(" · ")}</bdi>
        {pressure ? (
          <span className={cn(tripped && "text-error-foreground")}>{pressure}</span>
        ) : null}
        {totals.swapTotalBytes > 0 ? (
          <span className="ms-auto tabular-nums">
            {gt`Swap`} {formatGiB(totals.swapUsedBytes)} / {formatGiB(totals.swapTotalBytes)} GiB
          </span>
        ) : null}
      </div>
    </Section>
  );
}

function GpuSection({
  gpus,
  reason,
}: {
  readonly gpus: ReadonlyArray<GpuDeviceSample>;
  readonly reason: MachineVerdictReason | null;
}) {
  const gt = useGT();

  return (
    <Section>
      <SectionTitle title={gpus.length === 1 ? "GPU" : gt`GPUs`} />
      <div className="flex flex-col gap-1">
        {gpus.map((gpu) => {
          const values = gpuRowValues(gpu);
          const tripped = gpuTrippedRule(reason, gpu.id);
          return (
            <div key={gpu.id} className="flex min-w-0 items-baseline gap-2 tabular-nums">
              <span className="min-w-0 flex-1 truncate">{gpu.name}</span>
              {values.note ? <span className="text-muted-foreground">{values.note}</span> : null}
              {values.vram ? (
                <bdi
                  dir="ltr"
                  className={
                    tripped === "gpuVram" ? "text-error-foreground" : "text-muted-foreground"
                  }
                >
                  {values.vram}
                </bdi>
              ) : null}
              {values.util ? (
                <span
                  className={cn("w-9 text-end", tripped === "gpuUtil" && "text-error-foreground")}
                >
                  {values.util}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function ProcessesSection({
  processes,
  ownerNames,
}: {
  readonly processes: MachineProcessList;
  readonly ownerNames: OwnerNames | undefined;
}) {
  const gt = useGT();
  const m = useMessages();

  switch (processes.status) {
    case "needs-monitor":
      return <ProcessNotice>{gt`Process list needs the resource monitor`}</ProcessNotice>;
    case "needs-scope":
      return <ProcessNotice>{gt`Process list needs diagnostics access`}</ProcessNotice>;
    case "error":
      return <ProcessNotice>{processes.message}</ProcessNotice>;
    case "loading":
      return (
        <Section>
          <div className="grid grid-cols-2 gap-3">
            <TopColumn title={gt`Top by CPU`} rows={null} />
            <TopColumn title={gt`Top by memory`} rows={null} />
          </div>
        </Section>
      );
    case "ready": {
      const scope = processes.source === "t3" ? " · T3" : "";
      const ownerOf = topOwnerSummary(processes.rows, ownerNames, m);
      return (
        <Section>
          <div className="grid grid-cols-2 gap-3">
            <TopColumn
              title={gt`Top by CPU${{ scope }}`}
              rows={topProcessesByName(processes.rows, "cpu", TOP_ROWS).map((top) => ({
                top,
                value: formatPercent(top.value),
                owner: ownerOf(top.name),
              }))}
            />
            <TopColumn
              title={gt`Top by memory${{ scope }}`}
              rows={topProcessesByName(processes.rows, "rss", TOP_ROWS).map((top) => ({
                top,
                value: formatProcessMemory(top.value),
                owner: ownerOf(top.name),
              }))}
            />
          </div>
        </Section>
      );
    }
  }
}

type CardProcessRows = Extract<MachineProcessList, { status: "ready" }>["rows"];

function topOwnerSummary(
  rows: CardProcessRows,
  names: OwnerNames | undefined,
  m: MessageResolver,
): (name: string) => string | null {
  if (names === undefined || !rows.some((row) => row.owner !== undefined)) return () => null;
  const ownersByName = new Map<string, Array<ProcessOwner | undefined>>();
  for (const row of rows) {
    const owners = ownersByName.get(row.name);
    if (owners) owners.push(row.owner);
    else ownersByName.set(row.name, [row.owner]);
  }
  return (name) => ownersSummary(ownersByName.get(name) ?? [], names, m);
}

function ProcessNotice({ children }: { readonly children: ReactNode }) {
  return <div className="px-3 py-2.5 text-muted-foreground">{children}</div>;
}

const SKELETON_WIDTHS = ["85%", "70%", "78%"] as const;

function TopColumn({
  title,
  rows,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<{
    readonly top: TopProcess;
    readonly value: string;
    readonly owner?: string | null;
  }> | null;
}) {
  return (
    <div className="min-w-0">
      <SectionTitle title={title} className="mb-1" />
      {rows === null ? (
        <div className="mt-1 flex flex-col gap-1.75">
          {SKELETON_WIDTHS.map((width) => (
            <Skeleton key={width} className="h-2.5" style={{ width }} />
          ))}
        </div>
      ) : (
        rows.map(({ top, value, owner }) => (
          <div key={top.name} className="py-0.5">
            <div className="flex items-baseline gap-1.5">
              <span className="min-w-0 flex-1 truncate">
                {top.count > 1 ? `${top.name} ×${top.count}` : top.name}
              </span>
              <bdi dir="ltr" className="tabular-nums">
                {value}
              </bdi>
            </div>
            {owner ? <div className="truncate text-2xs text-muted-foreground">{owner}</div> : null}
          </div>
        ))
      )}
    </div>
  );
}

function TotalsSkeleton() {
  const gt = useGT();

  return (
    <div className="divide-y divide-border">
      <Section>
        <SectionTitle title="CPU" />
        <Skeleton className="h-3.5" />
      </Section>
      <Section>
        <SectionTitle title={gt`Memory`} />
        <Skeleton className="h-1.5" shape="pill" />
      </Section>
    </div>
  );
}
