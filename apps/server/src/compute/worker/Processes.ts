// oxlint-disable effecttsgo/node-builtin-import -- Exit proof reads the process table directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import type { ComputeSample } from "@t3tools/contracts";

// Inherited by every descendant, so one that leaves the process group is still found.
export const JOB_MARKER = "T3_COMPUTE_JOB";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

const read = (path: string) => NodeFSP.readFile(path, "utf8").catch(() => null);

async function linuxProcesses(marker: string, leader: number) {
  const entries = (await NodeFSP.readdir("/proc")).filter((name) => /^\d+$/.test(name));
  const found = await Promise.all(
    entries.map(async (pid) => {
      const stat = await read(`/proc/${pid}/stat`);
      if (stat === null) return null;
      const [state, , group, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state === "Z" || state === "X") return null;
      if (!leader || (Number(group) !== leader && Number(session) !== leader)) {
        const environ = await read(`/proc/${pid}/environ`);
        if (!environ?.split("\0").includes(`${JOB_MARKER}=${marker}`)) return null;
      }
      return Number(pid);
    }),
  );
  return found.filter((pid) => pid !== null);
}

/** Memory that processes hold together. A page they share counts once, unlike in a sum of RSS. */
export async function usedMemory(pids: readonly number[]) {
  const sizes = await Promise.all(
    pids.map(async (pid) => {
      const rollup = (await read(`/proc/${pid}/smaps_rollup`)) ?? "";
      return Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0) * 1024;
    }),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

async function posixProcesses(leader: number) {
  if (!leader) return [];
  const { stdout } = await exec("ps", ["-axo", "pid=,pgid=,stat="], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return lines(stdout).flatMap((line) => {
    const [pid, group, state] = line.trim().split(/\s+/);
    return Number(group) === leader && !state?.startsWith("Z") ? [Number(pid)] : [];
  });
}

/**
 * Every live process a job started. Rejects when the process table can't be read. `leader` is 0
 * until the job has a process: group 0 holds the kernel's threads, never a job's.
 */
export const jobProcesses = (platform: NodeJS.Platform, marker: string, leader: number) =>
  platform === "linux" ? linuxProcesses(marker, leader) : posixProcesses(leader);

export function signalProcess(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

/** The account a sandbox runs jobs as, apart from the supervisor that watches them. */
export interface JobAccount {
  readonly uid: number;
  readonly gid: number;
  readonly home: string;
}

type Command = [string, ...string[]];

/** Starts a command as the job account, for good: no groups, and no way to gain privileges. */
export const asAccount = ({ uid, gid }: JobAccount, command: Command): Command => [
  "setpriv",
  `--reuid=${uid}`,
  `--regid=${gid}`,
  "--clear-groups",
  "--no-new-privs",
  "--",
  ...command,
];

let nextCpu = 0;

/**
 * Wraps a command so the kernel holds it to its reserved cores and file size. A job that fills
 * memory faster than the supervisor looks is also what the kernel kills first, not the supervisor.
 */
export async function limited(
  command: Command,
  { cpuMillicores, diskBytes }: { cpuMillicores: number; diskBytes: number },
): Promise<Command> {
  const allowed = /^Cpus_allowed_list:\s*(\S+)/m.exec(
    await NodeFSP.readFile("/proc/self/status", "utf8"),
  )?.[1];
  const cpus = (allowed ?? "0").split(",").flatMap((range) => {
    const [first = 0, last = first] = range.split("-").map(Number);
    return Array.from({ length: last - first + 1 }, (_, index) => first + index);
  });
  const count = Math.min(cpus.length, Math.ceil(cpuMillicores / 1000));
  const picked = Array.from({ length: count }, (_, index) => cpus[(nextCpu + index) % cpus.length]);
  nextCpu = (nextCpu + count) % cpus.length;
  const cores = ["taskset", "-c", picked.join(",")];
  return [
    "choom",
    "-n",
    "1000",
    "--",
    ...cores,
    "prlimit",
    `--fsize=${diskBytes}`,
    "--",
    ...command,
  ];
}

export async function takeSample(path: string, now: number): Promise<ComputeSample> {
  const disk = await NodeFSP.statfs(path);
  const cpu = NodeOS.availableParallelism() * 1000;
  const memory = NodeOS.totalmem();
  const diskBytes = disk.blocks * disk.bsize;
  return {
    sampledAtMs: now,
    receivedAtMs: now,
    total: { cpuMillicores: cpu, memoryBytes: memory, diskBytes },
    available: {
      cpuMillicores: Math.max(0, Math.floor(cpu - (NodeOS.loadavg()[0] ?? 0) * 1000)),
      memoryBytes: Math.min(memory, NodeOS.freemem()),
      diskBytes: Math.min(diskBytes, disk.bavail * disk.bsize),
    },
  };
}
