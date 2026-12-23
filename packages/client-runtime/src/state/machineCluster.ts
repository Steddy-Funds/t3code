import type {
  MachineHistory,
  MachineStatusSnapshot,
  MachineTotalsSummary,
  NodePowerStatus,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { decodeMachineHistory } from "./machineHistory.ts";

/** How far back the cluster's line reaches; a stream that should fill it asks for this much. */
export const CLUSTER_HISTORY_MS = 300_000;
const STEP_MS = 5_000;
export const CLUSTER_POINTS = CLUSTER_HISTORY_MS / STEP_MS;
// Clients sample every 5 s; a slow link may miss a few reads before the machine counts as gone.
const SAMPLE_HOLDS_MS = 20_000;

/** One measurement, live or with the history before it. */
export interface ClusterReading {
  readonly receivedAtMs: number;
  readonly sampleAgeMs: number;
  readonly totals: Pick<
    MachineTotalsSummary,
    "cpuUtilization" | "cpuCount" | "memoryTotalBytes" | "memoryAvailableBytes"
  > | null;
  readonly stressed?: boolean;
  /** How long it counts, for what is read less often than the machines. */
  readonly holdsMs?: number;
  /** Percent of each logical core; absent where only the total is known. */
  readonly perCore?: ReadonlyArray<number> | undefined;
  readonly history?: MachineHistory | undefined;
}

export interface ClusterSource {
  /** Names the hardware: sources with one id are routes to one machine and count once. */
  readonly id: string;
  readonly label: string;
  readonly state: "reachable" | "unreachable" | "asleep";
  /**
   * The machine whose cores and memory a sandbox runs on, so its numbers are that machine's and add
   * nothing. Null for hardware of its own, whichever machine manages it.
   */
  readonly sharesHostId: string | null;
  /** The newest reading; null until the first one, and while its stream is being reopened. */
  readonly reading: ClusterReading | null;
}

export interface ClusterPool {
  readonly used: number;
  readonly total: number;
}

/** One machine of the sums. */
export interface ClusterMachine extends Pick<Sample, "cpu" | "memory" | "perCore"> {
  readonly id: string;
  readonly label: string;
  readonly stressed: boolean;
  /** Its last five minutes, oldest first, as far as they are known. */
  readonly samples: ReadonlyArray<Pick<Sample, "atMs" | "untilMs" | "perCore">>;
}

export interface ClusterTotal {
  /** Cores, now; null while no machine measures them. */
  readonly cpu: ClusterPool | null;
  /** Bytes, now. */
  readonly memory: ClusterPool | null;
  /** A sandbox adds nothing here because it runs on a machine's own hardware. */
  readonly sharesHost: boolean;
  /** Machines in the sums, of these and the `missing` ones together. */
  readonly reporting: number;
  /** Nothing is measured yet, and an answer is still on its way. */
  readonly pending: boolean;
  readonly missing: {
    readonly unreachable: number;
    readonly asleep: number;
    /** Reachable, without a CPU or memory reading. */
    readonly unmeasured: number;
  };
  /**
   * The last five minutes in percent, oldest first; NaN where nothing was measured. Each point is
   * what the machines measured at that moment used of what those same machines have, so a machine
   * that joins or leaves changes both sides.
   */
  readonly history: {
    readonly stepMs: number;
    readonly endAtMs: number;
    readonly cpu: Float32Array;
    readonly memory: Float32Array;
  };
}

interface Sample {
  readonly atMs: number;
  /** Past this it is too old to stand for the present. */
  readonly untilMs: number;
  readonly cpu: ClusterPool | null;
  readonly memory: ClusterPool | null;
  /** Percent of each logical core; a machine that reports only its average has it on each. */
  readonly perCore: ReadonlyArray<number>;
}

interface SampleLog {
  /** The history already folded in: a shared stream repeats it on every snapshot. */
  readonly history: MachineHistory | undefined;
  /** Oldest first, on this client's clock. */
  readonly samples: ReadonlyArray<Sample>;
  readonly stressed: boolean;
}

const NO_CORES: ReadonlyArray<number> = [];

export interface Cluster {
  readonly total: ClusterTotal;
  /** The machines in the sums, in the order of the sources. */
  readonly machines: ReadonlyArray<ClusterMachine>;
  /** When the newest reading arrived, so the sums need no clock of their own. */
  readonly nowMs: number;
  /** By hardware id. A machine that left stays until its samples age out of the line. */
  readonly logs: ReadonlyMap<string, SampleLog>;
}

const pool = (share: number | null, total: number): ClusterPool | null =>
  share === null || Number.isNaN(share) || total <= 0 ? null : { used: share * total, total };

function coresOf({ totals, perCore }: ClusterReading): ReadonlyArray<number> {
  if (perCore !== undefined && perCore.length > 0) return perCore;
  if (totals === null || totals.cpuUtilization === null) return NO_CORES;
  const cores = Math.max(1, Math.round(totals.cpuCount));
  return Array.from({ length: cores }, () => totals.cpuUtilization! * 100);
}

function recordReading(log: SampleLog | undefined, reading: ClusterReading): SampleLog {
  const { totals, history, holdsMs = SAMPLE_HOLDS_MS } = reading;
  let samples = log?.samples ?? [];
  if (totals === null) return log ?? { history: undefined, samples, stressed: false };
  if (history !== undefined && history !== log?.history) {
    const { cpu, memoryUsed, perCore, stepMs, endAtMs } = decodeMachineHistory(
      history,
      reading.receivedAtMs,
    );
    const seeded = Array.from(cpu, (percent, index): Sample => {
      const atMs = endAtMs - (cpu.length - 1 - index) * stepMs;
      return {
        atMs,
        untilMs: atMs + holdsMs,
        cpu: pool(percent / 100, totals.cpuCount),
        memory: pool(memoryUsed[index]! / 100, totals.memoryTotalBytes),
        perCore: perCore.map((core) => core[index]!),
      };
    });
    const startMs = seeded[0]?.atMs ?? Infinity;
    samples = [...samples.filter((sample) => sample.atMs < startMs), ...seeded];
  }
  const atMs = reading.receivedAtMs - reading.sampleAgeMs;
  const { cpuUtilization, cpuCount, memoryTotalBytes, memoryAvailableBytes } = totals;
  samples = [
    // The history ends with this same sample, rounded.
    ...samples.filter((sample) => sample.atMs < atMs),
    {
      atMs,
      untilMs: atMs + holdsMs,
      cpu: pool(cpuUtilization, cpuCount),
      memory: pool(Math.max(0, 1 - memoryAvailableBytes / memoryTotalBytes), memoryTotalBytes),
      perCore: coresOf(reading),
    },
  ];
  return { history: history ?? log?.history, samples, stressed: reading.stressed ?? false };
}

/** The newest sample at each of the ascending times; undefined once it is too old to stand for one. */
function samplesAt(samples: ReadonlyArray<Sample>, times: ReadonlyArray<number>) {
  let next = 0;
  return times.map((atMs) => {
    while (next < samples.length && samples[next]!.atMs <= atMs) next += 1;
    const newest = samples[next - 1];
    return newest !== undefined && atMs <= newest.untilMs ? newest : undefined;
  });
}

function sumPools(pools: ReadonlyArray<ClusterPool | null | undefined>): ClusterPool | null {
  let used = 0;
  let total = 0;
  for (const each of pools) {
    if (!each) continue;
    used += each.used;
    total += each.total;
  }
  return total === 0 ? null : { used, total };
}

const percentOf = (sum: ClusterPool | null) =>
  sum === null ? Number.NaN : (sum.used / sum.total) * 100;

/** The route that says most about a machine: one with a reading, then any that reaches it. */
const routeRank = ({ state, reading }: ClusterSource) =>
  state === "reachable" ? (reading === null ? 1 : 0) : state === "asleep" ? 2 : 3;

/**
 * CPU and memory over every machine, now and for the last five minutes. Machines sample at their
 * own steps, so samples are aligned by time; sums weigh by cores and bytes. `previous` carries the
 * samples of streams that send no history.
 */
export function foldCluster(
  previous: Cluster | null,
  sources: ReadonlyArray<ClusterSource>,
): Cluster {
  const machines = new Map<string, ClusterSource>();
  for (const source of sources) {
    if (source.sharesHostId !== null) continue;
    const known = machines.get(source.id);
    if (known === undefined || routeRank(source) < routeRank(known))
      machines.set(source.id, source);
  }

  let nowMs = previous?.nowMs ?? 0;
  const recorded = new Map(previous?.logs);
  for (const { id, state, reading } of machines.values()) {
    if (state !== "reachable" || reading === null) continue;
    nowMs = Math.max(nowMs, reading.receivedAtMs);
    recorded.set(id, recordReading(recorded.get(id), reading));
  }
  const oldestMs = nowMs - CLUSTER_HISTORY_MS - SAMPLE_HOLDS_MS;
  const logs = new Map<string, SampleLog>();
  for (const [id, log] of recorded) {
    const samples = log.samples.filter((sample) => sample.atMs >= oldestMs);
    if (samples.length > 0) logs.set(id, { ...log, samples });
  }

  const missing = { unreachable: 0, asleep: 0, unmeasured: 0 };
  const current: Sample[] = [];
  const measured: ClusterMachine[] = [];
  let reporting = 0;
  let waiting = false;
  for (const { id, label, state, reading } of machines.values()) {
    if (state !== "reachable") {
      missing[state] += 1;
      continue;
    }
    const samples = logs.get(id)?.samples ?? [];
    // A stream that reopens or goes quiet keeps its last sample as long as the line does.
    const sample =
      reading !== null && reading.totals === null ? undefined : samplesAt(samples, [nowMs])[0];
    waiting ||= reading === null;
    if (sample !== undefined) current.push(sample);
    if (sample?.cpu || sample?.memory) {
      const { cpu, memory, perCore } = sample;
      const stressed = logs.get(id)?.stressed ?? false;
      measured.push({ id, label, stressed, cpu, memory, perCore, samples });
    }
    if (sample?.cpu && sample.memory) reporting += 1;
    else missing.unmeasured += 1;
  }
  const cpu = sumPools(current.map((sample) => sample.cpu));
  const memory = sumPools(current.map((sample) => sample.memory));

  // Fixed five-second marks, so a drawn point keeps its samples as time moves on.
  const endAtMs = Math.ceil(nowMs / STEP_MS) * STEP_MS;
  const times = Array.from(
    { length: CLUSTER_POINTS },
    (_, index) => endAtMs - (CLUSTER_POINTS - 1 - index) * STEP_MS,
  );
  const aligned = [...logs.values()].map((log) => samplesAt(log.samples, times));
  const line = (read: (sample: Sample | undefined) => ClusterPool | null | undefined) =>
    Float32Array.from(times, (_, index) =>
      percentOf(sumPools(aligned.map((samples) => read(samples[index])))),
    );
  return {
    nowMs,
    logs,
    machines: measured,
    total: {
      cpu,
      memory,
      sharesHost: sources.some((source) => source.sharesHostId !== null),
      reporting,
      pending: waiting && cpu === null && memory === null,
      missing,
      history: {
        stepMs: STEP_MS,
        endAtMs,
        cpu: line((sample) => sample?.cpu),
        memory: line((sample) => sample?.memory),
      },
    },
  };
}

/** A machine as its status stream reports it. */
export function machineSource(
  { id, label }: { readonly id: string; readonly label: string },
  unreachable: boolean,
  result: AsyncResult.AsyncResult<MachineStatusSnapshot, unknown>,
): ClusterSource {
  return {
    id,
    label,
    state: unreachable || AsyncResult.isFailure(result) ? "unreachable" : "reachable",
    sharesHostId: null,
    reading: AsyncResult.isSuccess(result)
      ? {
          receivedAtMs: result.timestamp,
          sampleAgeMs: result.value.sampleAgeMs,
          totals: result.value.totals,
          stressed: result.value.verdict === "stressed",
          perCore: result.value.sample?.perCore,
          history: result.value.history,
        }
      : null,
  };
}

/**
 * The hubs' sleeping workers. A hub names a worker and nothing else, so one that is also a listed
 * machine is known by that name, and takes the machine's id to be counted once.
 */
export function sleepingWorkers(
  hubs: ReadonlyArray<NodePowerStatus>,
  machines: ReadonlyArray<{ readonly id: string; readonly label: string }>,
): ReadonlyArray<ClusterSource> {
  return hubs.flatMap((status) => {
    if (!("nodes" in status)) return [];
    return status.nodes
      .filter((node) => node.state === "asleep")
      .map(({ slot }): ClusterSource => ({
        id: machines.find(({ label }) => label.toLowerCase() === slot)?.id ?? `worker:${slot}`,
        label: slot,
        state: "asleep",
        sharesHostId: null,
        reading: null,
      }));
  });
}
