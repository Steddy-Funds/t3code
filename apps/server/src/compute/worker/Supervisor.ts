// Runs inside the sandbox, and as the process adapter on a raw host. It owns every process it
// starts, so an exit is reported once nothing the job started is left. Where that can't be known,
// or a stop can't achieve it, the job's output says so.
// oxlint-disable effecttsgo/node-builtin-import -- Jobs need their own process group, and exit proof needs the raw child events.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeUtil from "node:util";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  type ComputeExitProof,
  type ComputeFailure,
  type ComputeInlineOperation,
  type ComputeJobEvent,
  type ComputeJobId,
  type ComputeProcessOperation,
  type ComputeTargetRef,
  type ComputeWorkerCommand,
  type ComputeWorkerContext,
  type ComputeWorkerJobStatus,
  type ComputeWorkerRequest,
  type ComputeWorkerResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import type { ComputeGuestWorkspace, ComputeWorkerChannel } from "../ComputePorts.ts";
import {
  failure,
  fingerprint,
  isFailure,
  MAX_OUTPUT_CHARS,
  OUTPUT_CHARS,
  outOfMemoryText,
  sameTarget,
} from "../Core.ts";
import { publicRoute } from "../../htmlRender/publicProxy.ts";
import { attachmentsDirectory } from "../workspace/Attach.ts";
import { inFolder } from "../workspace/Git.ts";
import { files, inside, resolvePath, rootDirectory } from "./Files.ts";
import { listenerOf, makeListeners } from "./Listeners.ts";
import {
  asAccount,
  JOB_MARKER,
  jobProcesses,
  limited,
  makeJobGroup,
  signalProcess,
  takeSample,
  type JobAccount,
  type JobGroup,
} from "./Processes.ts";

// Output kept for replay, per job and over all jobs together.
const JOB_BYTES = 8 * 1024 * 1024;
const TOTAL_BYTES = 64 * 1024 * 1024;
const EVENT_CHARS = 64 * 1024;
const MAX_SENT_CHARS = 256 * 1024;
const MAX_JOBS = 64;
const MAX_FINISHED = 256;
// How long pipes may stay open after the last process that can be found, and how often a stop
// tries to kill what is left. After that the job ends, and says that something may still run.
const HIDDEN_MS = 2000;
const KILL_ROUNDS = 12;
// A longer command is still running, not failed: the caller gets its handle and follows it.
const FOREGROUND = "2 minutes";

// Only what a shell needs to find its tools and reach the network. T3, provider and login
// variables of the hosting process never reach a job.
const ENVIRONMENT =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TZ|TMPDIR|(?:https?|no|all)_proxy|(?:HTTPS?|NO|ALL)_PROXY|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS|NODE_USE_ENV_PROXY|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/;

// A command on the user's own machine also finds what their tools there use: the session, the
// Docker context and the SSH agent. A sandbox can have these too, and its jobs must not see them.
const MACHINE_ENVIRONMENT =
  /^(?:XDG_[A-Z_]+|DBUS_SESSION_BUS_ADDRESS|SSH_AUTH_SOCK|DOCKER_(?:HOST|CONTEXT|CONFIG))$/;

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
// `realpath -m` also resolves a link that leads nowhere yet.
const MAKE_ROOT = '[ "$(realpath -m -- "$0")" = "$0" ] && mkdir -p -- "$0"';

/** Makes the granted root that holds `path`, which is missing until a sandbox's first operation. */
const makeRoot = (account: JobAccount, roots: readonly string[], path: string) =>
  Effect.tryPromise({
    try: async () => {
      const absolute = resolvePath(roots, path, true);
      for (const root of roots.filter((candidate) => inside(candidate, absolute))) {
        if (await NodeFSP.lstat(root).catch(() => null)) continue;
        // Jobs can swap the folders above it at any time, so this has only a job's rights.
        const [file, ...args] = asAccount(account, ["sh", "-c", MAKE_ROOT, root]);
        await exec(file, args);
      }
    },
    catch: (error) => (isFailure(error) ? error : failure("denied", "roots")),
  });

/**
 * For a command that may leave programs running, which then stay: a stop ends only the command.
 * `end` hears whether it was stopped, before anyone hears that it ended.
 */
export interface CommandHold {
  readonly begin: Effect.Effect<void, ComputeFailure>;
  readonly end: (stopped: boolean) => Effect.Effect<void>;
}

type ProcessCommand = Extract<ComputeWorkerCommand, { kind: "dispatch"; jobId: ComputeJobId }>;

interface Job {
  readonly marker: string;
  readonly context: ComputeWorkerContext;
  readonly requestDigest: string;
  readonly kind: ComputeProcessOperation["kind"];
  readonly port: number | null;
  readonly events: ComputeJobEvent[];
  readonly waiting: Set<() => void>;
  readonly finished: Deferred.Deferred<void>;
  readonly hold: CommandHold | null;
  retained: number;
  dropped: boolean;
  sequence: number;
  pid: number;
  group: JobGroup | null;
  leader: { readonly exitCode: number | null; readonly signal: string | null } | null;
  closed: boolean;
  child: NodeChildProcess.ChildProcess | null;
  stopping: boolean;
  /** A stop has done all it can. */
  overdue: boolean;
  pty: PtyAdapter.PtyProcess | null;
  exit: ComputeExitProof | null;
}

// What an event takes in memory: two bytes a character at most, and the objects around them.
const eventBytes = (event: ComputeJobEvent) =>
  event.kind === "output" ? 2 * event.data.length + 256 : 0;

/** Drops a job's oldest output until at most `bytes` are kept. Its exit always stays. */
function trim(job: Job, bytes: number) {
  let count = 0;
  while (job.retained > bytes) {
    const oldest = job.events[count++];
    if (!oldest) break;
    job.retained -= eventBytes(oldest);
  }
  if (!count) return;
  job.events.splice(0, count);
  job.dropped = true;
}

function wake(job: Job) {
  const checks = [...job.waiting];
  job.waiting.clear();
  for (const check of checks) check();
}

const waitFor = (job: Job, ready: () => boolean) =>
  Effect.callback<void>((resume) => {
    const check = () => {
      if (ready()) resume(Effect.void);
      else job.waiting.add(check);
    };
    check();
    return Effect.sync(() => job.waiting.delete(check));
  });

function commandOutput(job: Job, chars: number) {
  const collect = (wanted: "stdout" | "stderr") => {
    const text = job.events
      .map((event) => (event.kind === "output" && event.channel === wanted ? event.data : ""))
      .join("");
    return { text: text.slice(-chars).toWellFormed(), cut: text.length > chars };
  };
  const stdout = collect("stdout");
  const stderr = collect("stderr");
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    truncated: job.dropped || stdout.cut || stderr.cut,
  };
}

/** Nothing is left that a stop may end. */
const isOver = ({ exit, hold, leader, stopping }: Job) =>
  exit !== null || (hold !== null && leader !== null && !stopping);

const status = (job: Job, chars = job.exit ? MAX_SENT_CHARS : 0): ComputeWorkerJobStatus => {
  const output =
    chars && job.kind !== "terminal"
      ? { output: commandOutput(job, Math.min(chars, MAX_SENT_CHARS)) }
      : {};
  return job.exit
    ? { state: "exited", exit: job.exit, ...output }
    : { state: "running", handle: `pid:${job.pid}`, ...output };
};

export interface JobHome {
  /** Runs every job in it. */
  readonly account: JobAccount;
  /** Serves files and connections instead of this process, which may hold more rights than a job. */
  readonly helper: Pick<ComputeWorkerChannel, "request" | "tunnel">;
}

export interface SupervisorOptions {
  readonly target: ComputeTargetRef | null;
  readonly environment: NodeJS.ProcessEnv;
  /** Tells each job its thread under this name, as T3 tells an agent that runs here. */
  readonly threadVariable?: string;
  /** Whose roots these are. Refuses roots that aren't below the home of one account. */
  readonly accounts?: (roots: readonly string[]) => Effect.Effect<JobHome, ComputeFailure>;
  /** The version of the image's own Node. */
  readonly node?: string | undefined;
  /** Handles capture, restore, blobs and skill installation. */
  readonly workspace?: ComputeGuestWorkspace;
  /** Reads from the skill bundle installed for the request's workspace. */
  readonly skill?: (
    context: ComputeWorkerContext,
    operation: Extract<ComputeInlineOperation, { kind: "skill" }>,
  ) => Effect.Effect<ComputeWorkerResult, ComputeFailure>;
}

/**
 * Starts the job supervisor. Closing the scope kills every job it started. `principal` separates
 * callers that share one supervisor: none can see or stop another's jobs.
 */
export const makeSupervisor = Effect.fn("ComputeWorker.supervisor")(function* (
  options: SupervisorOptions,
) {
  const platform = yield* HostProcess.Platform;
  const ptys = yield* PtyAdapter.PtyAdapter;
  const scope = yield* Effect.scope;
  const jobs = new Map<string, Job>();
  const listeners = makeListeners();
  const bindings = new Map<ThreadId, number>();
  const environment = Object.fromEntries(
    Object.entries(options.environment).filter(
      ([name]) =>
        ENVIRONMENT.test(name) || (options.target === null && MACHINE_ENVIRONMENT.test(name)),
    ),
  );

  const push = (job: Job, channel: "stdout" | "stderr" | "pty", text: string) => {
    if (job.exit) return;
    for (let at = 0; at < text.length; at += EVENT_CHARS) {
      const data = text.slice(at, at + EVENT_CHARS);
      const event = { kind: "output", sequence: ++job.sequence, channel, data } as const;
      job.events.push(event);
      job.retained += eventBytes(event);
    }
    trim(job, JOB_BYTES);
    const all = [...jobs.values()];
    let excess = all.reduce((sum, { retained }) => sum + retained, 0) - TOTAL_BYTES;
    while (excess > 0) {
      // Finished jobs are in the order they ended. Those of the thread that prints come first.
      const finished = all.filter((candidate) => candidate.exit && candidate.retained > 0);
      const from =
        finished.find(({ context }) => context.threadId === job.context.threadId) ??
        finished[0] ??
        all.reduce((most, candidate) => (candidate.retained > most.retained ? candidate : most));
      const before = from.retained;
      trim(from, Math.max(0, before - excess));
      excess -= before - from.retained;
    }
    wake(job);
  };

  const alive = (job: Job) =>
    Effect.tryPromise({
      try: () => job.group?.processes() ?? jobProcesses(platform, job.marker, job.pid),
      catch: () => failure("unavailable", "job"),
    });

  const signalAll = (job: Job, signal: NodeJS.Signals) => {
    const { group } = job;
    if (group && signal === "SIGKILL")
      return Effect.promise(() => group.kill().catch(() => undefined));
    return alive(job).pipe(
      Effect.map((live) => {
        for (const pid of live) signalProcess(pid, signal);
      }),
      Effect.ignore,
    );
  };

  // Repeats, so a process that forks during the scan is caught next time.
  const stopProcesses = Effect.fn("ComputeWorker.stopProcesses")(function* (job: Job) {
    if (job.stopping) return;
    job.stopping = true;
    // Interactive shells ignore SIGTERM. A closing terminal sends them SIGHUP.
    if (job.kind === "terminal") yield* signalAll(job, "SIGHUP");
    yield* signalAll(job, "SIGTERM");
    yield* Effect.sleep("2 seconds");
    for (let round = 0; round < KILL_ROUNDS && !job.exit; round++) {
      yield* signalAll(job, "SIGKILL");
      yield* Effect.sleep("250 millis");
    }
    job.overdue = true;
    wake(job);
  });
  const stop = (job: Job) =>
    isOver(job) ? Effect.void : stopProcesses(job).pipe(Effect.forkIn(scope), Effect.asVoid);

  const settle = Effect.fn("ComputeWorker.settle")(function* (key: string, job: Job) {
    yield* waitFor(job, () => job.leader !== null || job.overdue);
    const { group } = job;
    let hiddenSince: number | null = null;
    let gone = isOver(job);
    // Only its last output is awaited. What it left running can keep the pipes open for good.
    for (let tries = 0; gone && !job.closed && tries < 5; tries++)
      yield* Effect.sleep("100 millis");
    while (!gone && !job.overdue) {
      const live = yield* alive(job).pipe(Effect.option);
      const none = Option.isSome(live) && live.value.length === 0;
      // An open pipe means a descendant the scan can't see still holds it. A group misses none.
      gone = none && (job.closed || group !== null);
      if (none && job.closed) break;
      const now = yield* Clock.currentTimeMillis;
      hiddenSince = none ? (hiddenSince ?? now) : null;
      if (hiddenSince !== null && now - hiddenSince >= HIDDEN_MS) break;
      yield* Effect.sleep("200 millis");
    }
    const channel = job.kind === "terminal" ? "pty" : "stderr";
    if (!gone) push(job, channel, "\nSomething this command started may still be running.\n");
    const outOfMemory =
      group && (yield* Effect.promise(() => group.outOfMemory().catch(() => null)));
    if (outOfMemory) {
      job.stopping = true;
      push(job, channel, `\nStopped: ${outOfMemoryText(outOfMemory)}\n`);
    }
    if (group) yield* Effect.promise(() => group.remove().catch(() => undefined));
    if (job.hold) yield* job.hold.end(job.stopping);
    const { exitCode, signal } = job.leader ?? { exitCode: null, signal: null };
    job.exit = {
      kind: job.stopping ? "terminated" : "exited",
      confirmedAtMs: yield* Clock.currentTimeMillis,
      exitCode: job.stopping ? null : exitCode,
      signal: job.stopping ? (signal ?? "SIGTERM") : signal,
      ...(outOfMemory && { outOfMemory }),
    };
    job.events.push({ kind: "exit", sequence: ++job.sequence, exit: job.exit });
    // What goes on after a normal end may still write, so only a stop takes its output away.
    for (const [index, pipe] of (job.child?.stdio ?? []).entries())
      if (job.stopping || index === 3) pipe?.destroy();
    // Keeps finished jobs in the order they ended.
    if (jobs.delete(key)) jobs.set(key, job);
    wake(job);
    yield* Deferred.succeed(job.finished, undefined);
  });

  const enforce = Effect.fn("ComputeWorker.enforce")(function* (job: Job, expiresAtMs: number) {
    while (!job.exit) {
      const left = expiresAtMs - (yield* Clock.currentTimeMillis);
      if (left <= 0) return yield* stop(job);
      yield* Effect.sleep(Math.min(left, 60_000));
    }
  });

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [...jobs.values()].filter((job) => !isOver(job)),
      (job) =>
        signalAll(job, "SIGKILL").pipe(Effect.repeat({ times: 3, schedule: Schedule.spaced(50) })),
      { concurrency: "unbounded", discard: true },
    ),
  );

  const freePort = Effect.fn("ComputeWorker.freePort")(function* (own: Job, port: number) {
    for (const job of jobs.values())
      if (job !== own && !job.exit && job.port === port) return false;
    const used = yield* connect(port).pipe(Effect.scoped, Effect.option);
    return Option.isNone(used);
  });

  const start = Effect.fn("ComputeWorker.start")(function* (
    job: Job,
    { operation, resources, environment: savedValues }: ProcessCommand,
    account: JobAccount | undefined,
  ) {
    const { roots } = job.context;
    // Without limits there is no control group to hold it.
    if (account && !resources) return yield* failure("invalid_request", "quota");
    if (account) yield* makeRoot(account, roots, operation.cwd);
    const cwd = yield* Effect.tryPromise({
      try: async () => {
        // Raw exec is a shell as the host user, so its roots limit file operations only.
        if (resources) return await rootDirectory(roots, operation.cwd);
        const absolute = NodePath.resolve(roots[0] ?? "/", operation.cwd);
        if (!(await NodeFSP.stat(absolute)).isDirectory()) throw failure("denied", "roots");
        return absolute;
      },
      catch: (error) => (isFailure(error) ? error : failure("not_found", "workspace")),
    });
    if (operation.kind === "service" && !(yield* freePort(job, operation.port)))
      return yield* failure("busy", "job");
    const shell = yield* Effect.tryPromise({
      try: () => NodeFSP.access("/bin/bash"),
      catch: () => failure("not_found"),
    }).pipe(
      Effect.as("/bin/bash"),
      Effect.orElseSucceed(() => "/bin/sh"),
    );
    const wanted: [string, ...string[]] =
      operation.kind === "git"
        ? ["git", ...operation.args]
        : operation.kind === "terminal"
          ? [shell, "-l"]
          : [shell, "-c", operation.command];
    let plain = account
      ? asAccount(
          account,
          inFolder(cwd, ["env", `PATH=${account.home}/.local/bin:${account.path}`, ...wanted]),
        )
      : wanted;
    const startsIn = account ? "/" : cwd;
    // The terminal device belongs to whoever opened it, and programs like tmux open it by name.
    if (account && operation.kind === "terminal")
      plain = ["sh", "-c", 'chown "$0" "$(tty)" && exec "$@"', String(account.uid), ...plain];
    if (resources)
      plain = yield* Effect.tryPromise({
        try: async () => {
          const held = await limited(plain, resources);
          if (!account) return held;
          job.group = await makeJobGroup(account.name, job.marker, resources.memoryBytes);
          return job.group.enter(held);
        },
        catch: () => failure("unavailable", "quota"),
      });
    const [file, ...args] = plain;
    const env = {
      ...environment,
      ...(account && { HOME: account.home, USER: account.name, LOGNAME: account.name }),
      // Compose names its containers and volumes after the folder, which is `project` for each account.
      ...(account?.docker !== undefined && { COMPOSE_PROJECT_NAME: account.name }),
      ...savedValues,
      [JOB_MARKER]: job.marker,
      ...(options.threadVariable && { [options.threadVariable]: job.context.threadId }),
      ...(operation.kind === "git" ? { GIT_TERMINAL_PROMPT: "0" } : {}),
      ...(operation.kind === "service" ? { PORT: String(operation.port) } : {}),
    };
    if (operation.kind === "terminal") {
      const pty = yield* ptys
        .spawn({
          shell: file,
          args,
          cwd: startsIn,
          cols: operation.columns,
          rows: operation.rows,
          env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor" },
        })
        .pipe(Effect.mapError(() => failure("unavailable", "job")));
      job.pid = pty.pid;
      job.pty = pty;
      pty.onData((data) => push(job, "pty", data));
      pty.onExit(({ exitCode, signal }) => {
        job.leader = { exitCode, signal: signal ? String(signal) : null };
        job.closed = true;
        wake(job);
      });
      return;
    }
    const input = operation.kind === "exec" ? operation.stdin : undefined;
    yield* Effect.callback<void>((resume) => {
      const child = NodeChildProcess.spawn(file, args, {
        cwd: startsIn,
        env,
        detached: true,
        // Descendants inherit the last pipe, and `close` waits for it. So without a control group,
        // one that hides from the process scan is noticed, unless it closes the pipe itself.
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe", "pipe"],
      });
      job.child = child;
      const held = child.stdio[3];
      if (held && "resume" in held) held.on("error", () => undefined).resume();
      for (const channel of ["stdout", "stderr"] as const) {
        const decoder = new NodeStringDecoder.StringDecoder("utf8");
        child[channel]?.on("data", (data: Buffer) => push(job, channel, decoder.write(data)));
      }
      child.once("spawn", () => {
        job.pid = child.pid ?? 0;
        // A command may exit without reading its input.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(input);
        resume(Effect.void);
      });
      child.once("error", () => {
        if (job.pid) return;
        push(job, "stderr", `${NodePath.basename(file)}: command could not be started\n`);
        job.leader = { exitCode: 127, signal: null };
        job.closed = true;
        resume(Effect.void);
      });
      child.once("exit", (exitCode, signal) => {
        job.leader = { exitCode, signal };
        wake(job);
      });
      child.once("close", () => {
        job.closed = true;
      });
    });
  });

  const launch = Effect.fn("ComputeWorker.launch")(function* (
    key: string,
    request: ComputeWorkerRequest,
    command: ProcessCommand,
    account: JobAccount | undefined,
    hold: CommandHold | null,
  ) {
    const { operation, jobId, expiresAtMs } = command;
    const requestDigest = fingerprint([request.context, command]);
    const existing = jobs.get(key);
    if (existing) {
      if (existing.requestDigest !== requestDigest)
        return yield* failure("request_conflict", "idempotency");
      return existing;
    }
    if (platform === "win32") return yield* failure("unsupported_surface", "job");
    if (expiresAtMs <= (yield* Clock.currentTimeMillis)) return yield* failure("denied", "expired");
    const finished = [...jobs].filter(([, job]) => job.exit);
    if (jobs.size - finished.length >= MAX_JOBS) return yield* failure("busy", "quota");
    for (const [old] of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED)))
      jobs.delete(old);
    const job: Job = {
      marker: fingerprint([key, jobId, requestDigest]),
      context: request.context,
      requestDigest,
      kind: operation.kind,
      port: operation.kind === "service" ? operation.port : null,
      events: [],
      waiting: new Set(),
      finished: yield* Deferred.make<void>(),
      hold,
      retained: 0,
      dropped: false,
      sequence: 0,
      pid: 0,
      group: null,
      leader: null,
      closed: false,
      child: null,
      stopping: false,
      overdue: false,
      pty: null,
      exit: null,
    };
    jobs.set(key, job);
    const begun = hold
      ? Effect.andThen(
          hold.begin,
          Effect.tapError(start(job, command, account), () => hold.end(true)),
        )
      : start(job, command, account);
    yield* begun.pipe(
      Effect.tapError(() =>
        Effect.promise(async () => {
          jobs.delete(key);
          await job.group?.remove().catch(() => undefined);
        }),
      ),
    );
    yield* settle(key, job).pipe(Effect.forkIn(scope));
    yield* enforce(job, expiresAtMs).pipe(Effect.forkIn(scope));
    return job;
  }, Effect.uninterruptible);

  const fence = Effect.fn("ComputeWorker.fence")(function* ({
    context,
    command,
  }: ComputeWorkerRequest) {
    const { threadId, bindingRevision } = context;
    const latest = Math.max(bindingRevision, bindings.get(threadId) ?? 0);
    bindings.set(threadId, latest);
    // Following or stopping a job that already runs stays possible after its thread moved on.
    if (["sample", "inspect", "cancel", "events"].includes(command.kind)) return;
    if (command.kind === "terminal" && command.action.kind === "close") return;
    if (bindingRevision < latest) return yield* failure("stale_binding", "workspace");
  });

  const channel = (principal: string, hold: CommandHold | null = null): ComputeWorkerChannel => {
    const keyOf = (jobId: ComputeJobId) => fingerprint([principal, jobId]);
    const own = ({ context }: ComputeWorkerRequest, jobId: ComputeJobId) => {
      const job = jobs.get(keyOf(jobId));
      if (!job) return Effect.succeed(null);
      const { threadId, workspaceId, bindingRevision } = job.context;
      return threadId === context.threadId &&
        workspaceId === context.workspaceId &&
        bindingRevision === context.bindingRevision
        ? Effect.succeed(job)
        : Effect.fail(failure("denied", "job"));
    };
    const admit = Effect.fn("ComputeWorker.admit")(function* (request: ComputeWorkerRequest) {
      const { accounts, target } = options;
      if (target && !sameTarget(target, request.target))
        return yield* failure("denied", "generation");
      const home =
        accounts && request.command.kind !== "sample"
          ? yield* accounts(request.context.roots)
          : undefined;
      yield* fence(request);
      return home;
    });

    const request = Effect.fn("ComputeWorker.request")(function* (
      message: ComputeWorkerRequest,
    ): Effect.fn.Return<ComputeWorkerResult, ComputeFailure> {
      const home = yield* admit(message);
      const { command, context } = message;
      switch (command.kind) {
        case "sample": {
          const now = yield* Clock.currentTimeMillis;
          return {
            kind: "sample",
            sample: yield* Effect.tryPromise({
              try: async () => ({
                ...(await takeSample(options.accounts ? "/home" : (environment.HOME ?? "/"), now)),
                ...(options.node && { node: options.node }),
              }),
              catch: () => failure("unavailable", "stale_sample"),
            }),
          };
        }
        case "dispatch": {
          if ("jobId" in command) {
            const job = yield* launch(keyOf(command.jobId), message, command, home?.account, hold);
            const { operation } = command;
            const background =
              operation.kind === "terminal" ||
              operation.kind === "service" ||
              (operation.kind === "exec" && operation.detached);
            if (!background)
              yield* Deferred.await(job.finished).pipe(Effect.timeoutOption(FOREGROUND));
            // Whoever waited gets what there is, also when it isn't done.
            const running = background ? 0 : OUTPUT_CHARS;
            const chars = job.exit ? MAX_OUTPUT_CHARS : running;
            return { kind: "job", jobId: command.jobId, status: status(job, chars) };
          }
          const { operation } = command;
          if (home && (operation.kind === "write" || operation.kind === "patch"))
            yield* makeRoot(
              home.account,
              context.roots,
              operation.kind === "write" ? operation.path : operation.cwd,
            );
          if (operation.kind !== "skill")
            // Served here only by the file helper, which has just a job's rights.
            return yield* (
              home?.helper.request(message) ??
              files(
                context.roots,
                operation,
                command.toPublish ? {} : { jobRights: true, attachments: attachmentsDirectory },
              )
            );
          if (!options.skill) return yield* failure("unavailable", "skill_bundle");
          return yield* options.skill(context, operation);
        }
        case "inspect":
        case "cancel": {
          const { jobId } = command;
          const job = yield* own(message, jobId);
          if (!job) return { kind: "job", jobId, status: { state: "unknown" } };
          if (command.kind === "cancel") {
            yield* stop(job);
            yield* Deferred.await(job.finished).pipe(Effect.timeoutOption("10 seconds"));
          }
          return { kind: "job", jobId, status: status(job, command.output) };
        }
        case "terminal": {
          const job = yield* own(message, command.jobId);
          if (!job?.pty || job.exit || job.leader) return yield* failure("unavailable", "job");
          const { action } = command;
          const { pty } = job;
          if (action.kind === "close") yield* stop(job);
          else
            yield* Effect.try({
              try: () =>
                action.kind === "input"
                  ? pty.write(action.data)
                  : pty.resize(action.columns, action.rows),
              catch: () => failure("unavailable", "job"),
            });
          return { kind: "ack" };
        }
        case "deliver":
        case "start":
          return yield* failure("unsupported_surface", "workspace");
        case "events":
        case "tunnel":
        case "connect":
        case "listen":
        case "accept":
        case "machinePort":
          return yield* failure("invalid_request", "protocol");
        default:
          if (!options.workspace) return yield* failure("unsupported_surface", "workspace");
          return yield* options.workspace({ ...message, command }, home?.account);
      }
    });

    const events = (message: ComputeWorkerRequest) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* admit(message);
          const { command } = message;
          if (command.kind !== "events") return yield* failure("invalid_request", "protocol");
          const job = yield* own(message, command.jobId);
          if (!job) return yield* failure("not_found", "job");
          return Stream.paginate(command.after, (after) =>
            Effect.gen(function* () {
              yield* waitFor(job, () => job.exit !== null || job.sequence > after);
              const next = job.events.filter((event) => event.sequence > after);
              const last = next.at(-1);
              return [
                next,
                last && last.kind !== "exit" ? Option.some(last.sequence) : Option.none<number>(),
              ] as const;
            }),
          );
        }),
      );

    const reach = Effect.fnUntraced(function* (
      message: ComputeWorkerRequest,
      account: JobAccount | undefined,
    ) {
      const { command } = message;
      if (command.kind === "connect") return yield* connectPublic(command.host, command.port);
      if (command.kind !== "tunnel") return yield* failure("invalid_request", "protocol");
      const job = yield* own(message, command.serviceJobId);
      if (!job || job.exit || job.port !== command.port) return yield* failure("denied", "job");
      // With Docker a container's port belongs to root, and the accounts aren't kept apart anyway.
      return yield* connect(command.port, account?.docker === undefined ? account?.uid : undefined);
    });

    const tunnel: ComputeWorkerChannel["tunnel"] = (message, outgoing) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const home = yield* admit(message);
          const { command } = message;
          if (command.kind === "connect" && home) return home.helper.tunnel(message, outgoing);
          if (command.kind === "listen" || command.kind === "accept") {
            // Nobody could be told apart there.
            if (!home) return yield* failure("unsupported_surface", "workspace");
            const { uid } = home.account;
            return command.kind === "listen"
              ? listeners.listen(command.port, uid)
              : listeners.accept(command.port, uid, outgoing);
          }
          const socket = yield* reach(message, home?.account);
          yield* outgoing.pipe(
            Stream.runForEach((chunk) => socket.writer.write(chunk)),
            Effect.ignore,
            Effect.forkScoped,
          );
          const incoming = Stream.paginate(undefined, () =>
            socket.reader.pull.pipe(
              Effect.map(
                (chunks) =>
                  [
                    chunks.map((chunk) =>
                      typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
                    ),
                    Option.some(undefined),
                  ] as const,
              ),
              // The service closing its connection ends the stream; it isn't a transport failure.
              Effect.orElseSucceed(() => [[], Option.none<undefined>()] as const),
            ),
          );
          return message.command.kind === "connect"
            ? Stream.concat(Stream.make(CONNECTED), incoming)
            : incoming;
        }),
      );

    return { request, events, tunnel };
  };

  return { channel };
});

const dial = Effect.fnUntraced(function* (to: Parameters<typeof NodeSocket.makeNet>[0]) {
  const socket = yield* NodeSocket.makeNet({ ...to, openTimeout: "5 seconds" });
  return { reader: yield* socket.reader, writer: yield* socket.writer };
});

const connect = Effect.fn("ComputeWorker.connect")(
  /** With `uid`, only to a program of that account. */
  function* (port: number, uid?: number) {
    const to = Effect.fnUntraced(function* (host: "127.0.0.1" | "::1") {
      if (uid !== undefined && (yield* Effect.promise(() => listenerOf(host, port))) !== uid)
        return yield* failure("denied", "job");
      return yield* dial({ host, port });
    });
    return yield* to("127.0.0.1").pipe(Effect.catch(() => to("::1")));
  },
  Effect.mapError(() => failure("unavailable", "job")),
);

const CONNECTED = Uint8Array.of(0);

const connectPublic = Effect.fn("ComputeWorker.connectPublic")(
  function* (host: string, port: number) {
    const route = yield* Effect.promise(() => publicRoute(host));
    if (!route) return yield* failure("denied", "permission");
    return yield* dial({ ...route, port }).pipe(
      Effect.mapError(() => failure("unavailable", "channel")),
    );
  },
  // Ends before the file helper is taken for frozen: a slow name server says nothing about it.
  Effect.timeoutOrElse({
    duration: "10 seconds",
    orElse: () => Effect.fail(failure("unavailable", "channel")),
  }),
);
