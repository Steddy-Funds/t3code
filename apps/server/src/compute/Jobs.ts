import {
  type ComputeFailure,
  type ComputeJob,
  type ComputeJobEventsInput,
  type ComputeJobId,
  type ComputeJobInput,
  type ComputeTerminalInput,
  type ComputeWorkerCommand,
  type ComputeWorkerJobStatus,
  type ComputeWorkerRequest,
  type PreviewService,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { finishAllocation } from "./Accounting.ts";
import type { ComputeActor, ComputeWorkerChannel } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  fingerprint,
  operationId,
  publicResult,
  readBinding,
  required,
  sameTarget,
  updateReceipt,
  written,
  type Store,
} from "./Core.ts";
import { channel, type ControllerPorts } from "./Routing.ts";

export const complete = (job: ComputeJob) => job.exit !== null || job.state === "not_started";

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

export function jobs(ports: ControllerPorts) {
  const { store, policy } = ports;
  const access = Effect.fn("ComputeController.jobAccess")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
    previewPort?: number,
  ) {
    const { threadId, jobId } = input;
    const authority = yield* policy.resolve(actor, threadId);
    const { value: job } = yield* required(yield* store.jobs.get(jobId), "job");
    if (job.threadId !== threadId) return yield* failure("denied", "job");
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
        ? !scope.operations.includes("exec")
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
    return { authority, job, scope };
  }, publicResult);

  const open = Effect.fn("ComputeController.openJob")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
    command: ComputeWorkerCommand,
    previewPort?: number,
  ) {
    const { authority, job, scope } = yield* access(actor, input, previewPort);
    if (complete(job)) return yield* failure("unavailable", "job");
    const followsBinding =
      command.kind !== "inspect" &&
      command.kind !== "cancel" &&
      !(command.kind === "terminal" && command.action.kind === "close");
    const id = operationId();
    const connection: ComputeWorkerChannel =
      scope.kind === "raw"
        ? yield* ports.peers.raw(authority, scope.target)
        : yield* channel(ports, authority, job.target, id);
    const recheck = Effect.fn("ComputeController.recheckJob")(function* () {
      const live = yield* access(actor, input, previewPort);
      if (
        complete(live.job) ||
        live.authority.policyRevision !== authority.policyRevision ||
        fingerprint(live.scope) !== fingerprint(scope)
      )
        return yield* failure("denied", "grant");
      if (followsBinding) {
        const { status } = yield* readBinding(store, job.threadId, job.bindingRevision);
        if (scope.kind === "sandbox" && status.binding?.state !== "bound")
          return yield* failure("stale_binding", "workspace");
      }
    }, publicResult);
    yield* recheck();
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
    return { connection, request, recheck };
  });

  const revokeIdle = (recheck: () => Effect.Effect<void, ComputeFailure>) =>
    Stream.interruptWhen(recheck().pipe(Effect.repeat(Schedule.spaced("5 seconds"))));

  const inspect = Effect.fn("ComputeController.inspect")(function* (
    actor: ComputeActor,
    input: ComputeJobInput,
    action: "inspect" | "cancel",
  ) {
    const { jobId } = input;
    const { job } = yield* access(actor, input);
    if (complete(job)) return job;
    const { connection, request } = yield* open(actor, input, { kind: action, jobId });
    if (action === "cancel") {
      const row = yield* required(yield* store.jobs.get(jobId), "job");
      if (complete(row.value)) return row.value;
      yield* written(
        yield* store.jobs.replace({ ...row.value, state: "cancel_requested" }, row.version),
      );
    }
    const result = yield* connection
      .request(request)
      .pipe(Effect.tapError(() => recordStatus(store, jobId, { state: "unknown" })));
    if (result.kind !== "job" || result.jobId !== jobId)
      return yield* failure("unavailable", "protocol");
    return yield* recordStatus(store, jobId, result.status);
  }, publicResult);

  const terminal = Effect.fn("ComputeService.terminal")(function* (
    actor: ComputeActor,
    input: ComputeTerminalInput,
  ) {
    const { job } = yield* access(actor, input);
    if (job.kind !== "terminal") return yield* failure("denied", "job");
    if (input.action.kind === "close") {
      yield* inspect(actor, input, "cancel");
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

  const service = Effect.fn("ComputeService.service")(function* (
    actor: ComputeActor,
    { threadId, port }: { readonly threadId: ThreadId; readonly port: number },
  ): Effect.fn.Return<PreviewService | null, ComputeFailure | ComputeStoreError> {
    const { status } = yield* readBinding(store, threadId);
    if (!status.binding) return null;
    const running = yield* store.jobs.forThread(threadId);
    for (const { value: job } of running.toSorted(
      (left, right) => right.value.startedAtMs - left.value.startedAtMs,
    )) {
      if (
        job.kind !== "service" ||
        job.state !== "running" ||
        job.bindingRevision !== status.revision ||
        !sameTarget(job.target, status.binding.target) ||
        (yield* store.operations.get(job.operationId))?.value.servicePort !== port
      )
        continue;
      yield* access(actor, { threadId, jobId: job.jobId }, port);
      return { threadId, serviceJobId: job.jobId, port };
    }
    // Never `null` here: that would send the page to this host's own port.
    return yield* failure("unavailable", "job");
  }, publicResult);

  return {
    access,
    service,
    terminal,
    jobEvents,
    tunnel,
    job: (actor: ComputeActor, input: ComputeJobInput) => inspect(actor, input, "inspect"),
    cancel: (actor: ComputeActor, input: ComputeJobInput) => inspect(actor, input, "cancel"),
  };
}
