// oxlint-disable-next-line effecttsgo/node-builtin-import -- Signal numbers for the worker's named signals.
import * as NodeOS from "node:os";

import {
  type ComputeExitProof,
  type ComputeFailure,
  type ComputeTerminalAction,
  TerminalComputeError,
  ThreadId,
} from "@t3tools/contracts";
import type { PtyExitEvent, PtyProcess } from "@t3tools/shared/PtyAdapter";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { ComputeService } from "../compute/ComputeService.ts";

type Service = ComputeService["Service"];

/** Where a bound thread's next terminal opens. */
export interface ComputeTerminalTarget {
  readonly key: string;
  readonly bindingRevision: number;
  readonly cwd: string;
}

/** A shell on a worker. Its `pid` only identifies it and never names a process on this host. */
export interface ComputePtyProcess extends PtyProcess {
  readonly close: Effect.Effect<void>;
}

export const isComputePty = (process: PtyProcess | null): process is ComputePtyProcess =>
  process !== null && "close" in process;

const MAX_QUEUED_INPUT = 1024 * 1024;
const MAX_ACTION_INPUT = 256 * 1024;
// Linux PIDs end at 2^22.
let lastPid = 2 ** 30;

const actorFor = (threadId: ThreadId) => ({ kind: "thread", threadId }) as const;

const publicError = (threadId: ThreadId) => (error: ComputeFailure) =>
  new TerminalComputeError({
    threadId,
    code: error.code,
    ...(error.reason === undefined ? {} : { reason: error.reason }),
  });

/** `null` means the thread is not bound. Every other outcome keeps its terminals off this host. */
export const resolveComputeTerminal = Effect.fn("terminal.resolveComputeTerminal")(function* (
  service: Service,
  input: { readonly threadId: string; readonly cwd: string },
): Effect.fn.Return<ComputeTerminalTarget | null, TerminalComputeError> {
  const threadId = ThreadId.make(input.threadId);
  const session = yield* service
    .session(actorFor(threadId), { threadId })
    .pipe(Effect.mapError(publicError(threadId)));
  if (session === null) return null;
  const { target, workspaceId, revision, roots } = session.binding;
  const { cwd } = input;
  return {
    key: `${target.targetId}:${target.generation}:${workspaceId}`,
    bindingRevision: revision,
    // A client that only knows the thread's folder on this host gets the workspace root.
    cwd: roots.some((root) => cwd === root || cwd.startsWith(`${root}/`)) ? cwd : roots[0]!,
  };
});

const coalesce = (actions: Iterable<ComputeTerminalAction>) => {
  const merged: ComputeTerminalAction[] = [];
  for (const action of actions) {
    const last = merged.at(-1);
    if (action.kind === "resize" && last?.kind === "resize") merged.pop();
    if (
      action.kind === "input" &&
      last?.kind === "input" &&
      last.data.length + action.data.length <= MAX_ACTION_INPUT
    )
      merged[merged.length - 1] = { kind: "input", data: last.data + action.data };
    else merged.push(action);
  }
  return merged;
};

/** Starts a shell as a job. Every later call names that job, so none can reach another target. */
export const openComputeTerminal = Effect.fn("terminal.openComputeTerminal")(function* (input: {
  readonly service: Service;
  readonly target: ComputeTerminalTarget;
  readonly threadId: string;
  readonly cols: number;
  readonly rows: number;
  readonly scope: Scope.Scope;
}): Effect.fn.Return<ComputePtyProcess, TerminalComputeError> {
  const { service, target, cols, rows, scope } = input;
  const threadId = ThreadId.make(input.threadId);
  const actor = actorFor(threadId);
  const dispatched = yield* service
    .dispatch(actor, {
      threadId,
      bindingRevision: target.bindingRevision,
      clientRequestId: SecureRandom.uuidV4Unsafe(),
      operation: { kind: "terminal", cwd: target.cwd, columns: cols, rows },
    })
    .pipe(Effect.mapError(publicError(threadId)));
  if (dispatched.kind !== "job")
    return yield* new TerminalComputeError({ threadId, code: "unavailable", reason: "protocol" });

  const job = { threadId, jobId: dispatched.job.jobId };
  const act = (action: ComputeTerminalAction) => service.terminal(actor, { ...job, action });
  const actions = yield* Queue.unbounded<ComputeTerminalAction>();
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyExitEvent) => void>();
  const subscribed = yield* Latch.make();
  const finished = yield* Deferred.make<void>();
  let queuedInput = 0;
  let ended: PtyExitEvent | null = null;

  const finish = (event: PtyExitEvent) => {
    if (ended) return;
    ended = event;
    for (const listener of exitListeners) listener(event);
    Deferred.doneUnsafe(finished, Effect.void);
  };
  const lose = (error: ComputeFailure | null) =>
    finish({
      exitCode: Number.NaN,
      signal: null,
      message: `The sandbox ended this terminal${error ? ` (${error.message})` : ""}.`,
    });
  const exited = ({ kind, exitCode, signal }: ComputeExitProof) => {
    if (kind === "terminated") return lose(null);
    const number = Object.entries(NodeOS.constants.signals).find(([name]) => name === signal)?.[1];
    finish({ exitCode: exitCode ?? Number.NaN, signal: number ?? null });
  };
  const stopJob = act({ kind: "close" }).pipe(
    Effect.timeout("15 seconds"),
    Effect.catch((error) =>
      Effect.logWarning("failed to close a sandbox terminal", { ...job, error: error.message }),
    ),
  );

  const sendActions = Effect.gen(function* () {
    while (true) {
      for (const action of coalesce(yield* Queue.takeAll(actions))) {
        yield* act(action);
        if (action.kind === "input") queuedInput -= action.data.length;
      }
    }
  }).pipe(
    Effect.raceFirst(Deferred.await(finished)),
    // A shell that just exited refuses input too, and its own exit says more.
    Effect.catch((error) =>
      Deferred.await(finished).pipe(
        Effect.timeoutOrElse({
          duration: "2 seconds",
          orElse: () => Effect.sync(() => lose(error)).pipe(Effect.andThen(stopJob)),
        }),
      ),
    ),
  );

  const follow = Effect.gen(function* () {
    yield* subscribed.await;
    let after = 0;
    const error = yield* Stream.suspend(() => service.jobEvents(actor, { ...job, after })).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          after = event.sequence;
          if (event.kind === "exit") return exited(event.exit);
          for (const listener of dataListeners) listener(event.data);
        }),
      ),
      // A dropped pipe resumes on the same job, after the output already shown.
      Effect.retry({
        while: ({ code, reason }) => code === "unavailable" && reason === "channel",
        schedule: Schedule.spaced("1 second"),
        times: 10,
      }),
      Effect.match({ onFailure: (failure) => failure, onSuccess: () => null }),
    );
    if (ended) return;
    const exit = yield* service.job(actor, job).pipe(
      Effect.map((current) => current.exit),
      Effect.orElseSucceed(() => null),
    );
    if (exit) return exited(exit);
    lose(error);
    yield* stopJob;
  });

  yield* Effect.all([follow, sendActions], { concurrency: 2, discard: true }).pipe(
    Effect.forkIn(scope),
  );

  return {
    pid: ++lastPid,
    write: (data) => {
      const text =
        typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (queuedInput + text.length > MAX_QUEUED_INPUT)
        throw new Error("The sandbox is not reading this terminal's input.");
      queuedInput += text.length;
      Queue.offerUnsafe(actions, { kind: "input", data: text });
    },
    resize: (columns, nextRows) => {
      Queue.offerUnsafe(actions, { kind: "resize", columns, rows: nextRows });
    },
    kill: () => {
      Effect.runFork(stopJob);
    },
    close: stopJob,
    onData: (callback) => {
      dataListeners.add(callback);
      return () => dataListeners.delete(callback);
    },
    // Output starts once someone also listens for the exit, so neither is missed.
    onExit: (callback) => {
      if (ended) callback(ended);
      exitListeners.add(callback);
      subscribed.openUnsafe();
      return () => exitListeners.delete(callback);
    },
  };
});
