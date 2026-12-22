import {
  ComputeFailure,
  ComputeJobId,
  ComputeProcessOperation,
  ComputeWorkspaceId,
  computeRawPermission,
  computeSandboxPermission,
  type ComputeDispatchInput,
  type ComputeDispatchResult,
  type ComputeFileResult,
  type ComputeHold,
  type ComputeJob,
  type ComputeOffloadInput,
  type ComputeOperation,
  type ComputeWorkerCommand,
  type ComputeWorkerRequest,
  type ComputeWorkerResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { reserve } from "./Accounting.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  fingerprint,
  newReceipt,
  openThread,
  publicResult,
  readBinding,
  replay,
  required,
  sameTarget,
  unknownOutcome,
  updateReceipt,
  written,
} from "./Core.ts";
import { recordStatus, type jobs } from "./Jobs.ts";
import { addRunJob } from "./records/RunRecords.ts";
import { channel, type ControllerPorts } from "./Routing.ts";
import { restoreOffload } from "./Snapshots.ts";
import { checkBound, verifyAccess, workspaceId } from "./WorkspaceAccess.ts";

const processOperation = Schema.is(ComputeProcessOperation);
const inlineReply = (
  operation: ComputeOperation,
  result: ComputeWorkerResult,
): result is ComputeFileResult =>
  ((operation.kind === "read" || operation.kind === "skill") && result.kind === "content") ||
  (operation.kind === "list" && result.kind === "entries") ||
  (operation.kind === "search" && result.kind === "matches") ||
  ((operation.kind === "write" || operation.kind === "patch") && result.kind === "changed");

export function dispatches(
  ports: ControllerPorts,
  jobAccess: ReturnType<typeof jobs>["access"],
  deliverCancel: ReturnType<typeof jobs>["deliverCancel"],
) {
  const { store, policy } = ports;
  const authorize = Effect.fn("ComputeController.authorize")(function* (
    actor: ComputeActor,
    input: ComputeDispatchInput,
  ) {
    const { threadId, bindingRevision, operation } = input;
    const authority = yield* policy.resolve(actor, threadId);
    yield* openThread(store, threadId);
    const {
      status: { binding },
    } = yield* readBinding(store, threadId, bindingRevision);
    const target = input.target ?? binding?.target;
    if (!target) return yield* failure("denied", "grant");
    if (binding) yield* checkBound(ports, authority, bindingRevision);
    const { raw, roots } = yield* policy.authorize(authority, target, operation);
    if (raw ? !input.target || input.holdId || !sameTarget(raw, target) : !binding)
      return yield* failure("denied", "grant");
    const rawPermission = computeRawPermission(operation);
    const permission = computeSandboxPermission(operation);
    const grant = authority.grants.find(
      ({ scope }) =>
        scope.kind !== "create" &&
        sameTarget(scope.target, target) &&
        roots.every((root) => scope.roots.includes(root)) &&
        (scope.kind === "raw"
          ? raw !== null &&
            raw.linkId === scope.target.linkId &&
            rawPermission !== null &&
            scope.operations.includes(rawPermission)
          : !raw && scope.operations.includes(permission)),
    );
    if (!grant) return yield* failure("denied", "grant");
    const selected =
      binding && sameTarget(binding.target, target)
        ? binding.workspaceId
        : ComputeWorkspaceId.make(fingerprint([threadId, bindingRevision, target]));
    if (
      binding &&
      sameTarget(binding.target, target) &&
      !roots.every((root) => binding.roots.includes(root))
    )
      return yield* failure("denied", "roots");
    return { authority, grant, raw, roots, target, selected };
  }, publicResult);

  const getHold = Effect.fn("ComputeController.getHold")(function* (
    request: ComputeDispatchInput,
    approved: Effect.Success<ReturnType<typeof authorize>>,
    receipt: ComputeReceipt,
  ) {
    const { authority, target } = approved;
    const checked = yield* verifyAccess(ports, authority, target, request.holdId);
    let allocation: ComputeHold;
    let quote: ComputeReceipt["quote"];
    let version = 1;
    if (checked.hold) {
      allocation = checked.hold.value;
      version = checked.hold.version;
      const original = yield* required(
        yield* store.operations.get(allocation.operationId),
        "lease",
      );
      quote = original.value.quote;
      if (
        !quote ||
        (checked.target.cost.kind === "included" &&
          (quote.source !== "included" ||
            quote.policyRevision !== checked.target.cost.policyRevision ||
            allocation.expiresAtMs > checked.target.cost.validUntilMs))
      )
        return yield* failure("denied", "expired");
    } else {
      const { cost, sample } = checked.target;
      if (cost.kind !== "included" || !sample) return yield* failure("no_capacity", "lease");
      const now = yield* Clock.currentTimeMillis;
      const ttlSeconds = Math.min(
        cost.maxTtlSeconds,
        Math.floor((cost.validUntilMs - now) / 1000),
        Math.floor(((checked.target.expiresAtMs ?? cost.validUntilMs) - now) / 1000),
      );
      if (ttlSeconds < 1) return yield* failure("no_capacity", "ttl");
      const resources = {
        cpuMillicores: Math.min(1000, cost.quota.cpuMillicores, sample.available.cpuMillicores),
        memoryBytes: Math.min(1024 ** 3, cost.quota.memoryBytes, sample.available.memoryBytes),
        diskBytes: Math.min(1024 ** 3, cost.quota.diskBytes, sample.available.diskBytes),
      };
      const result = yield* reserve(
        store,
        {
          authority,
          current: target,
          requested: target,
          resources,
          ttlSeconds,
          exclusive: false,
          maxCostMicros: 0,
        },
        receipt,
      );
      allocation = result.hold;
      quote = result.quote;
    }
    yield* written(yield* store.holds.replace({ ...allocation, state: "consumed" }, version));
    return { allocation, quote };
  });

  const dispatch = Effect.fn("ComputeService.dispatch")(function* (
    actor: ComputeActor,
    input: ComputeDispatchInput | ComputeOffloadInput,
  ): Effect.fn.Return<ComputeDispatchResult, ComputeFailure | ComputeStoreError> {
    const initial = yield* authorize(actor, input);
    const { authority, raw, target, grant, roots } = initial;
    const { operation, threadId, bindingRevision } = input;
    const offload = "snapshotDigest" in input;
    const receipt = yield* newReceipt(authority.namespace, offload ? "offload" : "dispatch", input);
    const { operationId } = receipt;
    if (operation.kind === "preview") {
      const { port, serviceJobId } = operation;
      const { job } = yield* jobAccess(actor, { threadId, jobId: serviceJobId }, port);
      if (
        !sameTarget(job.target, target) ||
        job.bindingRevision !== bindingRevision ||
        job.state !== "running"
      )
        return yield* failure("denied", "job");
      return {
        kind: "preview",
        serviceJobId,
        port,
        previewId: fingerprint([authority.namespace, serviceJobId, port]),
      };
    }
    const old = yield* replay(store, receipt);
    if (old?.jobId)
      return { kind: "job", job: (yield* jobAccess(actor, { threadId, jobId: old.jobId })).job };
    if (old?.changedPaths) return { kind: "changed", paths: old.changedPaths };
    const mutation =
      processOperation(operation) || operation.kind === "write" || operation.kind === "patch";
    const selected = offload ? workspaceId() : initial.selected;
    const worker = raw
      ? yield* ports.peers.raw(authority, raw)
      : yield* channel(ports, authority, target, operationId);
    const abortPreparation = (error: ComputeFailure) =>
      offload
        ? updateReceipt(store, operationId, { state: "failed", failure: error })
        : Effect.void;
    if (offload) {
      if (raw) return yield* failure("denied", "grant");
      yield* written(
        yield* store.operations.insert({
          ...receipt,
          target,
          grantId: grant.grantId,
          snapshotDigest: input.snapshotDigest,
        }),
      );
      yield* restoreOffload(ports, actor, authority, input, selected).pipe(
        Effect.tapError(abortPreparation),
      );
    }
    const command: ComputeWorkerCommand = yield* store
      .transaction(
        Effect.gen(function* (): Effect.fn.Return<
          ComputeWorkerCommand,
          ComputeFailure | ComputeStoreError
        > {
          const live = yield* authorize(actor, input);
          if (
            live.grant.grantId !== grant.grantId ||
            live.authority.policyRevision !== authority.policyRevision ||
            !sameTarget(live.target, target) ||
            fingerprint(live.roots) !== fingerprint(roots)
          )
            return yield* failure("denied", "grant");
          if (!offload && mutation && (yield* replay(store, receipt)))
            return yield* failure("busy", "idempotency");
          const base = { ...receipt, state: "dispatched" as const, target, grantId: grant.grantId };
          if (!processOperation(operation)) {
            if (!raw) yield* verifyAccess(ports, authority, target, input.holdId);
            if (mutation) yield* written(yield* store.operations.insert(base));
            return { kind: "dispatch", operation };
          }
          const reserved = raw ? null : yield* getHold(input, live, receipt);
          const hold = reserved?.allocation;
          const jobId = ComputeJobId.make(operationId);
          const now = yield* Clock.currentTimeMillis;
          const timeout =
            "timeoutMs" in operation && operation.timeoutMs
              ? now + operation.timeoutMs
              : grant.expiresAtMs;
          const expiresAtMs = Math.min(
            grant.expiresAtMs,
            hold?.expiresAtMs ?? grant.expiresAtMs,
            timeout,
          );
          if (expiresAtMs <= now) return yield* failure("denied", "expired");
          const job: ComputeJob = {
            jobId,
            threadId,
            target,
            bindingRevision,
            workspaceId: selected,
            holdId: hold?.holdId ?? null,
            operationId,
            kind: operation.kind,
            state: "dispatching",
            handle: null,
            startedAtMs: now,
            expiresAtMs,
            exit: null,
            ...(offload ? { sourceSnapshotDigest: input.snapshotDigest } : {}),
          };
          yield* written(yield* store.jobs.insert(job));
          if (actor.kind === "thread") yield* addRunJob(store, threadId, jobId);
          const dispatched: ComputeReceipt = {
            ...base,
            jobId,
            ...(offload ? { snapshotDigest: input.snapshotDigest } : {}),
            ...(hold ? { holdId: hold.holdId } : {}),
            ...(reserved?.quote ? { quote: reserved.quote } : {}),
            ...(operation.kind === "service" ? { servicePort: operation.port } : {}),
          };
          yield* written(
            offload
              ? yield* store.operations.replace(dispatched, 1)
              : yield* store.operations.insert(dispatched),
          );
          return {
            kind: "dispatch",
            operation,
            jobId,
            expiresAtMs,
            resources: hold?.resources ?? null,
          };
        }),
      )
      .pipe(publicResult, Effect.tapError(abortPreparation));
    const request: ComputeWorkerRequest = {
      version: 1,
      operationId,
      target,
      command,
      context: {
        threadId,
        bindingRevision,
        workspaceId: selected,
        roots,
        policyRevision: authority.policyRevision,
      },
    };
    const result = yield* worker.request(request).pipe(
      Effect.catch((error) => {
        if ("jobId" in command)
          return recordStatus(store, command.jobId, { state: "unknown" }).pipe(
            Effect.andThen(
              Effect.fail(new ComputeFailure({ code: "outcome_unknown", operationId })),
            ),
          );
        return mutation ? unknownOutcome(store, operationId) : Effect.fail(error);
      }),
    );
    if ("jobId" in command) {
      if (result.kind !== "job" || command.jobId !== result.jobId) {
        yield* recordStatus(store, command.jobId, { state: "unknown" });
        return yield* new ComputeFailure({ code: "outcome_unknown", operationId });
      }
      const recorded = yield* recordStatus(store, result.jobId, result.status);
      // A revoke during the dispatch can reach the worker before the job it stops.
      const job =
        recorded.state === "cancel_requested" ? yield* deliverCancel(recorded.jobId) : recorded;
      if (result.status.state === "unknown")
        return yield* new ComputeFailure({ code: "outcome_unknown", operationId });
      return {
        kind: "job",
        job,
        ...(result.status.state === "exited" && result.status.output
          ? { output: result.status.output }
          : {}),
      };
    }
    if (!inlineReply(operation, result)) {
      if (mutation) return yield* unknownOutcome(store, operationId);
      return yield* failure("unavailable", "protocol");
    }
    if (result.kind === "changed")
      yield* updateReceipt(store, operationId, { state: "succeeded", changedPaths: result.paths });
    return result;
  }, publicResult);

  return { dispatch, offload: dispatch };
}
