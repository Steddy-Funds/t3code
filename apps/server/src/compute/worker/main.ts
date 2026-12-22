// Entry point of the bundle a sandbox runs. As root it supervises: the pipe is its whole lifetime,
// so when stdin closes every job is killed. With `files` it is that supervisor's helper, which
// opens workspace files as the job account, where a planted link leads to nothing a job can't read.
// oxlint-disable effecttsgo/node-builtin-import -- This process runs alone in the sandbox, outside the server's services.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { ComputeTargetRef, type ComputeWorkerFrame } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { failure } from "../Core.ts";
import { attachmentsDirectory } from "../workspace/Attach.ts";
import { makeGuestWorkspace } from "../workspace/GuestWorkspace.ts";
import { makeFileHelper } from "./FileHelper.ts";
import { encodeFrame } from "./Frames.ts";
import { serveWorker } from "./Guest.ts";
import { asAccount, imageNode, type JobAccount, prepareJobGroups } from "./Processes.ts";
import { makeSupervisor } from "./Supervisor.ts";

const readTarget = Schema.decodeUnknownEffect(ComputeTargetRef);

const send = (frame: ComputeWorkerFrame) =>
  encodeFrame(frame).pipe(
    Effect.flatMap((bytes) =>
      Effect.callback<void, ReturnType<typeof failure>>((resume) => {
        process.stdout.write(bytes, (error) =>
          resume(error ? Effect.fail(failure("unavailable", "channel")) : Effect.void),
        );
      }),
    ),
  );

/** Finds the job account and proves the separation works. Without it, nothing may run here. */
async function jobAccount(name: string, path: string, withDocker: boolean): Promise<JobAccount> {
  const row = (await NodeFSP.readFile("/etc/passwd", "utf8"))
    .split("\n")
    .map((line) => line.split(":"))
    .find(([user]) => user === name);
  const docker = withDocker
    ? /^docker:[^:]*:(\d+):/m.exec(await NodeFSP.readFile("/etc/group", "utf8"))?.[1]
    : undefined;
  if (withDocker && !docker) throw failure("unsupported_surface", "provider");
  const account: JobAccount = {
    uid: Number(row?.[2]),
    gid: Number(row?.[3]),
    home: row?.[5] ?? "",
    path,
    ...(docker && { docker: Number(docker) }),
  };
  if (process.getuid?.() !== 0 || !(account.uid > 0) || !(account.gid > 0) || !account.home)
    throw failure("denied", "permission");
  for (const kind of ["hardlinks", "symlinks"])
    if ((await NodeFSP.readFile(`/proc/sys/fs/protected_${kind}`, "utf8")).trim() !== "1")
      throw failure("denied", "permission");
  const [file, ...args] = asAccount(account, ["sh", "-c", "id -u; id -G"]);
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(file, args);
  if (stdout !== `${account.uid}\n${account.gid}${docker ? ` ${docker}` : ""}\n`)
    throw failure("denied", "permission");
  await prepareJobGroups();
  return account;
}

const main = Effect.gen(function* () {
  const [mode, targetId, generation, jobPath = "", docker] = process.argv.slice(2);
  const target = yield* readTarget({ targetId, generation: Number(generation) });
  const serve = (supervisor: Effect.Success<ReturnType<typeof makeSupervisor>>) =>
    serveWorker({
      incoming: NodeStream.fromReadable({
        evaluate: () => process.stdin,
        onError: (cause) => cause,
      }),
      send,
      target,
      channel: supervisor.channel("controller"),
    });
  if (mode === "files")
    return yield* serve(yield* makeSupervisor({ target, environment: process.env }));

  const name = "t3-job";
  const account = yield* Effect.tryPromise({
    try: () => jobAccount(name, jobPath, docker === "docker"),
    catch: () => failure("denied", "permission"),
  });
  const inherited = process.env;
  const environment = {
    ...inherited,
    HOME: account.home,
    USER: name,
    LOGNAME: name,
    SHELL: "/bin/bash",
    TMPDIR: "/tmp",
  };
  yield* serve(
    yield* makeSupervisor({
      target,
      environment,
      account,
      node: yield* Effect.promise(() => imageNode(jobPath)),
      files: yield* makeFileHelper({
        target,
        // Jobs can read this process's environment.
        environment: { PATH: inherited.PATH ?? "", HOME: account.home },
        command: asAccount(account, [
          process.execPath,
          process.argv[1] ?? "",
          "files",
          target.targetId,
          String(target.generation),
        ]),
      }),
      ...makeGuestWorkspace({
        stateDir: "/var/lib/t3-compute",
        skillsDir: "/opt/t3-compute/skills",
        attachmentsDir: attachmentsDirectory,
        user: account,
      }),
    }),
  );
}).pipe(Effect.scoped);

NodeRuntime.runMain(
  main.pipe(Effect.provide(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
