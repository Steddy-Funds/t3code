import {
  computeRawPermissions,
  type ComputeFailure,
  type ComputeGrantScope,
  type ComputeJob,
  type ComputeJobEventsInput,
  type ComputeJobId,
  type ComputeJobInput,
  type ComputeJobResult,
  type ComputeTargetRef,
  type ComputeTerminalInput,
  type ComputeWorkerCommand,
  type ComputeWorkerJobStatus,
  type ComputeWorkerRequest,
  type PreviewService,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import {
  cameWithSandbox,
  conclude,
  finishAllocation,
  releaseAllocation,
  settleEnded,
} from "./Accounting.ts";
import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeService } from "./ComputeService.ts";
import type { ComputeStoreError, Stored } from "./ComputeStore.ts";
import {
  failure,
  fingerprint,
  isShared,
  operationId,
  publicResult,
  readBinding,
  ref,
  required,
  sameTarget,
  storedGrantId,
  updateReceipt,
  written,
  type Store,
} from "./Core.ts";
import { hasEnded, isGivenUp } from "./Placement.ts";
import { channel, rawChannel, type ControllerPorts } from "./Routing.ts";
import { hideSavedValues } from "./SavedValues.ts";

type JobScope = Exclude<ComputeGrantScope, { kind: "create" }>;

export const complete = (job: ComputeJob) => job.exit !== null || job.state === "not_started";

const terminated = Effect.map(Clock.currentTimeMillis, (confirmedAtMs): ComputeWorkerJobStatus => ({
  state: "exited",
  exit: { kind: "terminated", confirmedAtMs, exitCode: null, signal: "SIGKILL" },
}));

export const recordStatus = Effect.fn("ComputeController.recordStatus")(function* (
  store: Store,
  jobId: ComputeJobId,
  status: ComputeWorkerJobStatus,
) {
  return yield* store.transaction(
    Effect.gen(function* () {
      const { value: job, version } = yield* required(yield* store.jobs.get(jobId), "job");
      if (complete(job)) return job;
      const exit = status.state === "exited" ? status.exit : null;
      const next: ComputeJob = {
        ...job,
        exit,
        state: exit
          ? job.state === "cancel_requested"
            ? "cancelled"
            : exit.exitCode === 0 && exit.signal === null
              ? "succeeded"
              : "failed"
          : job.state === "cancel_requested"
            ? "cancel_requested"
            : status.state === "running"
              ? "running"
              : "unknown",
        handle: status.state === "running" ? status.handle : job.handle,
      };
      if (next.state === job.state && next.handle === job.handle) return job;
      yield* written(yield* store.jobs.replace(next, version));
      yield* updateReceipt(store, job.operationId, {
        state: status.state === "unknown" ? "unknown" : "succeeded",
      });
      if (exit) yield* finishAllocation(store, next);
      return next;
    }),
  );
}, publicResult);

/** After its sandbox ended nothing in it runs, no write is under way and no reservation holds. */
export const closeTarget = Effect.fn("ComputeController.closeTarget")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  const { targetId } = target;
  for (const { value: job } of yield* store.jobs.forTarget(targetId))
    if (sameTarget(job.target, target)) yield* recordStatus(store, job.jobId, yield* terminated);
  for (const { value: receipt } of yield* store.operations.pending())
    if (
      (receipt.state === "dispatched" || receipt.state === "unknown") &&
      (receipt.verb === "dispatch" || receipt.verb === "offload") &&
      !receipt.peerSession &&
      !receipt.jobId &&
      receipt.target &&
      sameTarget(receipt.target, target)
    )
      yield* updateReceipt(store, receipt.operationId, {
        state: "failed",
        failure: failure("outcome_unknown", "workspace"),
      });
  const made = (yield* store.targets.get(targetId))?.value;
  const mayAnswer = made !== undefined && isGivenUp(made, yield* Clock.currentTimeMillis);
  for (const hold of yield* store.holds.forTarget(targetId)) {
    if (!sameTarget(hold.value.target, target)) continue;
    // Nobody could work there without it if it answers again.
    if (mayAnswer && (yield* cameWithSandbox(store, hold.value))) continue;
    yield* releaseAllocation(store, hold);
  }
});

/** The provider's answer never came, and what it was asked for is over. The money may be spent. */
const closeCreate = Effect.fn("ComputeController.closeCreate")(function* (
  store: Store,
  receipt: ComputeReceipt,
  reservedMicros: number,
) {
  yield* conclude(store, receipt, reservedMicros);
  yield* updateReceipt(store, receipt.operationId, {
    state: "failed",
    failure: failure("outcome_unknown", "expired"),
  });
});

/** Closes what is left of sandboxes that stopped, were replaced or are past their deadline. */
export const closeEnded = Effect.fn("ComputeController.closeEnded")(function* (store: Store) {
  const now = yield* Clock.currentTimeMillis;
  const used = new Map<string, ComputeTargetRef>();
  const pending = yield* store.operations.pending();
  const close = (effect: Effect.Effect<void, ComputeFailure | ComputeStoreError>) =>
    store
      .transaction(effect)
      .pipe(
        Effect.catch((error) => Effect.logWarning("Could not close ended compute work", { error })),
      );
  for (const { value } of pending)
    if (
      value.verb === "create" &&
      !value.peerSession &&
      value.quote &&
      value.quote.validUntilMs <= now
    )
      yield* close(closeCreate(store, value, value.quote.reservedMicros));
  const rows = [...(yield* store.jobs.active()), ...(yield* store.holds.active()), ...pending];
  for (const { value } of rows)
    if (value.target) used.set(fingerprint(ref(value.target)), ref(value.target));
  for (const target of used.values()) {
    const current = (yield* store.targets.get(target.targetId))?.value;
    if (current && hasEnded(current, target, now)) yield* close(closeTarget(store, target));
  }
  yield* settleEnded(store);
});

export const recordRefusal = Effect.fn("ComputeController.recordRefusal")(function* (
  store: Store,
  jobId: ComputeJobId,
  error: ComputeFailure,
) {
  yield* store.transaction(
    Effect.gen(function* () {
      const { value: job, version } = yield* required(yield* store.jobs.get(jobId), "job");
      if (complete(job)) return;
      const next: ComputeJob = { ...job, state: "not_started" };
      yield* written(yield* store.jobs.replace(next, version));
      yield* updateReceipt(store, job.operationId, { state: "failed", failure: error });
      yield* finishAllocation(store, next);
    }),
  );
}, publicResult);

export const requestCancel = Effect.fn("ComputeController.requestCancel")(function* (
  store: Store,
  { value: job, version }: Stored<ComputeJob>,
) {
  if (complete(job) || job.state === "cancel_requested") return;
  yield* written(yield* store.jobs.replace({ ...job, state: "cancel_requested" }, version));
});

/** Without a person's own commands. The thread's work and its files don't depend on those. */
export const withoutByUser = (store: Store, rows: readonly Stored<ComputeJob>[]) =>
  Effect.filter(rows, ({ value }) =>
    Effect.map(store.operations.get(value.operationId), (sent) => sent?.value.byUser !== true),
  );

/** Whether a job's files or its start are still on the way. The job has no record until then. */
export const isSending = (store: Store, threadId: ThreadId) =>
  Effect.map(store.operations.pending(), (ops) =>
    ops.some(
      ({ value }) =>
        !value.peerSession &&
        value.threadId === threadId &&
        !value.jobId &&
        value.state !== "unknown" &&
        (value.verb === "dispatch" || value.verb === "offload"),
    ),
  );

export function jobs(ports: ControllerPorts) {
  const { store, policy } = ports;
  const owned = Effect.fn("ComputeController.ownedJob")(function* (
    actor: ComputeActor,
    { threadId, jobId }: ComputeJobInput,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const row = yield* required(yield* store.jobs.get(jobId), "job");
    if (row.value.threadId !== threadId) return yield* failure("denied", "job");
    return { authority, row };
  }, publicResult);

  const access = Effect.fn("ComputeController.jobAccess")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
    previewPort?: number,
  ) {
    const {
      authority,
      row: { value: job },
    } = yield* owned(actor, input);
    const { value: receipt } = yield* required(
      yield* store.operations.get(job.operationId),
      "idempotency",
    );
    const grant = authority.grants.find((g) => g.grantId === receipt.grantId);
    const scope = grant?.scope;
    const permission = job.kind === "test" ? "exec" : job.kind;
    if (
      !scope ||
      scope.kind === "create" ||
      !sameTarget(scope.target, job.target) ||
      (scope.kind === "raw"
        ? scope.deploy?.command === undefined && !computeRawPermissions(scope).includes("exec")
        : !scope.operations.includes(permission))
    )
      return yield* failure("denied", "grant");
    if (
      previewPort !== undefined &&
      (job.kind !== "service" ||
        receipt.servicePort !== previewPort ||
        scope.kind !== "sandbox" ||
        !scope.operations.includes("preview"))
    )
      return yield* failure("denied", "job");
    const byUser = receipt.byUser === true;
    // A machine knows a job by its grant, and another one can cover the same folder.
    const grants = grant && scope.kind === "raw" ? [grant] : authority.grants;
    return {
      authority: { ...authority, namespace: receipt.namespace, grants },
      job,
      scope,
      byUser,
    };
  }, publicResult);

  const send = (
    authority: ComputeAuthority,
    job: Pick<ComputeJob, "threadId" | "target" | "bindingRevision" | "workspaceId">,
    scope: JobScope,
    command: ComputeWorkerCommand,
  ) => {
    const id = operationId();
    const request: ComputeWorkerRequest = {
      version: 1,
      operationId: id,
      target: job.target,
      command,
      context: {
        threadId: job.threadId,
        bindingRevision: job.bindingRevision,
        workspaceId: job.workspaceId,
        policyRevision: authority.policyRevision,
        roots: scope.roots,
      },
    };
    const connection =
      scope.kind === "raw"
        ? rawChannel(ports, authority, scope.target)
        : channel(ports, authority, job.target, id);
    return connection.pipe(Effect.map((worker) => ({ connection: worker, request })));
  };

  // Uses the grant that admitted the job, live or not. A job must stay stoppable, and its exit
  // provable, after that grant is revoked or expires.
  const ask = Effect.fn("ComputeController.askJob")(function* (
    jobId: ComputeJobId,
    { end, output }: { readonly end?: true; readonly output?: number } = {},
  ) {
    const { value: job } = yield* required(yield* store.jobs.get(jobId), "job");
    if (complete(job) && !output) return { job, running: false };
    const { value: receipt } = yield* required(
      yield* store.operations.get(job.operationId),
      "idempotency",
    );
    const { grantId } = receipt;
    const { value: grant } = yield* required(
      grantId ? yield* store.grants.get(storedGrantId(grantId)) : null,
      "grant",
    );
    if (grant.scope.kind === "create") return yield* failure("denied", "grant");
    // In a shared sandbox the thread has a folder of its own.
    const own =
      grantId && isShared({ grantId })
        ? (yield* store.workspaces.get(job.workspaceId))?.value.roots
        : undefined;
    const { connection, request } = yield* send(
      {
        threadId: job.threadId,
        namespace: receipt.namespace,
        runtimeMode: "full-access",
        interactionMode: "default",
        policyRevision: grant.revision,
        grants: [grant],
      },
      job,
      { ...grant.scope, roots: own ?? grant.scope.roots },
      {
        kind: end || job.state === "cancel_requested" ? "cancel" : "inspect",
        jobId,
        ...(output && { output }),
      },
    );
    const result = yield* connection
      .request(request)
      .pipe(Effect.tapError(() => recordStatus(store, jobId, { state: "unknown" })));
    if (result.kind !== "job" || result.jobId !== jobId)
      return yield* failure("unavailable", "protocol");
    // A new worker in a sandbox starts only after everything of the earlier one ended, and any
    // worker ends its jobs at their deadline. A start that no worker confirmed can still be on its way.
    const now = yield* Clock.currentTimeMillis;
    const over =
      result.status.state === "unknown" &&
      (job.expiresAtMs <= now ||
        (grant.scope.kind === "sandbox" &&
          (job.handle !== null ||
            (job.state !== "dispatching" && now - job.startedAtMs > 60_000))));
    const status = over ? yield* terminated : result.status;
    return {
      job: yield* recordStatus(store, jobId, status),
      running: status.state === "running",
      ...(status.state !== "unknown" && status.output && { output: status.output }),
    };
  }, publicResult);
  const settle = (jobId: ComputeJobId) => ask(jobId).pipe(Effect.map(({ job }) => job));

  /** Ends jobs that nobody cancelled, so that their agent is told, as after a restart. */
  const endJobs = Effect.fn("ComputeController.endJobs")(function* (
    rows: readonly Stored<ComputeJob>[],
  ) {
    yield* Effect.forEach(
      rows,
      ({ value: { jobId } }) =>
        ask(jobId, { end: true }).pipe(
          Effect.timeoutOrElse({
            duration: "30 seconds",
            orElse: () => Effect.fail(failure("unavailable", "channel")),
          }),
          Effect.filterOrFail(
            ({ job }) => complete(job),
            () => failure("busy", "job"),
          ),
          Effect.retry({ schedule: Schedule.spaced("1 second"), times: 3 }),
        ),
      { concurrency: 4, discard: true },
    );
  }, publicResult);

  /**
   * The jobs that no longer stand in the way, because their worker does not say that they run. It
   * can't be told of those in `silent`.
   */
  const notRunning = Effect.fn("ComputeController.notRunning")(function* (
    rows: readonly Stored<ComputeJob>[],
  ) {
    const asked = yield* Effect.forEach(
      rows.filter(({ value }) => value.state !== "dispatching"),
      ({ value: { jobId } }) =>
        ask(jobId).pipe(
          Effect.timeout("15 seconds"),
          Effect.map(({ job, running }) => (running ? [] : [{ jobId, silent: !complete(job) }])),
          Effect.orElseSucceed(() => [{ jobId, silent: true }]),
        ),
      { concurrency: 4 },
    );
    const over = asked.flat();
    return {
      over: new Set(over.map(({ jobId }) => jobId)),
      silent: new Set(over.flatMap(({ jobId, silent }) => (silent ? [jobId] : []))),
    };
  });

  // The stored request is what counts. Reconciliation repeats the send until the exit is confirmed.
  const deliverCancel = Effect.fn("ComputeController.deliverCancel")(function* (
    jobId: ComputeJobId,
  ) {
    yield* settle(jobId).pipe(Effect.timeout("15 seconds"), Effect.ignore);
    return (yield* required(yield* store.jobs.get(jobId), "job")).value;
  }, publicResult);

  const turnStopped = Effect.fn("ComputeService.turnStopped")(function* (
    ...[threadId, { startedAtMs, endedAtMs }]: Parameters<ComputeService["Service"]["turnStopped"]>
  ) {
    const stopped = yield* store.transaction(
      Effect.gen(function* () {
        const found: ComputeJobId[] = [];
        for (const row of yield* store.jobs.forThread(threadId)) {
          const { jobId, operationId, state } = row.value;
          // The turn that replaces this one can already have commands of its own.
          if (row.value.startedAtMs < startedAtMs || row.value.startedAtMs > endedAtMs) continue;
          const receipt = yield* required(yield* store.operations.get(operationId), "idempotency");
          if (!receipt.value.foreground || state === "cancel_requested") continue;
          yield* requestCancel(store, row);
          yield* updateReceipt(store, operationId, {
            state: receipt.value.state,
            endedWithTurn: true,
          });
          found.push(jobId);
        }
        return found;
      }),
    );
    yield* Effect.forEach(stopped, deliverCancel, { concurrency: 4, discard: true });
  }, publicResult);

  const open = Effect.fn("ComputeController.openJob")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
    command: ComputeWorkerCommand,
    previewPort?: number,
  ) {
    const { authority, job, scope, byUser } = yield* access(actor, input, previewPort);
    // The worker still has the output of a person's command that ended while nobody followed it.
    const over = (current: ComputeJob) =>
      complete(current) && !(byUser && command.kind === "events");
    if (over(job)) return yield* failure("unavailable", "job");
    const { connection, request } = yield* send(authority, job, scope, command);
    const recheck = Effect.fn("ComputeController.recheckJob")(function* () {
      const live = yield* access(actor, input, previewPort);
      if (over(live.job) || fingerprint(live.scope) !== fingerprint(scope))
        return yield* failure("denied", "grant");
      if (live.byUser) return;
      const { status } = yield* readBinding(store, job.threadId, job.bindingRevision);
      // A thread that is moving still has its jobs here until the move is published.
      if (
        scope.kind === "sandbox" &&
        status.binding?.state !== "bound" &&
        status.binding?.state !== "replacing"
      )
        return yield* failure("stale_binding", "workspace");
    }, publicResult);
    yield* recheck();
    return { connection, request, recheck };
  });

  const revokeIdle = (recheck: () => Effect.Effect<void, ComputeFailure>) =>
    Stream.interruptWhen(recheck().pipe(Effect.repeat(Schedule.spaced("5 seconds"))));

  const inspect = Effect.fn("ComputeService.job")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
  ) {
    yield* access(actor, input);
    return yield* settle(input.jobId);
  }, publicResult);

  const jobOutput = Effect.fn("ComputeService.jobOutput")(function* (
    actor: ComputeActor,
    input: ComputeJobInput & { readonly chars: number },
  ): Effect.fn.Return<ComputeJobResult, ComputeFailure | ComputeStoreError> {
    const { job: known } = yield* access(actor, input);
    const asked = ask(input.jobId, { output: input.chars });
    // Only its worker has the output, and what became of the job is known without it.
    const { job, output } = yield* complete(known)
      ? asked.pipe(
          Effect.timeout("15 seconds"),
          Effect.orElseSucceed(() => ({ job: known, output: undefined })),
        )
      : asked;
    if (!output) return { kind: "job", job };
    const values = yield* ports.workspaces.savedValues(input.threadId);
    return { kind: "job", job, output: hideSavedValues(values).output(output, job) };
  }, publicResult);

  const cancel = Effect.fn("ComputeService.cancel")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
  ) {
    yield* store.transaction(
      Effect.gen(function* () {
        yield* requestCancel(store, (yield* owned(actor, input)).row);
      }),
    );
    return yield* deliverCancel(input.jobId);
  }, publicResult);

  const terminal = Effect.fn("ComputeService.terminal")(function* (
    actor: ComputeActor,
    input: ComputeTerminalInput,
  ) {
    const close = input.action.kind === "close";
    const job = close ? (yield* owned(actor, input)).row.value : (yield* access(actor, input)).job;
    if (job.kind !== "terminal") return yield* failure("denied", "job");
    if (close) {
      yield* cancel(actor, input);
      return;
    }
    const { connection, request } = yield* open(actor, input, {
      kind: "terminal",
      jobId: job.jobId,
      action: input.action,
    });
    const result = yield* connection.request(request);
    if (result.kind !== "ack") return yield* failure("unavailable", "protocol");
  });

  const jobEvents = (actor: ComputeActor, input: ComputeJobEventsInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { jobId, after } = input;
        const { connection, request, recheck } = yield* open(actor, input, {
          kind: "events",
          jobId,
          after,
        });
        let sequence = after;
        return connection.events(request).pipe(
          revokeIdle(recheck),
          Stream.tap((event) =>
            Effect.gen(function* () {
              yield* recheck();
              if (event.sequence <= sequence) return yield* failure("unavailable", "protocol");
              sequence = event.sequence;
              if (event.kind === "exit")
                yield* recordStatus(store, jobId, { state: "exited", exit: event.exit });
            }),
          ),
        );
      }),
    );

  const tunnel = (
    actor: ComputeActor,
    input: { threadId: ThreadId; serviceJobId: ComputeJobId; port: number },
    outgoing: Stream.Stream<Uint8Array, ComputeFailure>,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { threadId, serviceJobId, port } = input;
        const { connection, request, recheck } = yield* open(
          actor,
          { threadId, jobId: serviceJobId },
          { kind: "tunnel", serviceJobId, port },
          port,
        );
        return connection.tunnel(request, outgoing.pipe(Stream.tap(() => recheck()))).pipe(
          revokeIdle(recheck),
          Stream.tap(() => recheck()),
        );
      }),
    );

  const bindingAccess = Effect.fn("ComputeController.bindingAccess")(function* (
    actor: ComputeActor,
    threadId: ThreadId,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    const { binding, revision: bindingRevision } = (yield* readBinding(store, threadId)).status;
    if (!binding) return yield* failure("stale_binding", "workspace");
    const { target, workspaceId } = binding;
    for (const { scope } of authority.grants)
      if (
        scope.kind === "sandbox" &&
        sameTarget(scope.target, target) &&
        scope.operations.includes("preview")
      )
        return { authority, scope, place: { threadId, target, workspaceId, bindingRevision } };
    return yield* failure("denied", "grant");
  }, publicResult);

  const connect: ComputeService["Service"]["connect"] = (
    actor,
    { threadId, host, port },
    outgoing,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { authority, scope, place } = yield* bindingAccess(actor, threadId);
        const command = { kind: "connect", host, port } as const;
        const { connection, request } = yield* send(authority, place, scope, command);
        const recheck = Effect.fn("ComputeController.recheckBinding")(function* () {
          const live = yield* bindingAccess(actor, threadId);
          if (fingerprint([live.scope, live.place]) !== fingerprint([scope, place]))
            return yield* failure("denied", "grant");
        });
        return connection.tunnel(request, outgoing).pipe(revokeIdle(recheck));
      }),
    );

  const service = Effect.fn("ComputeService.service")(function* (
    actor: ComputeActor,
    { threadId, port, tabJobId }: Parameters<ComputeService["Service"]["service"]>[1],
  ): Effect.fn.Return<PreviewService | null, ComputeFailure | ComputeStoreError> {
    const { binding, revision } = (yield* readBinding(store, threadId)).status;
    if (!binding) return null;
    const running = (yield* store.jobs.forThread(threadId))
      .map(({ value }) => value)
      .filter(
        (job) =>
          job.kind === "service" &&
          job.state === "running" &&
          job.bindingRevision === revision &&
          sameTarget(job.target, binding.target),
      )
      .toSorted((left, right) => right.startedAtMs - left.startedAtMs);
    // A tab left from an earlier worker must not reach the services of the next one.
    if (tabJobId && !running.some((job) => job.jobId === tabJobId))
      return yield* failure("unavailable", "job");
    for (const job of running) {
      if ((yield* store.operations.get(job.operationId))?.value.servicePort !== port) continue;
      yield* access(actor, { threadId, jobId: job.jobId }, port);
      return { threadId, serviceJobId: job.jobId, port };
    }
    // Never `null` here: that would send the page to this host's own port.
    return yield* failure("unavailable", "job");
  }, publicResult);

  return {
    access,
    service,
    settle,
    notRunning,
    endJobs,
    deliverCancel,
    turnStopped,
    terminal,
    jobEvents,
    tunnel,
    connect,
    job: inspect,
    jobOutput,
    cancel,
  };
}
