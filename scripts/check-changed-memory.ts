// oxlint-disable effecttsgo/node-builtin-import -- reads vm_stat once, synchronously, where Node has no usable number for a Mac
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";

export const GiB = 1024 ** 3;

const PROCESS_GIB = 0.4;
const FOLDER_GIB: Readonly<Record<string, number>> = {
  "apps/web": 8.6,
  "apps/server": 3.8,
  "packages/client-runtime": 3.1,
  "apps/mobile": 2.9,
  "apps/mobile-nitro": 1.4,
  "infra/relay": 1,
  scripts: 0.9,
  evals: 0.7,
};
const OTHER_FOLDER_GIB = 0.5;
export const KNIP_BYTES = 5 * GiB;

const HEADROOM_GIB = 1;
const MEASURED_PEAK_GIB = { withWeb: 13.5, withoutWeb: 7.5 };

export interface CheckPart {
  readonly name: string;
  readonly paths: ReadonlyArray<string>;
}

export const parseVmStat = (output: string) => {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  const pages = ["free", "inactive", "speculative"].map((kind) =>
    Number(new RegExp(`^Pages ${kind}:\\s+(\\d+)\\.`, "m").exec(output)?.[1]),
  );
  const bytes = pages.reduce((total, count) => total + count, 0) * pageSize;
  return Number.isFinite(bytes) ? bytes : undefined;
};

const macFreeMemory = () => {
  const { stdout } = NodeChildProcess.spawnSync("/usr/bin/vm_stat", { encoding: "utf8" });
  return parseVmStat(stdout ?? "") ?? NodeOS.totalmem();
};

export const freeMemory = (platform: NodeJS.Platform) =>
  platform === "darwin" ? macFreeMemory() : process.availableMemory();

export const checkMemory = (parts: ReadonlyArray<CheckPart>) => {
  const names = parts.map((part) => part.name);
  const sum = names.reduce(
    (total, name) => total + (FOLDER_GIB[name] ?? OTHER_FOLDER_GIB),
    PROCESS_GIB,
  );
  const measured = names.includes("apps/web")
    ? MEASURED_PEAK_GIB.withWeb
    : MEASURED_PEAK_GIB.withoutWeb;
  return Math.min(sum, measured) * GiB;
};

export const splitByMemory = (
  parts: ReadonlyArray<CheckPart>,
  freeBytes: number,
): ReadonlyArray<ReadonlyArray<CheckPart>> => {
  const largestFirst = parts.toSorted((a, b) => checkMemory([b]) - checkMemory([a]));
  const batches: Array<Array<CheckPart>> = [];
  const usableBytes = freeBytes - HEADROOM_GIB * GiB;
  for (const part of largestFirst) {
    const batch = batches.find((other) => checkMemory([...other, part]) <= usableBytes);
    if (batch) batch.push(part);
    else batches.push([part]);
  }
  return batches;
};

export const formatGiB = (bytes: number) => `${(bytes / GiB).toFixed(1)} GiB`;
