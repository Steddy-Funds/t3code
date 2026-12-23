import {
  ComputeFailure,
  ComputeJobId,
  ComputeProcessOperation,
  ComputeWorkspaceId,
  type ComputeDispatchInput,
  type ComputeDispatchResult,
  type ComputeFileResult,
  type ComputeGrantId,
  type ComputeJob,
  type ComputeOffloadInput,
  type ComputeOperation,
  type ComputeSnapshotManifest,
  type ComputeWorkerCommand,
  type ComputeWorkerRequest,
  type ComputeWorkerResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { reconcileHolds } from "./Accounting.ts";
import type { ComputeActor, ComputeAuthority, ComputePlacedOffload } from "./ComputePorts.ts";
import type { ComputeReceipt } from "./ComputeReceipt.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  commandRoot,
  failure,
  fingerprint,
  newReceipt,
  openThread,
  publicResult,
  readBinding,
  refused,
  replay,
  required,
  sameTarget,
  unknownOutcome,
  updateReceipt,
  written,
} from "./Core.ts";
import { latestEnd } from "./Extension.ts";
import { recordRefusal, recordStatus, type jobs } from "./Jobs.ts";
import type { jobFiles } from "./OffloadWork.ts";
import { fits, unreserved } from "./Placement.ts";
import { authorizeOperation } from "./Policy.ts";
import { addRunJob } from "./records/RunRecords.ts";
import { awaitConnection, channel, rawChannel, type ControllerPorts } from "./Routing.ts";
import { hideSavedValues } from "./SavedValues.ts";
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
const savedValuesOf = (operation: ComputeOperation) =>
  ("savedValues" in operation && operation.savedValues) || [];
/** A command a person runs from the app, not the thread's agent. */
export interface ByUser {
  /** The files of a thread on this machine. One in a sandbox sends its last snapshot. */
  readonly here?: ComputeSnapshotManifest;
  /** The copy in a sandbox that is the command's alone. A machine has none. */
  readonly workspaceId?: ComputeWorkspaceId;
}
const waitedFor = (operation: ComputeProcessOperation) =>
  operation.kind === "exec"
    ? !operation.detached
    : operation.kind === "test" || operation.kind === "git";

/** Starts the command a person approved with a deploy. The machine takes it from the grant. */
export interface ApprovedStart extends ComputeDispatchInput {
  readonly approved: { readonly grantId: ComputeGrantId; readonly path: string };
}

const authorizeStart = Effect.fn("ComputeController.authorizeStart")(function* (
  { grants }: ComputeAuthority,
  { approved: { grantId } }: ApprovedStart,
) {
  const grant = grants.find((candidate) => candidate.grantId === grantId);
  if (grant?.scope.kind !== "raw" || grant.scope.deploy?.command === undefined)
    return yield* failure("denied", "grant");
  return { grant, roots: grant.scope.roots, raw: grant.scope.target };
});

/** What a person saved for the project. Only a thread's own commands get it. */
export const valuesFor = (
  { workspaces }: Pick<ControllerPorts, "workspaces">,
  actor: ComputeActor,
  threadId: ThreadId,
) => (actor.kind === "thread" ? workspaces.savedValues(threadId) : Effect.succeed([]));

/** The saved values that a command names, or why it can't have them. */
export const environmentOf = Effect.fn("ComputeDispatch.environmentOf")(function* (
  operation: ComputeOperation,
  values: Effect.Success<ReturnType<typeof valuesFor>>,
  { foreign, orphaned, narrowed }: ComputeAuthority,
  raw = false,
) {
  const environment: Record<string, string> = {};
  for (const name of new Set(savedValuesOf(operation))) {
    const saved = values.find((value) => value.name === name);
    if (orphaned) return yield* failure("denied", "origin_gone");
    if (narrowed && !raw) return yield* failure("denied", "narrower_task");
    if (raw || foreign || !saved?.enabled) return yield* failure("denied", "saved_value");
    environment[name] = saved.value;
  }
  return environment;
});

/** An offload that was refused over something that ends, before anything was sent. */
export const canRetryOffload = (
  { state, failure, jobId, requestDigest }: ComputeReceipt,
  again: Pick<ComputeReceipt, "requestDigest">,
) =>
  state === "failed" &&
  ["busy", "unavailable", "no_capacity"].includes(failure?.code ?? "") &&
  jobId === undefined &&
  requestDigest === again.requestDigest;

export function dispatches(
  ports: ControllerPorts,
  jobAccess: ReturnType<typeof jobs>["access"],
  deliverCancel: ReturnType<typeof jobs>["deliverCancel"],
  files: ReturnType<typeof jobFiles>,
) {
  const { store, policy } = ports;
  const authorize = Effect.fn("ComputeController.authorize")(function* (
    actor: ComputeActor,
    input: ComputeDispatchInput | ApprovedStart,
    byUser?: ByUser,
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
    const { grant, raw, roots } =
      "approved" in input
        ? yield* authorizeStart(authority, input)
        : yield* authorizeOperation(authority, target, operation);
    if (
      raw
        ? !input.target || input.holdId || !sameTarget(raw, target)
        : Boolean(binding) === Boolean(byUser?.here)
    )
      return yield* failure("denied", "grant");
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
    const copy = byUser?.workspaceId;
    return {
      authority,
      grant,
      raw,
      roots: copy ? roots.map((root) => commandRoot(root, copy)) : roots,
      target,
      selected,
    };
  }, publicResult);

  const allocate = Effect.fn("ComputeController.allocate")(function* (
    request: ComputeDispatchInput,
    { authority, target }: Effect.Success<ReturnType<typeof authorize>>,
  ) {
    const { hold, target: live } = yield* verifyAccess(ports, authority, target, request.holdId);
    const { cost, sample } = live;
    const create = (yield* store.operations.ofTarget(target.targetId)).find(
      ({ value }) => value.verb === "create" && value.target && sameTarget(value.target, target),
    )?.value;
    // A job keeps its sandbox in use, which then gets more time, and it ends with that anyway.
    const latest = (create && latestEnd((yield* store.budget.get(1))?.value, create)) ?? 0;
    if (cost.kind === "included" && sample && !request.holdId) {
      yield* reconcileHolds(store);
      const holds = (yield* store.holds.forTarget(target.targetId)).map((row) => row.value);
      const resources = unreserved(sample.total, holds, authority.threadId);
      if (!fits(resources, sample.total)) return yield* failure("no_capacity", "quota");
      const now = yield* Clock.currentTimeMillis;
      const expiresAtMs = Math.min(
        now + cost.maxTtlSeconds * 1000,
        cost.validUntilMs,
        live.expiresAtMs ?? cost.validUntilMs,
      );
      return { resources, expiresAtMs: Math.max(expiresAtMs, latest) };
    }
    if (!hold) return yield* failure("no_capacity", "lease");
    const { holdId, operationId, resources, expiresAtMs } = hold.value;
    const { quote } = (yield* required(yield* store.operations.get(operationId), "lease")).value;
    if (
      !quote ||
      (cost.kind === "included" &&
        (quote.source !== "included" ||
          quote.policyRevision !== cost.policyRevision ||
          expiresAtMs > cost.validUntilMs))
    )
      return yield* failure("denied", "expired");
    yield* written(yield* store.holds.replace({ ...hold.value, state: "consumed" }, hold.version));
    const endsAtMs =
      operationId === create?.operationId ? Math.max(expiresAtMs, latest) : expiresAtMs;
    return { resources, expiresAtMs: endsAtMs, holdId, quote };
  });

  /** What the first call with this request id did, if there was one. */
  const repeated = Effect.fn("ComputeController.repeated")(function* (
    actor: ComputeActor,
    { threadId, receipt }: { readonly threadId: ThreadId; readonly receipt: ComputeReceipt },
  ) {
    const old = yield* replay(store, receipt);
    if (!old?.jobId) return { old, job: null };
    return { old, job: (yield* jobAccess(actor, { threadId, jobId: old.jobId })).job };
  });
  /** The job of an earlier call with the same request id. */
  const started = Effect.fn("ComputeController.started")(function* (
    actor: ComputeActor,
    input: ApprovedStart,
  ) {
    const { threadId } = input;
    const { namespace } = yield* policy.resolve(actor, threadId);
    const receipt = yield* newReceipt(namespace, "dispatch", input);
    return (yield* repeated(actor, { threadId, receipt })).job;
  }, publicResult);

  /** `asked` is what the caller sent, where T3 chose the rest. A retry has to match that. */
  const dispatch = Effect.fn("ComputeService.dispatch")(function* (
    actor: ComputeActor,
    input: ComputeDispatchInput | ComputePlacedOffload | ApprovedStart,
    byUser?: ByUser,
    asked: ComputeOffloadInput | ComputeDispatchInput | ApprovedStart = input,
  ): Effect.fn.Return<ComputeDispatchResult, ComputeFailure | ComputeStoreError> {
    const initial = yield* authorize(actor, input, byUser);
    const { authority, raw, target, grant, roots } = initial;
    const { operation, threadId, bindingRevision } = input;
    const offload = "snapshotDigest" in input;
    const made = yield* newReceipt(authority.namespace, offload ? "offload" : "dispatch", asked);
    const before = offload ? yield* store.operations.byRequest(made) : null;
    const retried = before && canRetryOffload(before.value, made) ? before : null;
    const receipt = retried ? { ...made, operationId: retried.value.operationId } : made;
    const { operationId } = receipt;
    // Threads in one sandbox share the installed skills, also those one of them has turned off.
    if (
      operation.kind === "skill" &&
      (yield* ports.workspaces.skillDisabled(threadId, operation.name))
    )
      return yield* failure("denied", "skill_bundle");
    const readValues = valuesFor(ports, actor, threadId);
    let values = yield* readValues;
    yield* environmentOf(operation, values, authority, raw !== null);
    const shown = (result: ComputeDispatchResult) =>
      hideSavedValues(values).result(result, operation);
    const { old, job: earlier } = retried
      ? { old: null, job: null }
      : yield* repeated(actor, { threadId, receipt });
    if (earlier) return { kind: "job", job: earlier };
    if (old?.changedPaths) return shown({ kind: "changed", paths: old.changedPaths });
    const mutation =
      processOperation(operation) || operation.kind === "write" || operation.kind === "patch";
    const selected = offload ? (byUser?.workspaceId ?? workspaceId()) : initial.selected;
    if (!raw) yield* awaitConnection(ports, authority, target);
    const worker = raw
      ? yield* rawChannel(ports, { ...authority, grants: [grant] }, raw)
      : yield* channel(ports, authority, target, operationId);
    const abortPreparation = (error: ComputeFailure) =>
      offload
        ? updateReceipt(store, operationId, { state: "failed", failure: error })
        : Effect.void;
    const abortInterrupted = Effect.gen(function* () {
      const reached = yield* store.operations.get(operationId);
      if (reached?.value.state === "reserved")
        yield* abortPreparation(failure("unavailable", "workspace"));
    }).pipe(Effect.ignore);
    if (offload) {
      if (raw) return yield* failure("denied", "grant");
      const prepared: ComputeReceipt = {
        ...receipt,
        target,
        grantId: grant.grantId,
        snapshotDigest: input.snapshotDigest,
      };
      yield* written(
        retried
          ? yield* store.operations.replace(prepared, retried.version)
          : yield* store.operations.insert(prepared),
      );
    }
    const admit = store
      .transaction(
        Effect.gen(function* (): Effect.fn.Return<
          ComputeWorkerCommand,
          ComputeFailure | ComputeStoreError
        > {
          const live = yield* authorize(actor, input, byUser);
          if (
            live.grant.grantId !== grant.grantId ||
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
          const allocation = raw ? null : yield* allocate(input, live);
          // One can be switched off, replaced or removed while the sandbox is made ready.
          values = yield* readValues;
          const environment = yield* environmentOf(operation, values, live.authority, raw !== null);
          const names = Object.keys(environment);
          const jobId = ComputeJobId.make(operationId);
          const now = yield* Clock.currentTimeMillis;
          const timeout =
            "timeoutMs" in operation && operation.timeoutMs
              ? now + operation.timeoutMs
              : grant.expiresAtMs;
          const expiresAtMs = Math.min(
            grant.expiresAtMs,
            allocation?.expiresAtMs ?? grant.expiresAtMs,
            timeout,
          );
          if (expiresAtMs <= now) return yield* failure("denied", "expired");
          const job: ComputeJob = {
            jobId,
            threadId,
            target,
            bindingRevision,
            workspaceId: selected,
            holdId: allocation?.holdId ?? null,
            operationId,
            kind: operation.kind,
            state: "dispatching",
            handle: null,
            startedAtMs: now,
            expiresAtMs,
            exit: null,
            // Its files are never brought back, so none of them count as left behind.
            ...(offload && !byUser ? { sourceSnapshotDigest: input.snapshotDigest } : {}),
          };
          yield* written(yield* store.jobs.insert(job));
          if (actor.kind === "thread") yield* addRunJob(store, threadId, jobId, names);
          const dispatched: ComputeReceipt = {
            ...base,
            jobId,
            ...(offload ? { snapshotDigest: input.snapshotDigest } : {}),
            ...(allocation?.holdId ? { holdId: allocation.holdId, quote: allocation.quote } : {}),
            ...(operation.kind === "service" ? { servicePort: operation.port } : {}),
            ...(waitedFor(operation) && { foreground: true }),
            ...(byUser && { byUser: true }),
          };
          yield* written(
            offload
              ? yield* store.operations.replace(dispatched, retried ? retried.version + 1 : 1)
              : yield* store.operations.insert(dispatched),
          );
          if ("approved" in input) return { kind: "start", jobId, expiresAtMs };
          return {
            kind: "dispatch",
            operation,
            jobId,
            expiresAtMs,
            resources: allocation?.resources ?? null,
            ...(names.length && { environment }),
          };
        }),
      )
      .pipe(publicResult);
    const command = yield* (
      offload
        ? byUser
          ? restoreOffload(ports, actor, authority, input, selected, byUser).pipe(
              Effect.andThen(admit),
            )
          : restoreOffload(ports, actor, authority, input, selected, files.keep).pipe(
              Effect.andThen(admit),
              files.alone({ threadId, target }),
            )
        : admit
    ).pipe(
      Effect.tapError(abortPreparation),
      Effect.onInterrupt(() => abortInterrupted),
    );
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
    // The caller can go away before the answer, and nothing says later what became of a write.
    const abandoned =
      "jobId" in command
        ? recordStatus(store, command.jobId, { state: "unknown" })
        : mutation
          ? unknownOutcome(store, operationId)
          : Effect.void;
    const result = yield* worker.request(request).pipe(
      Effect.onInterrupt(() => abandoned.pipe(Effect.ignore)),
      Effect.catch((error) => {
        if (mutation && refused(error))
          return (
            "jobId" in command
              ? recordRefusal(store, command.jobId, error)
              : updateReceipt(store, operationId, { state: "failed", failure: error })
          ).pipe(Effect.andThen(Effect.fail(error)));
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
      return shown({
        kind: "job",
        job,
        ...(result.status.output && { output: result.status.output }),
      });
    }
    if (!inlineReply(operation, result)) {
      if (mutation) return yield* unknownOutcome(store, operationId);
      return yield* failure("unavailable", "protocol");
    }
    if (result.kind === "changed")
      yield* updateReceipt(store, operationId, { state: "succeeded", changedPaths: result.paths });
    return shown(result);
  }, publicResult);

  return { dispatch, started };
}
