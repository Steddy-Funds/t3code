// oxlint-disable effecttsgo/node-builtin-import -- These tests need real files, sockets and processes.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ComputeJobId,
  ComputeOperationId,
  ComputeTargetId,
  ComputeWorkspaceId,
  ThreadId,
  type ComputeJobEvent,
  type ComputeProcessOperation,
  type ComputeWorkerCommand,
  type ComputeWorkerFrame,
  type ComputeWorkerRequest,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { encodeFrame } from "./Frames.ts";
import { serveWorker } from "./Guest.ts";
import { connectWorker } from "./Host.ts";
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
    options: { ttlMs?: number; memoryBytes?: number } = {},
  ) {
    const jobId = ComputeJobId.make(`job-${++counter}`);
    const result = yield* channel.request(
      message({
        kind: "dispatch",
        operation,
        jobId,
        expiresAtMs: (yield* Clock.currentTimeMillis) + (options.ttlMs ?? 60_000),
        resources: {
          cpuMillicores: 1000,
          memoryBytes: options.memoryBytes ?? 1024 ** 3,
          diskBytes: 1024 ** 3,
        },
      }),
    );
    assert(result.kind === "job" && result.jobId === jobId);
    return { jobId, status: result.status };
  });
  const exec = (command: string, options?: { detached?: boolean; ttlMs?: number }) =>
    run({ kind: "exec", command, cwd: root, detached: options?.detached ?? false }, options);
  const events = (jobId: ComputeJobId, after = 0) =>
    channel.events(message({ kind: "events", jobId, after }));
  return { channel, root, message, run, exec, events };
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
      const outside = yield* run({ kind: "exec", command: "pwd", cwd: "/" }).pipe(Effect.flip);
      assert.deepInclude(outside, { code: "denied", reason: "roots" });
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
    }),
  );

  it.effect("ends a job at its deadline and at its memory limit", () =>
    Effect.gen(function* () {
      const { exec, run, root } = yield* worker;
      const [late, large] = yield* Effect.all(
        [
          exec("sleep 60", { ttlMs: 500 }),
          run(
            { kind: "exec", command: "head -c 300m /dev/zero | tail | sleep 60", cwd: root },
            { memoryBytes: 64 * 1024 * 1024 },
          ),
        ],
        { concurrency: 2 },
      );
      assert(late.status.state === "exited" && large.status.state === "exited");
      assert.equal(late.status.exit.kind, "terminated");
      assert.equal(large.status.exit.kind, "terminated");
      assert.include(large.status.output?.stderr, "more memory than it reserved");
    }),
  );

  it.effect("replays output after a sequence and never runs a job twice", () =>
    Effect.gen(function* () {
      const { channel, message, root, events } = yield* worker;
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
    }),
  );

  it.effect("fences a thread's older bindings but still lets them stop their jobs", () =>
    Effect.gen(function* () {
      const { channel, message, root, exec } = yield* worker;
      const { jobId } = yield* exec("sleep 60", { detached: true });
      const list = { kind: "dispatch", operation: { kind: "list", path: root } } as const;
      yield* channel.request(message(list, { bindingRevision: 2 }));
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
    }),
  );

  it.effect("tunnels only to the reserved port of the running service", () =>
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
      const taken = yield* run({ kind: "service", command: serve, cwd: root, port }).pipe(
        Effect.flip,
      );
      assert.equal(taken.code, "busy");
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

  it.effect("drops the pipe when the guest answers for another target or sends garbage", () =>
    Effect.gen(function* () {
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
    }),
  );
});
