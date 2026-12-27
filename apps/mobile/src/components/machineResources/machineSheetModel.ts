import {
  formatPercent,
  type MachineIndicatorView,
  topProcessesByName,
} from "@t3tools/client-runtime/state/machineFormat";
import type { MachineProcessRow } from "@t3tools/client-runtime/state/machineProcessFrames";
import {
  type BucketRule,
  type GpuDeviceSample,
  loadPauseCauseOf,
  type MachineTotalsSummary,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";

export interface MachineThread {
  readonly id: ThreadId;
  readonly title: string;
  readonly state: "queued" | "working" | "paused";
}

/** The threads at work on a machine; load-paused ones stay listed, after the rest. */
export function machineThreads(
  threads: ReadonlyArray<
    Pick<OrchestrationV2ThreadShell, "id" | "title" | "status" | "pause" | "loadPause" | "fired">
  >,
): ReadonlyArray<MachineThread> {
  const active: MachineThread[] = [];
  const paused: MachineThread[] = [];
  for (const thread of threads) {
    if (thread.fired) continue;
    const { id, title, status } = thread;
    if (loadPauseCauseOf(thread) !== undefined) paused.push({ id, title, state: "paused" });
    else if (status === "queued") active.push({ id, title, state: "queued" });
    else if (status === "preparing" || status === "starting" || status === "running")
      active.push({ id, title, state: "working" });
  }
  return [...active, ...paused];
}

export const MACHINE_GROUPS = ["stressed", "lastSeenStressed", "byLoad", "unknown"] as const;
export type MachineGroup = (typeof MACHINE_GROUPS)[number];

export function machineGroup(view: MachineIndicatorView): MachineGroup {
  if (view.unreachable)
    return view.lastSeen?.verdict === "stressed" ? "lastSeenStressed" : "unknown";
  if (view.verdict === "stressed") return "stressed";
  return view.verdict === "ok" ? "byLoad" : "unknown";
}

/** The five-minute load per core the verdict judges; null where the OS has no load average. */
export function loadPerCore(totals: MachineTotalsSummary | null): number | null {
  return totals?.load == null ? null : totals.load.five / Math.max(1, totals.cpuCount);
}

/** Groups in `MACHINE_GROUPS` order, "By load" highest first, otherwise as given. */
export function orderMachines<T extends { readonly group: MachineGroup }>(
  entries: ReadonlyArray<{ readonly machine: T; readonly load: number | null }>,
): ReadonlyArray<T> {
  const rank = (entry: { readonly machine: T }) => MACHINE_GROUPS.indexOf(entry.machine.group);
  // Tenths, so rows don't trade places on every tick's noise.
  const tenths = (load: number | null) => Math.round((load ?? -1) * 10);
  return [...entries]
    .sort(
      (a, b) =>
        rank(a) - rank(b) || (a.machine.group === "byLoad" ? tenths(b.load) - tenths(a.load) : 0),
    )
    .map((entry) => entry.machine);
}

/** Dedicated VRAM summed over active devices; null when no device reports it. */
export function vramTotal(
  gpus: ReadonlyArray<GpuDeviceSample> | undefined,
): { readonly usedBytes: number; readonly totalBytes: number } | null {
  let usedBytes = 0;
  let totalBytes = 0;
  for (const gpu of gpus ?? []) {
    if (gpu.status !== "active" || gpu.sharedMemory) continue;
    if (gpu.vramUsedBytes === null || gpu.vramTotalBytes === null) continue;
    usedBytes += gpu.vramUsedBytes;
    totalBytes += gpu.vramTotalBytes;
  }
  return totalBytes === 0 ? null : { usedBytes, totalBytes };
}

export interface ProcessTotals {
  readonly count: number;
  /** Percent of one core. */
  readonly cpu: number;
  readonly rss: number;
}

/** Sums rows by a key; rows whose key is null are left out. */
export function totalsBy<K extends string>(
  rows: ReadonlyArray<MachineProcessRow>,
  keyOf: (row: MachineProcessRow) => K | null,
): ReadonlyMap<K, ProcessTotals> {
  const totals = new Map<K, ProcessTotals>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const current = totals.get(key);
    totals.set(key, {
      count: (current?.count ?? 0) + 1,
      cpu: (current?.cpu ?? 0) + row.cpu,
      rss: (current?.rss ?? 0) + row.rss,
    });
  }
  return totals;
}

export type TopConsumer =
  | { readonly type: "thread"; readonly threadId: ThreadId; readonly percent: string }
  | { readonly type: "process"; readonly name: string; readonly percent: string };

/**
 * The busiest thread, or the busiest process where no row belongs to one. The rows are only the
 * machine's busiest, so a thread's sum is a floor and reads "≥".
 */
export function topConsumer(rows: ReadonlyArray<MachineProcessRow>): TopConsumer | null {
  let top: { readonly threadId: ThreadId; readonly cpu: number } | null = null;
  const byThread = totalsBy(rows, ({ owner }) =>
    owner?.type === "thread" || owner?.type === "claimed" ? owner.threadId : null,
  );
  for (const [threadId, { cpu }] of byThread) {
    if (top === null || cpu > top.cpu) top = { threadId, cpu };
  }
  if (top !== null)
    return { type: "thread", threadId: top.threadId, percent: `≥${formatPercent(top.cpu)}` };
  const process = topProcessesByName(rows, "cpu", 1)[0];
  if (process === undefined) return null;
  return {
    type: "process",
    name: processLabel(process),
    percent: formatPercent(process.value),
  };
}

export const processLabel = (process: { readonly name: string; readonly count: number }) =>
  process.count > 1 ? `${process.name} ×${process.count}` : process.name;

const RULE_OPS = { equals: "=", contains: "contains", glob: "matches" } as const;

/** A bucket's rules in one line, as the desktop writes them: `exe = cargo or exe = rustc`. */
export function bucketRulesText(
  rules: ReadonlyArray<BucketRule>,
  threadTitle: (threadId: ThreadId) => string | undefined,
): string {
  return rules
    .map((rule) => {
      if ("op" in rule) return `${rule.field} ${RULE_OPS[rule.op]} ${rule.value}`;
      return rule.field === "thread"
        ? `thread ${threadTitle(rule.threadId) ?? rule.threadId}`
        : `PID ${rule.pid}`;
    })
    .join(" or ");
}

const GIB = 1024 ** 3;
export const poolText = (usedBytes: number, totalBytes: number) =>
  `${Math.round(usedBytes / GIB)}/${Math.round(totalBytes / GIB)} G`;
