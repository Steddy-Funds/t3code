import type {
  HostPressure,
  LinkedMachineStatus,
  MachineThresholds,
  MachineVerdict,
  MachineVerdictReason,
  MachineVerdictRule,
} from "@t3tools/contracts";

import type { HostTotals } from "./hostTotals.ts";

export type VerdictPressure = Pick<HostPressure, "cpu" | "memory">;

export interface VerdictState {
  readonly verdict: MachineVerdict;
  /** When the current verdict began. */
  readonly since: number;
  readonly reason: MachineVerdictReason | null;
  /** When each rule (per device for GPU rules) began to sit at or above its threshold. */
  readonly overSince: Readonly<Record<string, number>>;
  /** While stressed: when every rule fell below its exit level. */
  readonly clearSince: number | null;
}

export function initialVerdictState(now: number): VerdictState {
  return { verdict: "unknown", since: now, reason: null, overSince: {}, clearSince: null };
}

interface RuleReading {
  /** The rule, or `rule:deviceId` for a per-device GPU rule. */
  readonly key: string;
  readonly rule: MachineVerdictRule;
  /** In the rule's unit: load per core, percent, or the macOS pressure level. */
  readonly value: number;
  readonly threshold: number;
  readonly enterHoldMs: number;
  readonly deviceId?: string;
  readonly deviceName?: string;
}

const CRITICAL_PRESSURE_LEVEL = 4;
const PRESSURE_LEVEL = { normal: 1, warn: 2, critical: CRITICAL_PRESSURE_LEVEL } as const;

function readRules(totals: HostTotals, th: MachineThresholds): ReadonlyArray<RuleReading> {
  const rules: Array<RuleReading> = [];
  if (totals.platform === "win32") {
    if (totals.cpuUtilization !== null) {
      rules.push({
        key: "cpu",
        rule: "cpu",
        value: totals.cpuUtilization * 100,
        threshold: th.windowsCpuPercent,
        enterHoldMs: th.windowsCpuHoldMs,
      });
    }
  } else if (totals.load !== null && totals.cpuCount > 0) {
    rules.push({
      key: "load",
      rule: "load",
      value: totals.load.five / totals.cpuCount,
      threshold: th.loadPerCore,
      enterHoldMs: th.enterHoldMs,
    });
  }
  // macOS counts compressed and cached memory as used, so only the pressure level speaks for RAM.
  if (totals.platform === "darwin") {
    if (totals.memoryPressure !== null) {
      rules.push({
        key: "memoryPressure",
        rule: "memoryPressure",
        value: PRESSURE_LEVEL[totals.memoryPressure],
        threshold: CRITICAL_PRESSURE_LEVEL,
        enterHoldMs: th.enterHoldMs,
      });
    }
  } else if (totals.memoryTotalBytes > 0) {
    rules.push({
      key: "memory",
      rule: "memory",
      value:
        ((totals.memoryTotalBytes - totals.memoryAvailableBytes) / totals.memoryTotalBytes) * 100,
      threshold: th.memoryUsedPercent,
      enterHoldMs: th.enterHoldMs,
    });
  }
  // A suspended GPU is not measured; with no monitor `gpus` is absent and these rules skip.
  for (const gpu of totals.gpus ?? []) {
    if (gpu.status !== "active") continue;
    const device = { deviceId: gpu.id, deviceName: gpu.name };
    // Integrated GPUs share system RAM, which the memory rule already covers.
    if (gpu.vendor === "nvidia" && gpu.vramUsedPercent !== null) {
      rules.push({
        key: `gpuVram:${gpu.id}`,
        rule: "gpuVram",
        value: gpu.vramUsedPercent,
        threshold: th.gpuVramUsedPercent,
        enterHoldMs: th.enterHoldMs,
        ...device,
      });
    }
    if (gpu.utilPercent !== null) {
      rules.push({
        key: `gpuUtil:${gpu.id}`,
        rule: "gpuUtil",
        value: gpu.utilPercent,
        threshold: th.gpuUtilPercent,
        enterHoldMs: th.gpuUtilHoldMs,
        ...device,
      });
    }
  }
  return rules;
}

function toReason(reading: RuleReading, heldForMs: number): MachineVerdictReason {
  return {
    rule: reading.rule,
    value: reading.value,
    threshold: reading.threshold,
    heldForMs: Math.max(0, Math.round(heldForMs)),
    ...(reading.deviceId === undefined
      ? {}
      : { deviceId: reading.deviceId, deviceName: reading.deviceName ?? reading.deviceId }),
  };
}

function worst(readings: ReadonlyArray<RuleReading>): RuleReading | undefined {
  let pick: RuleReading | undefined;
  for (const reading of readings) {
    if (pick === undefined || reading.value / reading.threshold > pick.value / pick.threshold) {
      pick = reading;
    }
  }
  return pick;
}

/**
 * Severe host pressure counts as crossing the CPU and memory rules even under their thresholds.
 * The reading's threshold drops to its value, so the reason pause policy reads still says how far
 * to bring it down. Pressure never hides a threshold: hosts that cannot grade it report "none".
 */
function applyPressure(
  readings: ReadonlyArray<RuleReading>,
  pressure: VerdictPressure | undefined,
): ReadonlyArray<RuleReading> {
  if (pressure === undefined) return readings;
  return readings.map((reading) => {
    const severe =
      reading.rule === "load" || reading.rule === "cpu"
        ? pressure.cpu === "severe"
        : reading.rule === "memory" || reading.rule === "memoryPressure"
          ? pressure.memory === "severe"
          : false;
    return severe && reading.value > 0 && reading.value < reading.threshold
      ? { ...reading, threshold: reading.value }
      : reading;
  });
}

/**
 * One step of the locked verdict: enter stressed after a rule holds at its threshold for its
 * hold, leave only after every rule stays below `exitFactor` × its threshold for `exitHoldMs`.
 */
export function stepVerdict(
  prev: VerdictState,
  totals: HostTotals | null,
  th: MachineThresholds,
  now: number,
  pressure?: VerdictPressure,
): VerdictState {
  const readings = applyPressure(totals === null ? [] : readRules(totals, th), pressure);
  if (readings.length === 0) {
    return prev.verdict === "unknown" ? prev : initialVerdictState(now);
  }

  const above = (reading: RuleReading, factor: number) =>
    reading.value >= reading.threshold * factor;
  const overSince: Record<string, number> = {};
  for (const reading of readings) {
    if (above(reading, 1)) {
      overSince[reading.key] = prev.overSince[reading.key] ?? now;
    }
  }
  const heldFor = (reading: RuleReading) => now - (overSince[reading.key] ?? now);

  if (prev.verdict !== "stressed") {
    const entering = worst(
      readings.filter(
        (reading) =>
          overSince[reading.key] !== undefined && heldFor(reading) >= reading.enterHoldMs,
      ),
    );
    if (entering === undefined) {
      return {
        verdict: "ok",
        since: prev.verdict === "ok" ? prev.since : now,
        reason: null,
        overSince,
        clearSince: null,
      };
    }
    return {
      verdict: "stressed",
      since: now,
      reason: toReason(entering, heldFor(entering)),
      overSince,
      clearSince: null,
    };
  }

  const aboveExit = readings.filter((reading) => above(reading, th.exitFactor));
  if (aboveExit.length > 0) {
    // Keep the current rule while it still holds, so the reason does not flip between rules.
    const current =
      aboveExit.find(
        (reading) =>
          reading.rule === prev.reason?.rule && reading.deviceId === prev.reason?.deviceId,
      ) ?? worst(aboveExit)!;
    return {
      verdict: "stressed",
      since: prev.since,
      reason: toReason(current, now - (overSince[current.key] ?? prev.since)),
      overSince,
      clearSince: null,
    };
  }

  const clearSince = prev.clearSince ?? now;
  if (now - clearSince >= th.exitHoldMs) {
    return { verdict: "ok", since: now, reason: null, overSince, clearSince: null };
  }
  return { ...prev, overSince, clearSince };
}

const IDLE_BELOW = 0.5;

/** Room for more work. A machine that is "ok" may still have several times as much as its cores do. */
export function isIdle({ verdict, totals }: Pick<LinkedMachineStatus, "verdict" | "totals">) {
  if (verdict !== "ok" || totals === null) return false;
  const { load, cpuCount, cpuUtilization } = totals;
  // Windows has no load average.
  return (load && cpuCount > 0 ? load.five / cpuCount : (cpuUtilization ?? 1)) < IDLE_BELOW;
}

/** True when a client should hear about the step: the verdict or the reason's rule changed. */
export function verdictChanged(prev: VerdictState, next: VerdictState): boolean {
  return (
    prev.verdict !== next.verdict ||
    prev.reason?.rule !== next.reason?.rule ||
    prev.reason?.deviceId !== next.reason?.deviceId
  );
}
