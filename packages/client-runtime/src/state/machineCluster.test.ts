import type { MachineHistory, NodePowerStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  CLUSTER_POINTS,
  type ClusterReading,
  type ClusterSource,
  foldCluster,
  sleepingWorkers,
} from "./machineCluster.ts";

const GIB = 1024 ** 3;
const NOW = 1_000_000;

const reading = (
  cores: number,
  cpu: number | null,
  gib: number,
  usedGib: number,
  overrides: Partial<ClusterReading> = {},
): ClusterReading => ({
  receivedAtMs: NOW,
  sampleAgeMs: 0,
  totals: {
    cpuUtilization: cpu,
    cpuCount: cores,
    memoryTotalBytes: gib * GIB,
    memoryAvailableBytes: (gib - usedGib) * GIB,
  },
  ...overrides,
});

const source = (
  id: string,
  read: ClusterReading | null,
  overrides: Partial<ClusterSource> = {},
): ClusterSource => ({
  id,
  label: id,
  state: "reachable",
  sharesHostId: null,
  reading: read,
  ...overrides,
});

const history = (
  cpu: ReadonlyArray<number>,
  overrides: Partial<MachineHistory> = {},
): MachineHistory => ({
  stepMs: 5_000,
  count: cpu.length,
  endAgeMs: 0,
  cpu,
  perCore: [],
  cores: 0,
  memoryUsed: cpu,
  swapUsed: [],
  load1: [],
  gpus: [],
  ...overrides,
});

const newest = (line: Float32Array, count: number) => Array.from(line.slice(-count), Math.round);
const measured = (line: Float32Array) => line.filter((value) => !Number.isNaN(value)).length;

describe("foldCluster", () => {
  it("weighs by cores and bytes, and counts a machine once over all its routes", () => {
    const big = reading(96, 0.5, 384, 96);
    const { total } = foldCluster(null, [
      source("big", null),
      source("big", big),
      source("big", big),
      source("small", reading(4, 1, 16, 16)),
    ]);
    // An average of percentages would say 75% and 62.5%.
    expect(total.cpu).toEqual({ used: 52, total: 100 });
    expect(total.memory).toEqual({ used: 112 * GIB, total: 400 * GIB });
    expect(total.missing).toEqual({ unreachable: 0, asleep: 0, unmeasured: 0 });
  });

  it("leaves out and counts what it cannot measure, a listed sleeping worker once", () => {
    const hub: NodePowerStatus = {
      nodes: [
        { slot: "aws-w1", state: "awake", held: false },
        { slot: "aws-w2", state: "asleep", held: false },
        { slot: "aws-w3", state: "asleep", held: false },
      ],
      capUsd: 1,
      spentUsd: 0,
      capped: false,
    };
    const machines = [
      { id: "env-1", label: "aws-w1" },
      { id: "env-2", label: "AWS-W2" },
    ];
    const { total } = foldCluster(null, [
      source("env-1", reading(8, 0.25, 32, 8)),
      source("env-2", null, { state: "unreachable" }),
      source("laptop", null, { state: "unreachable" }),
      source("starting", reading(16, null, 64, 32)),
      // Two hubs may name the same worker.
      ...sleepingWorkers([hub, hub, { error: "stale" }], machines),
    ]);
    expect(total.missing).toEqual({ unreachable: 1, asleep: 2, unmeasured: 1 });
    expect(total.reporting).toBe(1);
    expect(total.cpu).toEqual({ used: 2, total: 8 });
    expect(total.memory).toEqual({ used: 40 * GIB, total: 96 * GIB });
  });

  it("gives the cores of the machines it counted, in order, and none for the others", () => {
    const cores = (perCore: ReadonlyArray<number>) =>
      reading(perCore.length, 0.5, 32, 8, { perCore });
    const first = foldCluster(null, [
      source("b", null, { state: "unreachable" }),
      source("b", cores([10, 90])),
      source("a", cores([50])),
      source("starting", { ...cores([70]), totals: null }),
      source("away", null, { state: "unreachable" }),
      source("totals only", reading(4, 0.5, 32, 8)),
      source("docker", cores([1, 2, 3]), { sharesHostId: "a" }),
    ]);
    expect(first.machines.map(({ id, perCore }) => [id, perCore])).toEqual([
      ["b", [10, 90]],
      ["a", [50]],
      // Its average, on as many cores as the total counts.
      ["totals only", [50, 50, 50, 50]],
    ]);
    // A stream that reopens keeps its cores as it keeps its place in the sums.
    const reopened = foldCluster(first, [source("a", null)]);
    expect(reopened.total.cpu).toEqual({ used: 0.5, total: 1 });
    expect(reopened.machines[0]?.perCore).toBe(first.machines[1]?.perCore);
  });

  it("has no total, not a zero, while nothing is reachable", () => {
    const { total } = foldCluster(null, [source("a", null, { state: "unreachable" })]);
    expect(total).toMatchObject({ cpu: null, memory: null, missing: { unreachable: 1 } });
    expect(measured(total.history.cpu)).toBe(0);
  });

  it("adds a cloud sandbox that a listed machine manages, and nothing for one on its hardware", () => {
    const host = source("host", reading(8, 0.5, 32, 16, { history: history([500, 500, 500]) }));
    // Both carry the listed machine's id; only sharing its hardware makes them one.
    const sandbox = reading(2, 1, 4, 4);
    const { total } = foldCluster(null, [host, source("host/boat-1", sandbox)]);
    expect(total.cpu).toEqual({ used: 6, total: 10 });
    expect(total.memory).toEqual({ used: 20 * GIB, total: 36 * GIB });
    expect(total.reporting).toBe(2);
    // Without a history it counts now, not in the past.
    expect(newest(total.history.cpu, 3)).toEqual([50, 50, 60]);

    const shared = source("host/docker-1", sandbox, { sharesHostId: "host" });
    expect(foldCluster(null, [host, shared]).total).toEqual({
      ...foldCluster(null, [host]).total,
      sharesHost: true,
    });
  });

  it("aligns histories by time, over the machines measured at each point", () => {
    const { total } = foldCluster(null, [
      source("a", reading(30, 0.1, 30, 3, { history: history([100, 100, -1, 100, 100]) })),
      // Joined ten seconds ago, on another clock and step.
      source(
        "b",
        reading(10, 0.9, 10, 9, {
          sampleAgeMs: 1_000,
          history: history([900], { stepMs: 2_000, endAgeMs: 11_000 }),
        }),
      ),
    ]);
    expect(total.history.cpu).toHaveLength(CLUSTER_POINTS);
    expect(total.history.endAtMs).toBe(NOW);
    // Third point: a has a gap, so it says what b alone measured.
    expect(newest(total.history.cpu, 5)).toEqual([10, 10, 90, 30, 30]);
    expect(newest(total.history.memory, 5)).toEqual([10, 10, 90, 30, 30]);
    expect(measured(total.history.cpu)).toBe(5);
  });

  it("stops counting a machine that has gone quiet, as the line does", () => {
    const quiet = source("quiet", reading(96, 1, 384, 96, { receivedAtMs: NOW - 70_000 }));
    const { total } = foldCluster(null, [quiet, source("small", reading(4, 0, 16, 0))]);
    expect(total.cpu).toEqual({ used: 0, total: 4 });
    expect(total.missing.unmeasured).toBe(1);
  });

  it("builds the line of a stream without history, and keeps it after the machine left", () => {
    const at = (receivedAtMs: number, cpu: number) =>
      source("linked", reading(10, cpu, 10, 1, { receivedAtMs }));
    let cluster = foldCluster(null, [at(NOW, 0.2)]);
    cluster = foldCluster(cluster, [at(NOW + 5_000, 0.4)]);
    // The same snapshot again adds nothing.
    expect(foldCluster(cluster, [at(NOW + 5_000, 0.4)]).total).toEqual(cluster.total);
    expect(newest(cluster.total.history.cpu, 3)).toEqual([Number.NaN, 20, 40]);

    const other = source("other", reading(30, 0, 30, 0, { receivedAtMs: NOW + 40_000 }));
    cluster = foldCluster(cluster, [other]);
    expect(cluster.total.cpu).toEqual({ used: 0, total: 30 });
    // Its last sample stands for 20 s; then nothing was measured until the other one answered.
    expect(newest(cluster.total.history.cpu, 9)).toEqual([
      20,
      40,
      40,
      40,
      40,
      40,
      Number.NaN,
      Number.NaN,
      0,
    ]);
  });

  it("keeps a source that is read rarely in the total between its readings", () => {
    const at = (receivedAtMs: number) => [
      source("host", reading(8, 0.5, 32, 8, { receivedAtMs })),
      source("sandbox", reading(4, 1, 8, 4, { holdsMs: 90_000 })),
    ];
    const total = (elapsedMs: number) =>
      foldCluster(foldCluster(null, at(NOW)), at(NOW + elapsedMs)).total.cpu?.total;
    expect(total(60_000)).toBe(12);
    expect(total(95_000)).toBe(8);
  });
});
