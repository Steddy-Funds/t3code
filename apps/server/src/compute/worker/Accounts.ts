// oxlint-disable effecttsgo/node-builtin-import -- This process runs alone in the sandbox, outside the server's services.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import type { ComputeTargetRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { ChildProcessSpawner } from "effect/process";

import { failure, homeOf } from "../Core.ts";
import { makeFileHelper } from "./FileHelper.ts";
import {
  asAccount,
  MOUNTS,
  prepareAccountGroup,
  prepareJobGroups,
  TEMPORARY,
  type JobAccount,
} from "./Processes.ts";
import type { JobHome } from "./Supervisor.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);

const MAKE = `${MOUNTS}set -eu
id "$0" > /dev/null 2>&1 ||
  useradd --create-home --home-dir "$1" --user-group --shell /bin/bash "$0"
# A thread from another T3 asks for its home on the other disk once that T3 is updated.
install -d -m 0700 -o "$0" -g "$0" "$1"
if [ -n "$2" ]; then
  at=$2
  # Root follows the paths in it, so the account can change only what the folders hold.
  install -d -m 0700 -o root -g root $at
  install -d -m 0700 -o "$0" -g "$0" $at/tmp $at/var
  mkdir -p $at/shm $at/attachments
  grep -q " $at/shm " /proc/mounts || tmpfs $at/shm
  chown "$0:$0" $at/shm
  chmod 0700 $at/shm
fi
id -u "$0"
id -g "$0"
`;

/** Makes an account if it is missing, and proves that it separates. Without it, nothing may run. */
async function prepare(
  { name, home, shared }: NonNullable<ReturnType<typeof homeOf>>,
  path: string,
  temporaries: string,
  docker?: number,
): Promise<JobAccount> {
  // Sandboxes from before threads had an account each use the image's own `/tmp`.
  const temporary = shared ? null : `${temporaries}/${name}`;
  const made = await exec("sh", ["-c", MAKE, name, home, temporary ?? ""]);
  const [uid = 0, gid = 0] = made.stdout.split("\n").map(Number);
  if (!(uid > 0) || !(gid > 0)) throw failure("denied", "permission");
  const account: JobAccount = {
    name,
    uid,
    gid,
    home,
    path,
    ...(docker !== undefined && { docker }),
    temporary,
  };
  const [file, ...args] = asAccount(account, ["sh", "-c", "id -u; id -G"]);
  const groups = docker === undefined ? gid : `${gid} ${docker}`;
  if ((await exec(file, args)).stdout !== `${uid}\n${groups}\n`)
    throw failure("denied", "permission");
  await prepareAccountGroup(name);
  return account;
}

async function checkGuest(ownMemoryBytes: number) {
  if (process.getuid?.() !== 0) throw failure("denied", "permission");
  for (const kind of ["hardlinks", "symlinks"])
    if ((await NodeFSP.readFile(`/proc/sys/fs/protected_${kind}`, "utf8")).trim() !== "1")
      throw failure("denied", "permission");
  await prepareJobGroups(ownMemoryBytes);
}

/** The real one: a sandbox can have it on another disk, and `/proc/mounts` names no links. */
async function temporaryFolder() {
  await NodeFSP.mkdir(TEMPORARY, { recursive: true, mode: 0o700 });
  return NodeFSP.realpath(TEMPORARY);
}

async function dockerGroup() {
  const group = /^docker:[^:]*:(\d+):/m.exec(await NodeFSP.readFile("/etc/group", "utf8"))?.[1];
  if (!group) throw failure("unsupported_surface", "provider");
  return Number(group);
}

const guarded = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => failure("denied", "permission") });

/**
 * Finds the account that a request's roots belong to, by the home folder they are in. Each has one
 * of its own per thread, made when it is first needed, so threads in a sandbox can't read, change
 * or stop each other's work.
 */
export const makeAccounts = Effect.fn("ComputeWorker.accounts")(function* (options: {
  readonly target: ComputeTargetRef;
  readonly path: string;
  /** What all jobs together leave to everything else. */
  readonly ownMemoryBytes: number;
  /** This process's own, root's. */
  readonly environment: NodeJS.ProcessEnv;
  readonly command: readonly [string, ...string[]];
  /** Its jobs may use Docker, and become root with it. */
  readonly withDocker: boolean;
}) {
  const { target, path, ownMemoryBytes, environment, command, withDocker } = options;
  yield* guarded(() => checkGuest(ownMemoryBytes));
  const temporaries = yield* guarded(temporaryFolder);
  const docker = withDocker ? yield* guarded(dockerGroup) : undefined;
  const scope = yield* Effect.scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const making = yield* Semaphore.make(1);
  const homes = new Map<string, JobHome>();
  return Effect.fn("ComputeWorker.account")(function* (roots: readonly string[]) {
    const [at, ...others] = roots.map(homeOf);
    if (!at || others.some((other) => other?.home !== at.home))
      return yield* failure("denied", "roots");
    const known = homes.get(at.home);
    if (known) return known;
    return yield* making.withPermit(
      Effect.gen(function* () {
        const made = homes.get(at.home);
        if (made) return made;
        const account = yield* guarded(() => prepare(at, path, temporaries, docker));
        const helper = yield* makeFileHelper({
          target,
          // Jobs of the account can read this process's environment.
          environment: { PATH: environment.PATH ?? "", HOME: account.home },
          command: asAccount(account, command),
        }).pipe(
          Scope.provide(scope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const home = { account, helper };
        homes.set(at.home, home);
        return home;
      }),
    );
  });
});
