// oxlint-disable effecttsgo/node-builtin-import -- These tests need real files, sockets and processes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComputeFailure,
  ComputeJobId,
  ComputeOperationId,
  ComputeTargetId,
  ComputeWorkspaceId,
  ThreadId,
  type ComputeFileOperation,
  type ComputeJobEvent,
  type ComputeProcessOperation,
  type ComputeWorkerCommand,
  type ComputeWorkerFrame,
  type ComputeWorkerRequest,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import type { ComputeWorkerChannel } from "../ComputePorts.ts";
import { readManifest } from "../workspace/Manifest.ts";
import { makeFileHelper } from "./FileHelper.ts";
import { files } from "./Files.ts";
import { encodeFrame } from "./Frames.ts";
import { serveWorker } from "./Guest.ts";
import { connectWorker, frameStream } from "./Host.ts";
import { makeListeners } from "./Listeners.ts";
import { makeSupervisor } from "./Supervisor.ts";

const target = { targetId: ComputeTargetId.make("target-a"), generation: 1 };
const live = NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer));
let counter = 0;

const pipe = Effect.gen(function* () {
  const queue = yield* Queue.bounded<Uint8Array>(4);
  return {
    incoming: Stream.fromQueue(queue),
    send: (frame: ComputeWorkerFrame) =>
      encodeFrame(frame).pipe(
        Effect.flatMap((bytes) => Queue.offer(queue, bytes)),
        Effect.asVoid,
      ),
  };
});

const client = (channel: ComputeWorkerChannel, root: string) => {
  const message = (
    command: ComputeWorkerCommand,
    context: Partial<ComputeWorkerRequest["context"]> = {},
  ): ComputeWorkerRequest => ({
    version: 1,
    operationId: ComputeOperationId.make(`operation-${++counter}`),
    target,
    context: {
      threadId: ThreadId.make("thread"),
      bindingRevision: 1,
      policyRevision: 1,
      workspaceId: ComputeWorkspaceId.make("workspace"),
      roots: [root],
      ...context,
    },
    command,
  });
  const run = Effect.fnUntraced(function* (
    operation: ComputeProcessOperation,
    options: {
      ttlMs?: number;
      memoryBytes?: number;
      roots?: string[];
      threadId?: ThreadId;
    } = {},
  ) {
    const jobId = ComputeJobId.make(`job-${++counter}`);
    const result = yield* channel.request(
      message(
        {
          kind: "dispatch",
          operation,
          jobId,
          expiresAtMs: (yield* Clock.currentTimeMillis) + (options.ttlMs ?? 60_000),
          resources: {
            cpuMillicores: 1000,
            memoryBytes: options.memoryBytes ?? 1024 ** 3,
            diskBytes: 1024 ** 3,
          },
        },
        {
          ...(options.roots && { roots: options.roots }),
          ...(options.threadId && { threadId: options.threadId }),
        },
      ),
    );
    assert(result.kind === "job" && result.jobId === jobId);
    return { jobId, status: result.status };
  });
  const exec = (
    command: string,
    options?: { detached?: boolean; ttlMs?: number; threadId?: ThreadId },
  ) => run({ kind: "exec", command, cwd: root, detached: options?.detached ?? false }, options);
  const events = (jobId: ComputeJobId, after = 0) =>
    channel.events(message({ kind: "events", jobId, after }));
  return { channel, root, message, run, exec, events };
};

const TREE = NodePath.resolve(import.meta.dirname, "../../../../..");
const ACCOUNT = "/home/t3-job";
const JOB_PATH = "/opt/image:/usr/bin:/bin:/opt/t3-compute/node/bin";
const OWN_MEMORY = 1024 ** 3;
// The namespace maps this user to root and its sub-IDs to the accounts below it.
const NAMESPACE =
  "--user --map-root-user --map-auto --mount --pid --fork --kill-child --mount-proc".split(" ");
// Its control groups are below one that systemd lets this user manage.
const DELEGATED = "--user --scope --quiet --expand-environment=no -p Delegate=yes".split(" ");
const LEAF = `set -eu
export GROUP=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
mkdir "$GROUP/self"
echo 0 > "$GROUP/self/cgroup.procs"
exec unshare "$@"
`;
const inNamespace = (...command: string[]) => [
  ...DELEGATED,
  "sh",
  "-c",
  LEAF,
  "sh",
  ...NAMESPACE,
  ...command,
];
const canBeRoot =
  NodeChildProcess.spawnSync("systemd-run", inNamespace("setpriv", "--reuid=4321", "true"))
    .status === 0;
const SANDBOX = `set -eu
mount --bind "$GROUP" /sys/fs/cgroup
for at in mnt opt; do mount -t tmpfs t3 /$at; done
cp -r /etc/. /mnt 2>/dev/null || true
mount --bind /mnt /etc
mount -t devpts -o newinstance,ptmxmode=0666,mode=0620 t3 /dev/pts
mount --bind /dev/pts/ptmx /dev/ptmx
sed -i '/^t3-/d' /etc/passwd /etc/group
echo t3-job:x:4321:4321::${ACCOUNT}:/bin/bash >> /etc/passwd
echo t3-job:x:4321: >> /etc/group
mkdir -p /opt/tree /opt/t3-compute/skills /opt/t3-compute/attachments /opt/t3-compute/node/bin /opt/image
mount --rbind "$1" /opt/tree
mount --bind "$2" /opt/t3-compute/node/bin
printf '#!/bin/sh\necho ran as $(id -u)\n' > /opt/image/choom
chmod 755 /opt/image/choom
for at in home var/lib; do mount -t tmpfs t3 /$at; done
mkdir -m 0700 /var/lib/t3-compute
echo secret > /var/lib/t3-compute/secret
printf '#!/bin/sh\necho skill ran as $(id -u)\n' > /opt/t3-compute/skills/run.sh
chmod 755 /opt/t3-compute/skills/run.sh
install -d -o 4321 -g 4321 ${ACCOUNT} ${ACCOUNT}/work
cd /
exec /opt/t3-compute/node/bin/node /opt/tree/apps/server/src/compute/worker/main.ts supervise target-a 1 ${JOB_PATH} ${OWN_MEMORY}
`;

/** The sandbox entry point as root of its own namespaces, with a separate job account. */
const rootWorker = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "systemd-run",
      inNamespace("sh", "-c", SANDBOX, "sh", TREE, NodePath.dirname(process.execPath)),
      { env: { GH_TOKEN: "host-only", BASH_ENV: "/tmp/none" }, extendEnv: true, stderr: "inherit" },
    ),
  );
  const { bytes, send } = yield* frameStream;
  yield* bytes.pipe(Stream.run(child.stdin), Effect.ignore, Effect.forkScoped);
  const { channel } = yield* connectWorker({ incoming: child.stdout, send, target });
  return client(channel, `${ACCOUNT}/work`);
});

/** A supervisor with its real pipe protocol, and a private workspace directory. */
const worker = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.promise(async () =>
      NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compute-worker-"))),
    ),
    (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
  );
  const supervisor = yield* makeSupervisor({
    target,
    environment: { ...process.env, T3_SECRET: "host-only", OPENAI_API_KEY: "host-only" },
  });
  const toGuest = yield* pipe;
  const toHost = yield* pipe;
  yield* serveWorker({
    incoming: toGuest.incoming,
    send: toHost.send,
    target,
    channel: supervisor.channel("guest"),
  }).pipe(Effect.forkScoped);
  const { channel } = yield* connectWorker({
    incoming: toHost.incoming,
    send: toGuest.send,
    target,
  });
  return client(channel, root);
});

const text = (events: Iterable<ComputeJobEvent>) =>
  Array.from(events, (event) => (event.kind === "output" ? event.data : "")).join("");

const processState = (pid: number) =>
  Effect.promise(() => NodeFSP.readFile(`/proc/${pid}/stat`, "utf8").catch(() => "gone"));

const freePort = Effect.promise(
  () =>
    new Promise<number>((resolve) => {
      const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() => resolve(address && typeof address === "object" ? address.port : 0));
      });
    }),
);

it.layer(live, { excludeTestServices: true })("compute worker", (it) => {
  it.effect("runs file, Git and shell work in the workspace without host variables", () =>
    Effect.gen(function* () {
      const { channel, root, message, run, exec } = yield* worker;
      yield* channel.request(
        message({
          kind: "dispatch",
          operation: { kind: "write", path: `${root}/a.txt`, content: "one\n", encoding: "utf8" },
        }),
      );
      const git = yield* run({ kind: "git", cwd: root, args: ["init", "-q", "."] });
      assert(git.status.state === "exited");
      assert.equal(git.status.exit.exitCode, 0);
      const shell = yield* exec("cat a.txt; ls -d .git; env; echo problem >&2; exit 3");
      assert(shell.status.state === "exited");
      const { exit, output } = shell.status;
      assert.deepInclude(exit, { kind: "exited", exitCode: 3, signal: null });
      assert.match(output?.stdout ?? "", /^one\n\.git\n/);
      assert.equal(output?.stderr, "problem\n");
      assert.notInclude(output?.stdout ?? "", "host-only");
      // The unreadable name stands for any file that goes away or can't be opened.
      yield* exec("mkdir -p s/gone; echo find me > s/a; ln s/a s/b; echo find me > 's/c\\d'");
      yield* exec("cp s/a s/credentials.ts; cp s/a s/.env");
      const search = yield* channel.request(
        message({
          kind: "dispatch",
          operation: { kind: "search", path: `${root}/s`, query: "find me" },
        }),
      );
      assert(search.kind === "matches");
      assert.sameMembers(
        search.matches.map(({ path }) => path),
        [`${root}/s/a`, `${root}/s/b`, `${root}/s/credentials.ts`],
      );
      assert.isTrue(search.truncated);
      // A linked machine's own files have no job account to protect them.
      const raw = (name: string) =>
        Effect.flip(files([root], { kind: "read", path: `${root}/s/${name}`, offset: 0 }));
      assert.equal((yield* raw("a")).reason, "roots");
      assert.equal((yield* raw("credentials.ts")).reason, "withheld");
      // A job can read the project's own skills, but no settings, and nothing through a link to them.
      yield* exec(
        "mkdir -p s/.claude/skills/x; cd s/.claude; echo a > settings.json; echo b > skills/x/SKILL.md; ln -s ../../settings.json skills/x/up; ln -s .. skills/out",
      );
      const read = (path: string) =>
        channel.request(
          message({
            kind: "dispatch",
            operation: { kind: "read", path: `${root}/s/.claude/${path}`, offset: 0 },
          }),
        );
      assert.deepInclude(yield* read("skills/x/SKILL.md"), { content: "b\n" });
      for (const path of ["settings.json", "skills/x/up", "skills/out/settings.json"])
        assert.equal((yield* Effect.flip(read(path))).code, "denied", path);
      const listed = channel.request(
        message({
          kind: "dispatch",
          operation: { kind: "list", path: `${root}/s/.claude/skills/out` },
        }),
      );
      assert.equal((yield* Effect.flip(listed)).code, "denied");
      assert.equal((yield* raw(".claude/skills/x/SKILL.md")).reason, "withheld");
      const outside = yield* run({ kind: "exec", command: "pwd", cwd: "/" }).pipe(Effect.flip);
      assert.deepInclude(outside, { code: "denied", reason: "roots" });
    }),
  );

  it.effect("ends a job whose command can't start", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() => NodeFSP.realpath(NodeOS.tmpdir()));
      const supervisor = yield* makeSupervisor({ target, environment: { PATH: "/nonexistent" } });
      const { status } = yield* client(supervisor.channel("guest"), root).exec("true");
      assert(status.state === "exited");
      assert.equal(status.exit.exitCode, 127);
    }),
  );

  it.effect("keeps a job active until every descendant is gone", () =>
    Effect.gen(function* () {
      const { channel, message, root, exec, events } = yield* worker;
      const left = yield* exec(
        "setsid sh -c 'exec >/dev/null 2>&1; sleep 0.7; echo late > late' & sleep 0.1; exit 0",
      );
      assert(left.status.state === "exited");
      assert.equal(yield* Effect.promise(() => NodeFSP.readFile(`${root}/late`, "utf8")), "late\n");
      const { jobId } = yield* exec(
        "setsid sh -c 'exec >/dev/null 2>&1; echo $$ > pid; sleep 60' & sleep 0.1; echo done",
        { detached: true },
      );
      yield* events(jobId).pipe(
        Stream.takeUntil((event) => text([event]).includes("done")),
        Stream.runDrain,
      );
      const cancelled = yield* channel.request(message({ kind: "cancel", jobId }));
      assert(cancelled.kind === "job" && cancelled.status.state === "exited");
      assert.equal(cancelled.status.exit.kind, "terminated");
      assert.isNotNull(cancelled.status.exit.signal);
      assert.match(
        yield* processState(
          Number(yield* Effect.promise(() => NodeFSP.readFile(`${root}/pid`, "utf8"))),
        ),
        /^gone$|\) Z /,
      );
      const late = yield* exec("sleep 60", { ttlMs: 500 });
      assert(late.status.state === "exited");
      assert.equal(late.status.exit.kind, "terminated");
    }),
  );

  it.effect("ends a job whose daemon can't be found, and says that it may still run", () =>
    Effect.gen(function* () {
      const { channel, message, root, exec, events } = yield* worker;
      const pid = (name: string) =>
        Effect.promise(async () => Number(await NodeFSP.readFile(`${root}/${name}`, "utf8")));
      // Without its environment and session, only the pipes it inherited give it away.
      const daemon = (name: string) =>
        `env -i setsid sh -c 'echo $$ > ${name}; while sleep 0.1; do echo tick; done' & sleep 0.3`;
      yield* Effect.addFinalizer(() =>
        Effect.forEach(["left", "stopped", "late"], (name) =>
          pid(name).pipe(
            Effect.map((found) => process.kill(-found, "SIGKILL")),
            Effect.ignoreCause,
          ),
        ),
      );
      const left = yield* exec(`${daemon("left")}; exit 3`);
      assert(left.status.state === "exited");
      assert.deepInclude(left.status.exit, { kind: "exited", exitCode: 3 });
      assert.include(left.status.output?.stderr, "may still be running");
      const [ended, late] = yield* Effect.all(
        [
          Effect.gen(function* () {
            const { jobId } = yield* exec(`${daemon("stopped")}; sleep 60`, { detached: true });
            yield* events(jobId).pipe(
              Stream.takeUntil((event) => text([event]).includes("tick")),
              Stream.runDrain,
            );
            const result = yield* channel.request(message({ kind: "cancel", jobId }));
            assert(result.kind === "job");
            return result.status;
          }),
          exec(`${daemon("late")}; sleep 60`, { ttlMs: 2000 }).pipe(
            Effect.map((job) => job.status),
          ),
        ],
        { concurrency: 2 },
      );
      for (const status of [ended, late]) {
        assert(status.state === "exited");
        assert.equal(status.exit.kind, "terminated");
        assert.include(status.output?.stderr, "may still be running");
      }
      // It goes on writing to its output, which must not end it.
      assert.match(yield* processState(yield* pid("left")), /\) [SR] /);
    }),
  );

  it.effect("replays output after a sequence and never runs a job twice", () =>
    Effect.gen(function* () {
      const { channel, message, root, exec, events } = yield* worker;
      const jobId = ComputeJobId.make("replayed");
      const command: ComputeWorkerCommand = {
        kind: "dispatch",
        operation: { kind: "exec", command: "echo run >> count; sleep 0.2; echo end", cwd: root },
        jobId,
        expiresAtMs: (yield* Clock.currentTimeMillis) + 60_000,
        resources: null,
      };
      yield* channel.request(message(command));
      yield* channel.request(message(command));
      assert.equal(yield* Effect.promise(() => NodeFSP.readFile(`${root}/count`, "utf8")), "run\n");
      const all = yield* Stream.runCollect(events(jobId));
      assert.deepEqual(
        all.map((event) => event.sequence),
        all.map((_, index) => index + 1),
      );
      assert.equal(all.at(-1)?.kind, "exit");
      const [first] = all;
      const rest = yield* Stream.runCollect(events(jobId, first?.sequence));
      assert.deepEqual(rest, all.slice(1));
      const changed = yield* channel
        .request(message({ ...command, expiresAtMs: command.expiresAtMs + 1 }))
        .pipe(Effect.flip);
      assert.equal(changed.code, "request_conflict");

      yield* Effect.forEach(Array.from({ length: 160 }), () => exec("true"), { concurrency: 16 });
      yield* channel.request(message(command));
      assert.equal(yield* Effect.promise(() => NodeFSP.readFile(`${root}/count`, "utf8")), "run\n");
    }),
  );

  it.effect("keeps the output of all jobs within one budget, newest finished jobs first", () =>
    Effect.gen(function* () {
      const { channel, message, exec } = yield* worker;
      const print = "head -c 5000000 /dev/zero | tr '\\0' x";
      const other = { threadId: ThreadId.make("other") };
      const theirs = yield* exec(print, other);
      const finished = yield* Effect.forEach(Array.from({ length: 10 }), () => exec(print));
      const sizeOf = Effect.fnUntraced(function* (jobId: ComputeJobId, context = {}) {
        const result = yield* channel.request(message({ kind: "inspect", jobId }, context));
        assert(result.kind === "job" && result.status.state === "exited");
        assert.isTrue(result.status.output?.truncated);
        return result.status.output?.stdout.length;
      });
      const sizes = yield* Effect.forEach(finished, ({ jobId }) => sizeOf(jobId));
      assert.equal(yield* sizeOf(theirs.jobId, other), 256 * 1024);
      assert.equal(sizes[0], 0);
      assert.equal(sizes.at(-1), 256 * 1024);
    }),
  );

  it.effect("fences a thread's older bindings but still lets them stop their jobs", () =>
    Effect.gen(function* () {
      const { channel, message, root, exec, events } = yield* worker;
      const { jobId } = yield* exec("echo started; sleep 60", { detached: true });
      yield* events(jobId).pipe(Stream.take(1), Stream.runDrain);
      const inspected = yield* channel.request(message({ kind: "inspect", jobId, output: 8_000 }));
      assert(inspected.kind === "job" && inspected.status.state === "running");
      assert.equal(inspected.status.output?.stdout, "started\n");
      const list = { kind: "dispatch", operation: { kind: "list", path: root } } as const;
      yield* channel.request(message(list, { bindingRevision: 2, policyRevision: 9 }));
      // A policy revision is a hash, so a newer one can be the lower number.
      yield* channel.request(message(list, { bindingRevision: 2, policyRevision: 4 }));
      const old = yield* channel.request(message(list)).pipe(Effect.flip);
      assert.equal(old.code, "stale_binding");
      const other = yield* channel
        .request(message({ kind: "cancel", jobId }, { threadId: ThreadId.make("other") }))
        .pipe(Effect.flip);
      assert.deepInclude(other, { code: "denied", reason: "job" });
      const stopped = yield* channel.request(message({ kind: "cancel", jobId }));
      assert(stopped.kind === "job" && stopped.status.state === "exited");
    }),
  );

  it.effect("carries a resizable terminal pinned to its job", () =>
    Effect.gen(function* () {
      const { channel, message, root, run, events } = yield* worker;
      const { jobId } = yield* run({ kind: "terminal", cwd: root, columns: 80, rows: 24 });
      const act = (action: Extract<ComputeWorkerCommand, { kind: "terminal" }>["action"]) =>
        channel.request(message({ kind: "terminal", jobId, action }));
      const output = yield* events(jobId).pipe(Stream.runCollect, Effect.forkScoped);
      yield* act({ kind: "resize", columns: 101, rows: 31 });
      yield* act({ kind: "input", data: "stty size; pwd; exit 4\n" });
      const seen = yield* Fiber.join(output);
      assert.include(text(seen), "31 101");
      assert.include(text(seen), root);
      const last = seen.at(-1);
      assert(last?.kind === "exit");
      assert.equal(last.exit.exitCode, 4);
      assert.equal((yield* act({ kind: "input", data: "x" }).pipe(Effect.flip)).reason, "job");

      const closing = yield* run({ kind: "terminal", cwd: root, columns: 80, rows: 24 });
      const jobEvents = events(closing.jobId);
      const typed = "trap 'echo hung-up; exit' HUP; echo rea''dy\n";
      yield* channel.request(
        message({
          kind: "terminal",
          jobId: closing.jobId,
          action: { kind: "input", data: typed },
        }),
      );
      let shown = "";
      yield* jobEvents.pipe(
        Stream.takeUntil((event) => (shown += text([event])).includes("ready")),
        Stream.runDrain,
      );
      yield* channel.request(message({ kind: "cancel", jobId: closing.jobId }));
      assert.match(text(yield* Stream.runCollect(jobEvents)), /\nhung-up/);
    }),
  );

  it.effect("tunnels only to the reserved port of the running service and to public hosts", () =>
    Effect.gen(function* () {
      const { channel, message, root, run } = yield* worker;
      const port = yield* freePort;
      const serve = `exec ${process.execPath} -e 'require("node:net").createServer((s)=>s.once("data",(d)=>s.end(Buffer.concat([d,Buffer.alloc(3000000,7)])))).listen(process.env.PORT,"127.0.0.1",()=>console.log("up"))'`;
      const { jobId } = yield* run({ kind: "service", command: serve, cwd: root, port });
      yield* channel.events(message({ kind: "events", jobId, after: 0 })).pipe(
        Stream.takeUntil((event) => text([event]).includes("up")),
        Stream.runDrain,
      );
      const open = (to: number) =>
        channel
          .tunnel(
            message({ kind: "tunnel", serviceJobId: jobId, port: to }),
            Stream.make(new TextEncoder().encode("ping")).pipe(Stream.concat(Stream.never)),
          )
          .pipe(Stream.runCollect);
      const bytes = Buffer.concat(yield* open(port));
      assert.equal(bytes.subarray(0, 4).toString(), "ping");
      assert.equal(bytes.length, 3_000_004);
      assert.deepInclude(yield* open(port + 1).pipe(Effect.flip), { code: "denied" });
      for (const host of ["127.0.0.1", "::1", "localhost", "169.254.169.254", "10.0.0.1"]) {
        const visit = channel.tunnel(message({ kind: "connect", host, port }), Stream.never);
        assert.deepInclude(yield* visit.pipe(Stream.runDrain, Effect.flip), { code: "denied" });
      }
      const taken = yield* run({ kind: "service", command: serve, cwd: root, port }).pipe(
        Effect.flip,
      );
      assert.equal(taken.code, "busy");
    }),
  );

  it.effect("gives a port only to the account it is held for", () =>
    Effect.gen(function* () {
      const uid = process.getuid!();
      const { listen, accept } = makeListeners();
      const openFor = Effect.fnUntraced(function* (owner: number) {
        const port = yield* freePort;
        const listening = yield* Deferred.make<void>();
        yield* listen(port, owner).pipe(
          Stream.runForEach(() => Deferred.succeed(listening, undefined)),
          Effect.forkScoped,
        );
        yield* Deferred.await(listening);
        // A waiting call says so at once, or a relay ends it.
        yield* accept(port, owner, Stream.never).pipe(Stream.runHead);
        const hello = Stream.concat(Stream.make(Uint8Array.of(7)), Stream.never);
        for (const _ of [1, 2])
          yield* accept(port, owner, hello).pipe(Stream.runDrain, Effect.forkScoped);
        return port;
      });
      const connect = Effect.fnUntraced(function* (port: number, from?: NodeNet.TcpNetConnectOpts) {
        const socket = yield* Effect.acquireRelease(
          Effect.sync(() => NodeNet.connect({ ...from, host: "127.0.0.1", port })),
          (opened) => Effect.sync(() => opened.destroy()),
        );
        const outcome = yield* Effect.callback<string>((resume) => {
          socket.on("error", () => resume(Effect.succeed("reset")));
          socket.on("data", () => resume(Effect.succeed("carried")));
        });
        return { outcome, localPort: socket.localPort };
      });
      const port = yield* openFor(uid);
      const { outcome, localPort } = yield* connect(port);
      assert.equal(outcome, "carried");
      // The same port number on another address of this machine, while that connection is open.
      const beside = { port, localAddress: "127.0.0.2", localPort };
      assert.equal((yield* connect(port, beside)).outcome, "reset");
      assert.equal((yield* connect(yield* openFor(uid + 1))).outcome, "reset");
    }),
  );

  const serviceJobId = ComputeJobId.make("page");
  it.effect.each<{ kind: "accept" | "tunnel"; most: number }>([
    { kind: "accept", most: 70_000 },
    { kind: "tunnel", most: 140_000 },
  ])("lets a command wait for only a little of what every $kind sends", ({ kind, most }) =>
    Effect.gen(function* () {
      const replies = yield* Queue.unbounded<Uint8Array>();
      const sent = yield* Queue.unbounded<ComputeWorkerFrame>();
      const reply = (frame: ComputeWorkerFrame) =>
        encodeFrame(frame).pipe(Effect.flatMap((bytes) => Queue.offer(replies, bytes)));
      yield* reply({ kind: "ready", version: 1, target });
      const { channel } = yield* connectWorker({
        incoming: Stream.fromQueue(replies),
        send: (frame) => Queue.offer(sent, frame).pipe(Effect.asVoid),
        target,
      });
      const { message } = client(channel, "/");
      const nextData = Effect.gen(function* () {
        while (true) {
          const frame = yield* Queue.take(sent);
          if (frame.kind === "data") return frame;
        }
      });
      for (const port of [1, 2, 3, 4])
        yield* channel
          .tunnel(
            message(kind === "accept" ? { kind, port } : { kind, port, serviceJobId }),
            Stream.make(new Uint8Array(200_000)),
          )
          .pipe(Stream.runDrain, Effect.forkScoped);
      const first = yield* nextData;
      const ahead = [first, yield* nextData, yield* nextData];
      yield* channel
        .request(message({ kind: "dispatch", operation: { kind: "list", path: "/" } }))
        .pipe(Effect.forkScoped);
      const next = yield* Queue.takeAll(sent);
      assert.deepEqual(
        next.flatMap((frame) => (frame.kind === "request" ? [frame.command.kind] : [frame.kind])),
        ["dispatch"],
      );
      assert.isAtMost(
        ahead.map(({ base64 }) => base64.length).reduce((sum, n) => sum + n),
        most,
      );
      // One that arrived makes room for one more, though nothing has read it.
      const { version, operationId, sequence } = first;
      yield* reply({ kind: "received", version, target, operationId, sequence });
      assert.equal((yield* nextData).kind, "data");
      assert.equal(yield* Queue.size(sent), 0);
    }),
  );

  it.effect("counts what a cut connection of a port has already sent", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<Uint8Array>();
      const written = yield* Queue.unbounded<ComputeWorkerFrame>();
      const cut = yield* Queue.unbounded<void>();
      const ask = (frame: ComputeWorkerFrame) =>
        encodeFrame(frame).pipe(Effect.flatMap((bytes) => Queue.offer(requests, bytes)));
      const channel: ComputeWorkerChannel = {
        request: () => Effect.succeed({ kind: "ack" }),
        events: () => Stream.empty,
        tunnel: () =>
          Stream.forever(Stream.make(Uint8Array.of(1))).pipe(
            Stream.ensuring(Queue.offer(cut, undefined)),
          ),
      };
      yield* serveWorker({
        incoming: Stream.fromQueue(requests),
        // Takes each frame at once, but the line is too slow for the port's bytes to get through.
        send: (frame) =>
          Queue.offer(written, frame).pipe(
            Effect.andThen(frame.kind === "data" ? Effect.never : Effect.void),
          ),
        target,
        channel,
      }).pipe(Effect.forkScoped);
      const { message } = client(channel, "/");
      assert.equal((yield* Queue.take(written)).kind, "ready");
      const calls = [1, 2, 3, 4].map((port) => message({ kind: "accept", port }));
      yield* Effect.forEach(calls, (call) => ask({ kind: "request", ...call }));
      const sent = [yield* Queue.take(written), yield* Queue.take(written)];
      sent.push(yield* Queue.take(written));
      for (const { version, operationId } of calls.slice(0, 3))
        yield* ask({
          kind: "failure",
          version,
          operationId,
          target,
          failure: new ComputeFailure({ code: "unavailable" }),
        });
      yield* Queue.takeN(cut, 3);
      yield* ask({ kind: "request", ...message({ kind: "sample" }) });
      assert.equal((yield* Queue.take(written)).kind, "result");
      assert.equal(yield* Queue.size(written), 0);
      const [first] = sent;
      assert(first?.kind === "data");
      const { version, operationId, sequence } = first;
      yield* ask({ kind: "received", version, target, operationId, sequence });
      const next = yield* Queue.take(written);
      assert(next.kind === "data");
      assert.equal(next.operationId, calls[3]?.operationId);
      assert.equal(yield* Queue.size(written), 0);
    }),
  );

  it.effect("kills its jobs when the supervisor's scope closes", () =>
    Effect.gen(function* () {
      const pid = yield* Effect.gen(function* () {
        const { exec } = yield* worker;
        const { status } = yield* exec("sleep 60", { detached: true });
        assert(status.state === "running");
        return Number(status.handle.slice("pid:".length));
      }).pipe(Effect.scoped);
      assert.match(yield* processState(pid), /^gone$|\) Z /);
    }),
  );

  it.effect("drops the pipe on a wrong target or garbage, and fails calls when it closes", () =>
    Effect.gen(function* () {
      const outside = yield* Effect.scope;
      const bad = (lines: ReadonlyArray<Uint8Array>) =>
        connectWorker({
          incoming: Stream.fromIterable(lines),
          send: () => Effect.void,
          target,
        }).pipe(Effect.scoped, Effect.flip);
      const wrong = yield* encodeFrame({
        kind: "ready",
        version: 1,
        target: { ...target, generation: 2 },
      });
      assert.deepInclude(yield* bad([wrong]), { code: "unavailable", reason: "protocol" });
      const garbage = new TextEncoder().encode("Welcome to the sandbox\n");
      assert.deepInclude(yield* bad([garbage]), { code: "unavailable", reason: "protocol" });

      const ready = yield* encodeFrame({ kind: "ready", version: 1, target });
      const waiting = yield* Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const { channel } = yield* connectWorker({
          incoming: Stream.concat(Stream.make(ready), Stream.never),
          send: () => Deferred.succeed(sent, undefined),
          target,
        });
        const { message } = client(channel, "/");
        const call = yield* channel
          .request(message({ kind: "dispatch", operation: { kind: "list", path: "/" } }))
          .pipe(Effect.flip, Effect.forkIn(outside));
        yield* Deferred.await(sent);
        return call;
      }).pipe(Effect.scoped);
      assert.deepInclude(yield* Fiber.join(waiting), { code: "unavailable", reason: "channel" });
    }),
  );

  it.effect("replaces a file helper that stopped answering, and ends one that is not used", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.promise(async () =>
          NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-compute-h-"))),
        ),
        (path) => Effect.promise(() => NodeFSP.rm(path, { recursive: true, force: true })),
      );
      const main = NodePath.join(import.meta.dirname, "main.ts");
      const start = `echo $$ > ${root}/pid; exec ${process.execPath} ${main} files target-a 1`;
      const { request, tunnel } = yield* makeFileHelper({
        target,
        command: ["sh", "-c", start],
        environment: { PATH: "/usr/bin:/bin" },
      });
      const { message } = client({ request, events: () => Stream.empty, tunnel }, root);
      const list = message({ kind: "dispatch", operation: { kind: "list", path: root } });
      const pid = () =>
        Effect.promise(async () => Number(await NodeFSP.readFile(`${root}/pid`, "utf8")));
      assert.equal((yield* request(list)).kind, "entries");
      const local = message({ kind: "connect", host: "127.0.0.1", port: 80 });
      const visit = tunnel(local, Stream.never).pipe(Stream.runDrain, Effect.flip);
      assert.deepInclude(yield* visit, { code: "denied", reason: "permission" });
      const connecting = tunnel(
        message({ kind: "connect", host: "127.0.0.1", port: 80 }),
        Stream.never,
      );
      const another = Effect.fnUntraced(function* (before: number) {
        const answer = yield* request(list).pipe(Effect.forkScoped);
        while ((yield* pid()) === before) yield* TestClock.adjust("10 millis");
        assert.equal((yield* Fiber.join(answer)).kind, "entries");
      });
      for (const call of [request(list), connecting.pipe(Stream.runDrain)]) {
        const first = yield* pid();
        process.kill(first, "SIGSTOP");
        const stuck = yield* call.pipe(Effect.flip, Effect.forkScoped);
        yield* TestClock.adjust("15 seconds");
        assert.equal((yield* Fiber.join(stuck)).code, "unavailable");
        yield* another(first);
      }
      const last = yield* pid();
      const isRunning = () => {
        try {
          return process.kill(last, 0);
        } catch {
          return false;
        }
      };
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* request(list)).kind, "entries");
      yield* TestClock.adjust("15 seconds");
      assert.isTrue(isRunning());
      yield* TestClock.adjust("10 seconds");
      while (isRunning()) yield* Effect.promise(() => NodeFSP.stat(root));
      yield* another(last);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.skipIf(!canBeRoot)("as root, keeps jobs out of everything but their own files", () =>
    Effect.gen(function* () {
      const { channel, root, message, run, exec, events } = yield* rootWorker;
      const output = Effect.fn(function* (command: string) {
        const { status } = yield* exec(`{ ${command}; } 2>&1`);
        assert(status.state === "exited");
        return status.output?.stdout ?? "";
      });
      const file = (operation: ComputeFileOperation, roots = [root]) =>
        channel.request(message({ kind: "dispatch", operation }, { roots }));
      const write = (path: string) => file({ kind: "write", path, content: "x", encoding: "utf8" });
      const read = (path: string) => file({ kind: "read", path, offset: 0 });

      yield* write(`${root}/made.txt`);
      assert.equal(
        yield* output("stat -c %u:%g made.txt; id -u; id -G; echo $HOME"),
        `4321:4321\n4321\n4321\n${ACCOUNT}\n`,
      );
      // Root starts every job with the real `choom`, not the one on the job's PATH.
      assert.equal(
        yield* output("echo $PATH; choom"),
        `${ACCOUNT}/.local/bin:${JOB_PATH}\nran as 4321\n`,
      );
      const sampled = yield* channel.request(message({ kind: "sample" }));
      assert(sampled.kind === "sample");
      assert.equal(`v${sampled.sample.node}\n`, yield* output("node --version"));
      assert.equal(yield* output("cat /proc/self/oom_score_adj"), "1000\n");
      assert.notMatch(yield* output("env"), /GH_TOKEN|BASH_ENV|host-only/);
      assert.equal(yield* output("/opt/t3-compute/skills/run.sh"), "skill ran as 4321\n");

      const main = "/opt/tree/apps/server/src/compute/worker/main.ts";
      for (const command of [
        "touch /opt/t3-compute/skills/x",
        "touch /opt/t3-compute/skills/run.sh",
        `touch ${main}`,
        "ls /var/lib/t3-compute",
        "touch /var/lib/t3-compute/x",
        "ln /var/lib/t3-compute/secret stolen",
        "kill -9 $PPID",
        "cat /proc/$PPID/environ",
        "setpriv --reuid=0 true",
      ])
        assert.match(yield* output(`${command} && echo ALLOWED`), /denied|not permitted/i, command);

      yield* output("ln -s /var/lib/t3-compute/secret link; ln -s /var/lib/t3-compute out");
      for (const path of ["link", "out/secret"])
        assert.equal((yield* Effect.flip(read(`${root}/${path}`))).code, "denied");
      for (const roots of [[ACCOUNT], ["/var/lib/t3-compute"], [root, "/opt"]])
        assert.equal(
          (yield* Effect.flip(file({ kind: "list", path: root }, roots))).reason,
          "roots",
        );

      // A job shares the file helper's account, so it can kill it. The next operation gets a new one.
      yield* output("pkill -9 -u 4321 -f 'main.ts files'");
      yield* write(`${root}/after.txt`).pipe(
        Effect.catchIf(
          (error) => error.code === "outcome_unknown",
          () => write(`${root}/again.txt`),
        ),
      );
      assert.equal((yield* exec("true")).status.state, "exited");

      const hide = "env -i setsid sh -c 'exec 0<&- 1>&- 2>&- 3>&-; echo $$ > left.pid; sleep 300'";
      const left = yield* exec(`${hide} & sleep 0.3; exit 0`, { detached: true });
      yield* events(left.jobId).pipe(Stream.runDrain, Effect.timeoutOption("1 second"));
      const inspect = message({ kind: "inspect", jobId: left.jobId });
      assert.nestedPropertyVal(yield* channel.request(inspect), "status.state", "running");
      const cancel = message({ kind: "cancel", jobId: left.jobId });
      assert.nestedPropertyVal(yield* channel.request(cancel), "status.state", "exited");
      // Nothing reaps orphans in this namespace, so the killed one stays as a zombie.
      assert.match(yield* output("cut -d' ' -f3 /proc/$(cat left.pid)/stat"), /^Z|No such file/);
      assert.match(yield* output("echo 0 > /sys/fs/cgroup/cgroup.procs"), /denied/i);

      const forJobs = NodeOS.totalmem() - OWN_MEMORY;
      assert.equal(yield* output("cat /sys/fs/cgroup/t3-compute/memory.max"), `${forJobs}\n`);

      const share =
        "import mmap,os,time; m=mmap.mmap(-1,96<<20); m.write(bytes(96<<20)); os.fork(); os.fork(); sum(m[::4096]); time.sleep(1)";
      const fill = "head -c 300m /dev/zero | tail | sleep 60";
      const [late, large, shared] = yield* Effect.all(
        [
          exec("env -i setsid sleep 60 & wait", { ttlMs: 500 }),
          run(
            { kind: "exec", command: `env -i setsid sh -c '${fill}' & wait`, cwd: root },
            { memoryBytes: 64 * 1024 * 1024 },
          ),
          run(
            { kind: "exec", command: `python3 -c '${share}'; sleep 1`, cwd: root },
            { memoryBytes: 256 * 1024 * 1024 },
          ),
        ],
        { concurrency: 3 },
      );
      assert(late.status.state === "exited" && large.status.state === "exited");
      assert(shared.status.state === "exited");
      assert.deepInclude(shared.status.exit, { kind: "exited", exitCode: 0 });
      assert.equal(late.status.exit.kind, "terminated");
      assert.equal(large.status.exit.kind, "terminated");
      assert.deepEqual(large.status.exit.outOfMemory?.limit, {
        of: "job",
        bytes: 64 * 1024 * 1024,
      });
      assert.include(large.status.output?.stderr, "more than the 0.1 GB of memory it may use");
      assert.isUndefined(late.status.exit.outOfMemory);
      assert.equal(yield* output("ls -d /sys/fs/cgroup/t3-compute/*/*/ | wc -l"), "1\n");

      const first = (name: string) => {
        const fresh = `${ACCOUNT}/fresh/${name}`;
        return { fresh, at: { roots: [fresh] } };
      };
      const lines = "--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+x\n";
      const unused = first("unused");
      for (const operation of [
        { kind: "read", path: `${unused.fresh}/a.txt`, offset: 0 },
        { kind: "list", path: unused.fresh },
        { kind: "search", path: unused.fresh, query: "x" },
      ] as const)
        assert.deepInclude(yield* Effect.flip(file(operation, [unused.fresh])), {
          code: "not_found",
          reason: "workspace",
        });
      yield* Effect.forEach(
        [
          (cwd) => ({ kind: "exec", command: "pwd", cwd, detached: false }),
          (cwd) => ({ kind: "test", command: "pwd", cwd }),
          (cwd) => ({ kind: "git", args: ["init", "-q"], cwd }),
          (cwd) => ({ kind: "service", command: "pwd", cwd, port: 4310 }),
          (cwd) => ({ kind: "terminal", cwd, columns: 80, rows: 24 }),
        ] satisfies ReadonlyArray<(cwd: string) => ComputeProcessOperation>,
        (operation, index) => {
          const { fresh, at } = first(`job-${index}`);
          return run(operation(fresh), at);
        },
        { concurrency: "unbounded" },
      );
      yield* file({ kind: "patch", cwd: first("patch").fresh, patch: lines }, [
        first("patch").fresh,
      ]);
      const { fresh, at } = first("write");
      yield* file({ kind: "write", path: `${fresh}/a.txt`, content: "x\n", encoding: "utf8" }, [
        fresh,
      ]);
      assert.equal(
        yield* output(`stat -c '%n %u:%g' ${ACCOUNT}/fresh/*`),
        ["job-0", "job-1", "job-2", "job-3", "job-4", "patch", "write"]
          .map((name) => `${ACCOUNT}/fresh/${name} 4321:4321\n`)
          .join(""),
      );

      yield* output("ln -s /tmp there; ln -s /tmp/nowhere nowhere; echo x > plain");
      for (const above of ["there", "nowhere", "plain"]) {
        const linked = `${root}/${above}/project`;
        for (const refused of [
          file({ kind: "write", path: `${linked}/a`, content: "x", encoding: "utf8" }, [
            linked,
          ]).pipe(Effect.asVoid),
          run(
            { kind: "exec", command: "pwd", cwd: linked, detached: false },
            { roots: [linked] },
          ).pipe(Effect.asVoid),
        ])
          assert.deepInclude(yield* Effect.flip(refused), {
            code: "denied",
            reason: "roots",
          });
      }
      assert.equal(yield* output("ls -d /tmp/project /tmp/nowhere 2>/dev/null"), "");

      const change = {
        kind: "write",
        path: `${fresh}/a.txt`,
        content: "y",
        encoding: "utf8",
      } as const;
      for (const [operation, code, reason] of [
        [{ ...change, expectedDigest: null }, "request_conflict", "digest"],
        [{ ...change, encoding: "base64" }, "invalid_request", "protocol"],
        [{ ...change, path: `${fresh}/none/a.txt` }, "not_found", "workspace"],
        [{ ...change, path: `${fresh}/.env` }, "denied", "withheld"],
        [{ kind: "patch", cwd: fresh, patch: lines }, "request_conflict", "digest"],
      ] as const)
        assert.deepInclude(yield* Effect.flip(file(operation, [fresh])), { code, reason });

      const captured = yield* channel.request(message({ kind: "capture", revision: 1 }, at));
      assert(captured.kind === "manifest");
      const restore = message({ kind: "restore", revision: 1, manifest: captured.digest }, at);
      assert.equal((yield* Effect.flip(channel.request(restore))).code, "busy");
      yield* output(`rm -r ${fresh}`);
      yield* run({ kind: "exec", command: "true", cwd: fresh, detached: false }, at);
      yield* channel.request(message(restore.command, at));
      assert.equal(yield* output(`cat ${fresh}/a.txt`), "x\n");

      const terminal = yield* run({ kind: "terminal", cwd: root, columns: 80, rows: 24 });
      const typed = 'echo "[$(whoami)]" > "$(tty)"; exit\n';
      yield* channel.request(
        message({
          kind: "terminal",
          jobId: terminal.jobId,
          action: { kind: "input", data: typed },
        }),
      );
      const shown = text(yield* Stream.runCollect(events(terminal.jobId)));
      assert.include(shown, "[t3-job]");
    }),
  );

  it.effect.skipIf(!canBeRoot)("as root, keeps the threads in a sandbox apart", () =>
    Effect.gen(function* () {
      const { channel } = yield* rootWorker;
      const [one, other] = ["t3-0000000a", "t3-0000000b"].map((name) =>
        client(channel, `/home/${name}/project`),
      );
      assert(one && other);
      const output = Effect.fn(function* (thread: typeof one, command: string) {
        const { status } = yield* thread.exec(`{ ${command}; } 2>&1`);
        assert(status.state === "exited");
        return status.output?.stdout ?? "";
      });
      const [mine, theirs] = yield* Effect.all(
        [output(one, "id -un; echo $HOME $USER"), output(other, "id -un; echo $HOME $USER")],
        { concurrency: 2 },
      );
      assert.equal(mine, "t3-0000000a\n/home/t3-0000000a t3-0000000a\n");
      assert.equal(theirs, "t3-0000000b\n/home/t3-0000000b t3-0000000b\n");

      const service = { kind: "service", cwd: one.root, port: 4311 } as const;
      const command = "echo $$ > pid; exec sleep 60";
      const running = yield* one.run({ ...service, command });
      assert.equal(running.status.state, "running");
      assert.deepInclude(
        yield* Effect.flip(other.run({ ...service, cwd: other.root, command: "true" })),
        { code: "busy", reason: "job" },
      );
      // Anyone may listen on the same number at the other address of `localhost`.
      const page = (host: string, says: string) =>
        `exec node -e 'require("net").createServer((s) => s.end("${says}")).listen(4312, "${host}", () => require("fs").writeFileSync("../up", ""))'`;
      const mineUp = yield* one.run({ ...service, port: 4312, command: page("::1", "mine") });
      yield* other.exec(page("127.0.0.1", "theirs"), { detached: true });
      const up = "while [ ! -e ../up ]; do sleep 0.1; done";
      yield* Effect.all([one.exec(up), other.exec(up)]);
      const tunnel = { kind: "tunnel", serviceJobId: mineUp.jobId, port: 4312 } as const;
      const shown = yield* channel
        .tunnel(one.message(tunnel), Stream.never)
        .pipe(Stream.runCollect);
      assert.equal(Buffer.concat(shown).toString(), "mine");

      const folders = ["/tmp", "/var/tmp", "/dev/shm"];
      yield* output(
        one,
        `echo secret > a.txt; for at in ${folders.join(" ")}; do echo x > $at/x; done`,
      );
      const pid = (yield* output(one, "cat pid")).trim();
      for (const attempt of [
        `cat ${one.root}/a.txt`,
        `ls /home/t3-0000000a`,
        `touch ${one.root}/b.txt`,
        "ls /var/lib/t3-tmp/t3-0000000a",
        `kill -9 ${pid}`,
        `cat /proc/${pid}/environ`,
      ])
        assert.match(
          yield* output(other, `${attempt} && echo ALLOWED`),
          /denied|not permitted/i,
          attempt,
        );
      assert.equal(yield* output(other, `ls -A ${folders.join(" ")} | grep x`), "");
      assert.equal(
        yield* output(one, `cat ${folders.map((at) => `${at}/x`).join(" ")}`),
        "x\nx\nx\n",
      );
      const groups = "/sys/fs/cgroup/t3-compute";
      assert.equal(
        yield* output(
          other,
          `grep -ow cpu ${groups}/cgroup.subtree_control; cat ${groups}/t3-*/cpu.weight; cat ${groups}/t3-*/*/cgroup.procs | grep -xc ${pid}`,
        ),
        "cpu\n100\n100\n1\n",
      );
      const inspect = one.message({ kind: "inspect", jobId: running.jobId });
      assert.nestedPropertyVal(yield* channel.request(inspect), "status.state", "running");

      const read = { kind: "read", path: `${one.root}/a.txt`, offset: 0 } as const;
      const dispatch = { kind: "dispatch", operation: read } as const;
      for (const roots of [[other.root], [one.root, other.root], ["/home/t3-0000000a"]])
        assert.deepInclude(yield* Effect.flip(channel.request(one.message(dispatch, { roots }))), {
          code: "denied",
          reason: "roots",
        });
      assert.equal((yield* channel.request(one.message(dispatch))).kind, "content");
      const publish = { ...dispatch, toPublish: true } as const;
      assert.deepInclude(yield* channel.request(one.message(publish)), { content: "secret\n" });
      assert.equal((yield* Effect.flip(channel.request(other.message(publish)))).reason, "roots");

      yield* output(other, `ln -s ${one.root}/a.txt link; echo x > b.txt`);
      const at = { workspaceId: ComputeWorkspaceId.make("other") };
      const captured = yield* channel.request(
        other.message({ kind: "capture", revision: 1, leaveOut: "unapproved" }, at),
      );
      assert(captured.kind === "manifest");
      yield* output(other, "rm -r ../project");
      yield* channel.request(
        other.message({ kind: "restore", revision: 1, manifest: captured.digest }, at),
      );
      assert.equal(yield* output(other, "stat -c %U b.txt; ls"), "t3-0000000b\nb.txt\n");

      const { digest } = captured;
      yield* channel.request(
        other.message({ kind: "attach", name: "note.txt", digest, sizeBytes: 1 }, at),
      );
      const attached = { ...read, path: "/opt/t3-compute/attachments/note.txt" };
      const readAttached = (thread: typeof one) =>
        channel.request(thread.message({ kind: "dispatch", operation: attached }));
      assert.equal((yield* readAttached(other)).kind, "content");
      assert.equal((yield* Effect.flip(readAttached(one))).code, "not_found");
      const attachment = { kind: "dispatch", operation: attached, toPublish: true } as const;
      assert.equal(
        (yield* Effect.flip(channel.request(other.message(attachment)))).reason,
        "roots",
      );

      const freeze = `import os, signal
while True:
  for pid in filter(str.isdigit, os.listdir("/proc")):
    try:
      if open(f"/proc/{pid}/comm").read() == "git\\n":
        os.kill(int(pid), signal.SIGSTOP)
        open("frozen", "w")
    except OSError: pass`;
      yield* one.exec(`exec python3 -c '${freeze}'`, { detached: true });
      const save = { kind: "capture", revision: 2, leaveOut: "unapproved" } as const;
      yield* channel.request(one.message(save)).pipe(Effect.ignore, Effect.forkScoped);
      yield* one.exec("while [ ! -e frozen ]; do sleep 0.1; done");
      const saved = yield* channel.request(other.message(save, at));
      assert(saved.kind === "manifest");

      const fetched = Effect.fn(function* (id: string) {
        const blob = yield* channel.request(
          other.message({ kind: "fetchBlob", digest: id, offset: 0 }, at),
        );
        assert(blob.kind === "blob" && blob.final);
        return blob.base64;
      });
      const manifest = readManifest(Buffer.from(yield* fetched(saved.digest), "base64"));
      const parts = manifest.entries.flatMap(({ value }) =>
        value.kind === "file" ? [value.digest] : [],
      );
      const copied = Effect.fn(function* (name: string) {
        const as = { workspaceId: ComputeWorkspaceId.make(name) };
        for (const id of [saved.digest, ...manifest.bases.map((base) => base.treeDigest), ...parts])
          yield* channel.request(
            other.message(
              { kind: "stageBlob", digest: id, offset: 0, base64: yield* fetched(id), final: true },
              as,
            ),
          );
        yield* channel.request(
          other.message({ kind: "restore", revision: 2, manifest: saved.digest }, as),
        );
        return as;
      });
      const empty = { kind: "empty", saved: null } as const;
      yield* output(other, "rm -rf ../project");
      const unused = yield* copied("unused");
      yield* output(other, "mkdir -p closed/in; echo x > closed/in/x; chmod 0 closed");
      yield* channel.request(other.message(empty, unused));
      assert.equal(yield* output(other, "ls -A"), "");

      const swapping = yield* copied("swapping");
      yield* output(other, `echo own > a.txt; ln -s ${one.root} ../link`);
      const swap = `import ctypes
libc = ctypes.CDLL(None)
while True: libc.renameat2(-100, b"${other.root}", -100, b"/home/t3-0000000b/link", 2)`;
      yield* other.exec(`exec python3 -c '${swap}'`, { detached: true });
      const seen = yield* Effect.forEach(
        Array.from({ length: 200 }),
        () => output(other, "cat a.txt").pipe(Effect.orElseSucceed(() => "")),
        { concurrency: 8 },
      );
      assert.include(seen, "own\n");
      assert.notInclude(seen.join(""), "secret");

      // What it deletes can be swapped for a link to another thread's files at any moment.
      yield* channel.request(other.message(empty, swapping)).pipe(Effect.retry({ times: 5 }));
      assert.equal(yield* output(one, "cat a.txt /tmp/x"), "secret\nx\n");
    }),
  );
});
