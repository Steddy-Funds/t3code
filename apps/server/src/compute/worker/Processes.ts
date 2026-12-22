// oxlint-disable effecttsgo/node-builtin-import -- Exit proof reads the process table directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { ComputeOutOfMemory, ComputeSample } from "@t3tools/contracts";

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
 * The live processes of a job without a control group. Rejects when the process table can't be
 * read. One that cleared its environment and left the session is missed. `leader` is 0 until the
 * job has a process: group 0 holds the kernel's threads, never a job's.
 */
export const jobProcesses = (platform: NodeJS.Platform, marker: string, leader: number) =>
  platform === "linux" ? linuxProcesses(marker, leader) : posixProcesses(leader);

/** Skips a process that is gone, or that belongs to another user, such as one under `sudo`. */
export function signalProcess(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (!(
      error instanceof Error &&
      "code" in error &&
      /^(?:ESRCH|EPERM)$/.test(String(error.code))
    ))
      throw error;
  }
}

/** The account a sandbox runs jobs as, apart from the supervisor that watches them. */
export interface JobAccount {
  readonly uid: number;
  readonly gid: number;
  /** Docker's, where jobs may use it. Whoever is in it can become root. */
  readonly docker?: number;
  readonly home: string;
  /** Where its jobs look for programs. Root never does: a job may be able to write there. */
  readonly path: string;
}

type Command = [string, ...string[]];

const CONTROL_GROUPS = "/sys/fs/cgroup";
export const JOB_GROUPS = `${CONTROL_GROUPS}/t3-compute`;

/** A kernel control group. Only root can move a process out of it, whatever the process does. */
export interface JobGroup {
  readonly enter: (command: Command) => Command;
  readonly processes: () => Promise<number[]>;
  /** Kills every process at once, so none can fork its way out. */
  readonly kill: () => Promise<void>;
  /** Null unless the kernel ended something in it for lack of memory. */
  readonly outOfMemory: () => Promise<ComputeOutOfMemory | null>;
  readonly remove: () => Promise<void>;
}

/** Prepares the parent of all job groups. Together, jobs leave a tenth of the memory free. */
export async function prepareJobGroups() {
  const spare = NodeOS.freemem() - NodeOS.totalmem() / 10;
  await NodeFSP.writeFile(`${CONTROL_GROUPS}/cgroup.subtree_control`, "+memory");
  await NodeFSP.mkdir(JOB_GROUPS);
  await NodeFSP.writeFile(`${JOB_GROUPS}/cgroup.subtree_control`, "+memory");
  await NodeFSP.writeFile(`${JOB_GROUPS}/memory.max`, String(Math.floor(spare)));
}

/** What the kernel's log says of the job it ended. Its line names the limit and the process. */
async function killedFor(name: string) {
  const { stdout } = await exec("dmesg", [], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
  const said = stdout.split("\n").findLast((line) => line.includes(`/${name},task=`)) ?? "";
  const [, group, picked] =
    /,(?:oom_memcg=([^,]+)|global_oom),task_memcg=[^,]+,task=(.*),pid=\d+,uid=\d+$/.exec(said) ??
    [];
  if (picked === undefined) return null;
  const of =
    group === undefined
      ? ("sandbox" as const)
      : group.endsWith(`/${name}`)
        ? ("job" as const)
        : group.endsWith(`/${NodePath.basename(JOB_GROUPS)}`)
          ? ("jobs" as const)
          : undefined;
  return { of, process: picked.trim() };
}

export async function makeJobGroup(name: string, memoryBytes: number): Promise<JobGroup> {
  const path = NodePath.join(JOB_GROUPS, name);
  const set = (file: string, value: string) => NodeFSP.writeFile(`${path}/${file}`, value);
  const remove = () => NodeFSP.rmdir(path);
  await NodeFSP.mkdir(path);
  try {
    await set("memory.max", String(memoryBytes));
    await set("memory.swap.max", "0");
    await set("memory.oom.group", "1");
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    enter: (command) => [
      "sh",
      "-c",
      'echo 0 > "$0" && exec "$@"',
      `${path}/cgroup.procs`,
      ...command,
    ],
    processes: async () =>
      lines(await NodeFSP.readFile(`${path}/cgroup.procs`, "utf8")).map(Number),
    kill: () => set("cgroup.kill", "1"),
    outOfMemory: async () => {
      const events = await NodeFSP.readFile(`${path}/memory.events`, "utf8");
      if (!/^oom_kill [1-9]/m.test(events)) return null;
      const said = await killedFor(name).catch(() => null);
      // The group counts only its own limit here, so this much is known without the log.
      const of = said?.of ?? (/^oom [1-9]/m.test(events) ? "job" : undefined);
      const bytes =
        of === "jobs"
          ? Number(await read(`${JOB_GROUPS}/memory.max`))
          : of === "job"
            ? memoryBytes
            : NodeOS.totalmem();
      return {
        ...(of && bytes > 0 && { limit: { of, bytes } }),
        ...(said?.process && { process: said.process }),
      };
    },
    remove,
  };
}

/** Starts a command as the job account, for good: no groups but Docker's, and no way to gain privileges. */
export const asAccount = ({ uid, gid, docker }: JobAccount, command: Command): Command => [
  "setpriv",
  `--reuid=${uid}`,
  `--regid=${gid}`,
  docker === undefined ? "--clear-groups" : `--groups=${docker}`,
  "--no-new-privs",
  "--",
  ...command,
];

let nextCpu = 0;

/**
 * Wraps a command so the kernel holds it to its reserved cores and file size. If the sandbox still
 * runs out of memory, the kernel kills a job first, not the supervisor.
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

/** The Node on the image's own path. That path is not trusted, so root doesn't run it. */
export async function imageNode(path: string): Promise<string | undefined> {
  const nobody = { uid: 65534, gid: 65534, home: "/", path };
  const [file, ...args] = asAccount(nobody, ["env", `PATH=${path}`, "node", "--version"]);
  try {
    const { stdout } = await exec(file, args, {
      cwd: "/",
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    return /^v(\d+\.\d+\.\d+)\s*$/.exec(stdout)?.[1];
  } catch {
    return undefined;
  }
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
