import {
  ComputeClientRequestId,
  ComputeFailure,
  type ComputeCaptureInput,
  type ComputeCaptureResult,
  type ComputeCreateInput,
  type ComputeDispatchInput,
  type ComputeDispatchResult,
  type ComputeEligibility,
  type ComputeElsewherePlaces,
  type ComputeJob,
  type ComputeJobInput,
  type ComputeListInput,
  type ComputeMachine,
  type ComputeOffloadInput,
  type ComputeRunElsewhereInput,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ComputeThreadInput,
  type ComputeWorkspaceId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { nextSandbox, startProblem } from "./Allowance.ts";
import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  commandRoot,
  failure,
  fingerprint,
  openThread,
  pickedProvider,
  publicResult,
  readBinding,
  ref,
  required,
  sameTarget,
  sandboxScope,
} from "./Core.ts";
import type { ByUser } from "./Dispatch.ts";
import { complete } from "./Jobs.ts";
import { hasEnded, isGivenUp } from "./Placement.ts";
import { awaitConnection, type ControllerPorts } from "./Routing.ts";
import { modeProblem } from "./Start.ts";
import { verifyAccess, workspaceAccess, workspaceId } from "./WorkspaceAccess.ts";

/** A snapshot has to name a folder. Every copy of it has a path of its own. */
const SAVED_ROOT = "/project";

/** Whether the job can have begun although no answer came. Its id is then that of what sent it. */
export const mayRun = ({ code, operationId }: ComputeFailure) =>
  code === "outcome_unknown" && operationId !== undefined;

type Call<I, O> = (actor: ComputeActor, input: I) => Effect.Effect<O, ComputeFailure>;

export interface ComputeStartElsewhere {
  readonly input: ComputeRunElsewhereInput;
  /** Before each step, with the name of the place once a new one has it. Its failure ends the start. */
  readonly onStep: (place?: string) => Effect.Effect<void, ComputeFailure>;
}

/** One command that a person runs in a sandbox or on another machine, while the thread stays. */
export function elsewhere(
  ports: ControllerPorts,
  calls: {
    readonly list: Call<ComputeListInput, ReadonlyArray<ComputeEligibility>>;
    readonly create: (
      actor: ComputeActor,
      input: ComputeCreateInput,
      forCommand: true,
    ) => Effect.Effect<ComputeSandboxTarget, ComputeFailure>;
    readonly capture: Call<ComputeCaptureInput, ComputeCaptureResult>;
    readonly discard: (
      threadId: ThreadId,
      target: ComputeTargetRef,
    ) => Effect.Effect<void, ComputeFailure | ComputeStoreError>;
    readonly dispatch: (
      actor: ComputeActor,
      input: ComputeDispatchInput | ComputeOffloadInput,
      byUser?: ByUser,
    ) => Effect.Effect<ComputeDispatchResult, ComputeFailure>;
  },
) {
  const { store, policy, workspaces, environmentId } = ports;

  const machinesOf = Effect.fnUntraced(function* (authority: ComputeAuthority, bound: boolean) {
    const { machines } = yield* policy.machines(authority);
    return machines.filter(
      (machine): machine is ComputeMachine & { access: NonNullable<ComputeMachine["access"]> } =>
        machine.access !== null &&
        machine.access.operations.includes("exec") &&
        (bound || machine.environmentId !== environmentId),
    );
  });

  /** The thread's own folder there. A command gets another one, beside it. */
  const folderAt = Effect.fnUntraced(function* (
    authority: ComputeAuthority,
    target: ComputeTargetRef,
  ) {
    const { binding } = (yield* readBinding(store, authority.threadId)).status;
    const root = sandboxScope(authority, target, "offload")?.roots[0];
    if (
      !root ||
      !sandboxScope(authority, target, "exec") ||
      (binding && sameTarget(binding.target, target))
    )
      return yield* failure("denied", "grant");
    const { target: live, hold } = yield* verifyAccess(ports, authority, target);
    // A command would use up a place that the agent reserved for a job of its own.
    if (live.cost.kind !== "included" && hold?.value.kind !== "exclusive")
      return yield* failure("no_capacity", "lease");
    return root;
  });

  /** Deletes a command's folder, with all it changed there. */
  const clearFolder = Effect.fnUntraced(function* (
    threadId: ThreadId,
    target: ComputeTargetRef,
    id: ComputeWorkspaceId,
  ) {
    const actor = { kind: "t3", threadId } as const;
    const authority = yield* policy.resolve(actor, threadId);
    const scope = sandboxScope(authority, target, "capture");
    if (!scope) return yield* failure("denied", "grant");
    const { revision } = (yield* readBinding(store, threadId)).status;
    const roots = scope.roots.map((root) => commandRoot(root, id));
    const copy = { threadId, workspaceId: id, target, roots, revision };
    yield* workspaceAccess(ports, actor, authority, copy, "capture").request({
      kind: "empty",
      saved: null,
      folderOnly: true,
    });
  });

  /** The new sandbox T3 would make now, of the thread's own rights. */
  const planNew = Effect.fnUntraced(function* (authority: ComputeAuthority) {
    const { threadId, grants } = authority;
    const picked = yield* pickedProvider(store, threadId);
    // First where a person had the thread's own sandboxes made.
    const rights = grants
      .flatMap(({ scope }) => (scope.kind === "create" ? [scope] : []))
      .toSorted((a, b) => Number(b.adapterId === picked) - Number(a.adapterId === picked));
    const next = yield* nextSandbox(ports, threadId, {
      ...(rights.length && { rights }),
      alone: true,
      against: (adapter) =>
        startProblem(ports, threadId, adapter).pipe(Effect.orElseSucceed(() => null)),
    });
    if (!next || rights.length) return next;
    const problem = modeProblem(authority);
    return problem && { problem };
  });

  const elsewherePlaces = Effect.fn("ComputeService.elsewherePlaces")(function* (
    actor: ComputeActor,
    { threadId }: ComputeThreadInput,
  ): Effect.fn.Return<ComputeElsewherePlaces, ComputeFailure | ComputeStoreError> {
    const listed = yield* calls.list(actor, { threadId });
    const authority = yield* policy.resolve(actor, threadId);
    const { binding } = (yield* readBinding(store, threadId)).status;
    const sandboxes = yield* Effect.filter(listed, ({ target }) =>
      folderAt(authority, target).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
    );
    const machines = yield* machinesOf(authority, binding !== null);
    const next = yield* planNew(authority);
    if (!next) return { sandboxes, machines };
    if ("problem" in next) return { sandboxes, machines, new: { problem: next.problem } };
    const { adapter, rate, plan } = next;
    return {
      sandboxes,
      machines,
      new: {
        ...plan,
        adapterId: adapter.adapterId,
        provider: adapter.provider,
        name: adapter.name,
        product: rate.product,
        hourlyMicros: rate.hourlyMicros,
        ...(next.startMicros && { maxStartMicros: next.startMicros }),
      },
    };
  }, publicResult);

  /** What the place is called. Fails where the command could not start there now. */
  const elsewherePlace = Effect.fn("ComputeService.elsewherePlace")(function* (
    actor: ComputeActor,
    { threadId, place }: ComputeRunElsewhereInput,
  ) {
    const authority = yield* policy.resolve(actor, threadId);
    yield* openThread(store, threadId);
    const { binding } = (yield* readBinding(store, threadId)).status;
    if (place.kind === "machine") {
      const machines = yield* machinesOf(authority, binding !== null);
      const machine = machines.find(({ access }) => sameTarget(access.target, place.target));
      return machine ? machine.name : yield* failure("denied", "grant");
    }
    if (place.kind === "sandbox") {
      yield* folderAt(authority, place.target);
      const target = (yield* store.targets.get(place.target.targetId))?.value;
      return target ? target.name : yield* failure("not_found", "generation");
    }
    const adapter = (yield* store.adapters.get(place.adapterId))?.value;
    if (
      !adapter ||
      !authority.grants.some(
        ({ scope }) =>
          scope.kind === "create" &&
          scope.adapterId === place.adapterId &&
          scope.products.includes(place.product),
      )
    )
      return yield* failure("denied", "grant");
    return adapter.name;
  }, publicResult);

  const requestId = (input: ComputeRunElsewhereInput, step: string) =>
    ComputeClientRequestId.make(`elsewhere:${step}:${fingerprint(input.clientRequestId)}`);

  /** The thread's files as they are now. */
  const saveFiles = Effect.fnUntraced(function* (
    actor: ComputeActor,
    input: ComputeRunElsewhereInput,
    step: string,
  ) {
    const { threadId } = input;
    const { binding, revision } = (yield* readBinding(store, threadId)).status;
    if (!binding) {
      const { policyRevision } = yield* policy.resolve(actor, threadId);
      const here = yield* workspaces.captureHere(threadId, SAVED_ROOT, policyRevision);
      return { bindingRevision: revision, snapshotDigest: here.digest, here };
    }
    // As the thread's other saves: what a person would have to approve stays behind.
    const saved = yield* calls.capture(
      { kind: "t3", threadId },
      { threadId, bindingRevision: revision, clientRequestId: requestId(input, step) },
    );
    if (saved.kind === "approval") return yield* failure("approval_required", "workspace");
    return { bindingRevision: revision, snapshotDigest: saved.snapshot.digest };
  });

  const makeSandbox = Effect.fnUntraced(function* (
    actor: ComputeActor,
    input: ComputeRunElsewhereInput,
    place: Extract<ComputeRunElsewhereInput["place"], { kind: "new" }>,
  ) {
    const { threadId } = input;
    const { adapterId, product, maxCostMicros, maxStartMicros } = place;
    const { grants } = yield* policy.resolve(actor, threadId);
    const rights = grants.flatMap(({ scope }) =>
      scope.kind === "create" && scope.adapterId === adapterId ? [scope] : [],
    );
    const next = rights.length
      ? yield* nextSandbox(ports, threadId, { rights, alone: true })
      : null;
    if (!next) return yield* failure("denied", "grant");
    if ("problem" in next) {
      const quota = "quota" in next.problem ? next.problem.quota : undefined;
      return yield* new ComputeFailure({
        code: "budget_exceeded",
        reason: quota ? "quota" : "cap",
        ...(quota && { quota }),
      });
    }
    // The person agreed to what the dialog showed them.
    if (next.rate.product !== product || next.plan.maxCostMicros > maxCostMicros)
      return yield* failure("budget_exceeded", "rate");
    return yield* calls
      .create(
        actor,
        {
          ...next.plan,
          threadId,
          clientRequestId: requestId(input, "create"),
          adapterId,
          product,
          ...(next.docker && { docker: true as const }),
          ...(maxStartMicros && { maxStartMicros }),
        },
        true,
      )
      .pipe(
        // The command never got there, whatever became of the sandbox.
        Effect.mapError((error) =>
          error.code === "outcome_unknown" ? failure("outcome_unknown", "provider") : error,
        ),
      );
  });

  const sent = (result: ComputeDispatchResult) =>
    result.kind === "job"
      ? Effect.succeed(result.job)
      : Effect.fail(failure("unavailable", "protocol"));

  const startElsewhere = Effect.fn("ComputeService.startElsewhere")(function* (
    actor: ComputeActor,
    { input, onStep }: ComputeStartElsewhere,
  ): Effect.fn.Return<ComputeJob, ComputeFailure | ComputeStoreError> {
    const { threadId, place, command } = input;
    const operation = (cwd: string) => ({ kind: "exec" as const, cwd, command, detached: true });
    const clientRequestId = requestId(input, "run");
    if (place.kind === "machine") {
      const authority = yield* policy.resolve(actor, threadId);
      const { binding, revision } = (yield* readBinding(store, threadId)).status;
      const machines = yield* machinesOf(authority, binding !== null);
      const folder = machines.find(({ access }) => sameTarget(access.target, place.target))?.access
        .folders[0];
      if (!folder) return yield* failure("denied", "grant");
      yield* onStep();
      return yield* calls
        .dispatch(
          actor,
          {
            threadId,
            clientRequestId,
            bindingRevision: revision,
            target: place.target,
            operation: operation(folder),
          },
          {},
        )
        .pipe(Effect.flatMap(sent));
    }
    const copyAndRun = Effect.fnUntraced(function* (
      target: ComputeTargetRef,
      id: ComputeWorkspaceId,
    ) {
      const authority = yield* policy.resolve(actor, threadId);
      const root = yield* folderAt(authority, target);
      // Before the save, which another one of the thread would replace during a long wait.
      yield* awaitConnection(ports, authority, target);
      const { here, ...files } = yield* saveFiles(actor, input, "files");
      yield* onStep();
      return yield* calls
        .dispatch(
          actor,
          {
            threadId,
            clientRequestId,
            ...files,
            target,
            operation: operation(commandRoot(root, id)),
          },
          { workspaceId: id, ...(here && { here }) },
        )
        .pipe(Effect.flatMap(sent));
    });
    /** What was made for a command that then doesn't run. Its own error is the one that counts. */
    const undo = (
      error: ComputeFailure | ComputeStoreError,
      effect: Effect.Effect<void, ComputeFailure | ComputeStoreError>,
    ) =>
      error._tag === "ComputeFailure" && mayRun(error)
        ? Effect.void
        : effect.pipe(Effect.timeout("15 seconds"), Effect.ignore);
    const id = workspaceId();
    yield* onStep();
    if (place.kind === "sandbox")
      return yield* copyAndRun(place.target, id).pipe(
        Effect.tapError((error) => undo(error, clearFolder(threadId, place.target, id))),
      );
    // Before the sandbox, which costs money even when the files can't be copied.
    yield* saveFiles(actor, input, "check");
    yield* onStep();
    const made = yield* makeSandbox(actor, input, place);
    return yield* onStep(made.name).pipe(
      Effect.andThen(copyAndRun(ref(made), id)),
      Effect.tapError((error) => undo(error, calls.discard(threadId, ref(made)))),
    );
  }, publicResult);

  /** The job as last recorded, also where the thread can't reach its place any more. */
  const elsewhereJob = Effect.fn("ComputeService.elsewhereJob")(function* ({
    threadId,
    jobId,
  }: ComputeJobInput) {
    const { value: job } = yield* required(yield* store.jobs.get(jobId), "job");
    return job.threadId === threadId ? job : yield* failure("denied", "job");
  }, publicResult);

  const elsewhereCutOff = Effect.fn("ComputeService.elsewhereCutOff")(function* ({
    target,
    exit,
    expiresAtMs,
  }: ComputeJob) {
    const made = (yield* store.targets.get(target.targetId))?.value;
    const now = yield* Clock.currentTimeMillis;
    if (made && sameTarget(made, target)) {
      // T3 takes what runs in a sandbox it gave up as ended, though it may still run there.
      if (isGivenUp(made, now)) return failure("unavailable", "channel");
      // With time left in a sandbox that runs on, only a new worker ends it.
      if (
        exit &&
        exit.confirmedAtMs < expiresAtMs &&
        made.status === "running" &&
        !hasEnded(made, target, now)
      )
        return failure("unavailable", "generation");
    }
    return failure("denied", "expired");
  }, publicResult);

  const clearElsewhere = Effect.fn("ComputeService.clearElsewhere")(function* (
    input: ComputeJobInput,
  ) {
    const job = yield* elsewhereJob(input);
    if (!complete(job)) return yield* failure("busy", "job");
    const receipt = (yield* store.operations.get(job.operationId))?.value;
    // On a machine it ran in a folder that was there before.
    if (receipt?.byUser && receipt.verb === "offload")
      yield* clearFolder(job.threadId, job.target, job.workspaceId);
  }, publicResult);

  return {
    elsewherePlaces,
    elsewherePlace,
    startElsewhere,
    elsewhereJob,
    elsewhereCutOff,
    clearElsewhere,
  };
}
