// oxlint-disable effecttsgo/node-builtin-import -- Exit proof reads the process table directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { ComputeOutOfMemory, ComputeSample } from "@t3tools/contracts";

import { LEAST } from "../Limits.ts";
import { attachmentsDirectory } from "../workspace/Attach.ts";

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

/** An account a sandbox runs jobs as, apart from the supervisor that watches them. */
export interface JobAccount {
  readonly name: string;
  readonly uid: number;
  readonly gid: number;
  /** Docker's, where jobs may use it. Whoever is in it can become root. */
  readonly docker?: number;
  readonly home: string;
  /** Where its jobs look for programs. Root never does: a job may be able to write there. */
  readonly path: string;
  /**
   * Holds what its jobs see as `/tmp`, `/var/tmp`, `/dev/shm` and the folder of attached files. Null
   * leaves them those of the whole sandbox.
   */
  readonly temporary: string | null;
}

type Command = [string, ...string[]];

const CONTROL_GROUPS = "/sys/fs/cgroup";
export const JOB_GROUPS = `${CONTROL_GROUPS}/t3-compute`;
/** What the worker keeps, and the threads' temporary files. Either can be a link to their disk. */
export const STATE = "/var/lib/t3-compute";
export const TEMPORARY = "/var/lib/t3-tmp";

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

const divide = async (path: string) => {
  const control = `${path}/cgroup.subtree_control`;
  await NodeFSP.writeFile(control, "+memory");
  // A kernel without it shares the cores between processes, not accounts.
  await NodeFSP.writeFile(control, "+cpu").catch(() => undefined);
};

/**
 * Prepares the parent of all accounts' groups. Its limit holds as long as the worker runs, so it comes from
 * the total: what is free right now depends on what the provider happens to do. Half is for jobs
 * even in the smallest sandbox.
 */
export async function prepareJobGroups(ownMemoryBytes: number) {
  const total = NodeOS.totalmem();
  const forJobs = Math.max(total - ownMemoryBytes, total / 2);
  await divide(CONTROL_GROUPS);
  await NodeFSP.mkdir(JOB_GROUPS);
  await divide(JOB_GROUPS);
  await NodeFSP.writeFile(`${JOB_GROUPS}/memory.max`, String(Math.floor(forJobs)));
}

/**
 * The parent of one account's job groups. All have the same weight, so those that are busy at once
 * get equal parts of the CPU however many processes they run, and one alone gets all of it. The
 * files that others read don't push what a thread counts for out of memory.
 */
export async function prepareAccountGroup(account: string) {
  const path = NodePath.join(JOB_GROUPS, account);
  await NodeFSP.mkdir(path, { recursive: true });
  await divide(path);
  await NodeFSP.writeFile(`${path}/memory.low`, String(LEAST.memoryBytes));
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

export async function makeJobGroup(
  account: string,
  name: string,
  memoryBytes: number,
): Promise<JobGroup> {
  const path = NodePath.join(JOB_GROUPS, account, name);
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

/** Shell for root. The image of Docker's sandboxes has no `mount`, but it has Python. */
export const MOUNTS = `bind() { mount --bind "$1" "$2"; }
tmpfs() { mount -t tmpfs -o nosuid,nodev t3-shm "$1"; }
if ! command -v mount > /dev/null; then
  call() {
    python3 -I -c 'import ctypes, sys
source, target, kind, flags = (arg.encode() for arg in sys.argv[1:])
sys.exit(ctypes.CDLL(None).mount(source, target, kind, ctypes.c_ulong(int(flags)), None) != 0)' "$@"
  }
  bind() { call "$1" "$2" none 4096; }
  tmpfs() { call t3-shm "$1" tmpfs 6; }
fi
`;
const OWN_TEMPORARY = `${MOUNTS}set -e
bind "$0/tmp" /tmp
bind "$0/var" /var/tmp
bind "$0/shm" /dev/shm
bind "$0/attachments" ${attachmentsDirectory}
exec "$@"`;

/** Starts a command as the job account, for good: no groups but Docker's, and no way to gain privileges. */
export const asAccount = (
  { uid, gid, docker, temporary }: JobAccount,
  command: Readonly<Command>,
): Command => [
  ...(temporary
    ? (["unshare", "--mount", "sh", "-c", OWN_TEMPORARY, temporary] as const)
    : ([] as const)),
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
  const nobody = { name: "nobody", uid: 65534, gid: 65534, home: "/", path, temporary: null };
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
      // An install can use up the number of files before the space. Some disks have no such number.
      diskBytes: Math.min(
        diskBytes,
        disk.bavail * disk.bsize,
        disk.files > 0 ? Math.floor((diskBytes * disk.ffree) / disk.files) : Infinity,
      ),
    },
  };
}
