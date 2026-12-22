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
  type ComputeListInput,
  type ComputeMachine,
  type ComputeOffloadInput,
  type ComputeRunElsewhereInput,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type ComputeThreadInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { nextSandbox } from "./Allowance.ts";
import { CREATED_ROOT } from "./Capacity.ts";
import type { ComputeActor, ComputeAuthority } from "./ComputePorts.ts";
import type { ComputeStoreError } from "./ComputeStore.ts";
import {
  failure,
  fingerprint,
  openThread,
  publicResult,
  readBinding,
  ref,
  sameTarget,
  sandboxScope,
} from "./Core.ts";
import type { ByUser } from "./Dispatch.ts";
import { complete } from "./Jobs.ts";
import type { ControllerPorts } from "./Routing.ts";
import { isTaken, verifyAccess } from "./WorkspaceAccess.ts";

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
    readonly create: Call<ComputeCreateInput, ComputeSandboxTarget>;
    readonly capture: Call<ComputeCaptureInput, ComputeCaptureResult>;
    readonly dispatch: (
      actor: ComputeActor,
      input: ComputeDispatchInput | ComputeOffloadInput,
      byUser?: ByUser,
    ) => Effect.Effect<ComputeDispatchResult, ComputeFailure>;
  },
) {
  const { store, policy, workspaces, environmentId } = ports;
  /** The copies under way, by the folder they go to. */
  const copying = new Set<string>();

  const machinesOf = Effect.fnUntraced(function* (authority: ComputeAuthority, bound: boolean) {
    const { machines } = yield* policy.machines(authority);
    return machines.filter(
      (machine): machine is ComputeMachine & { access: NonNullable<ComputeMachine["access"]> } =>
        machine.access !== null &&
        machine.access.operations.includes("exec") &&
        (bound || machine.environmentId !== environmentId),
    );
  });

  /** Where the thread's files may go for one command. A new copy replaces the one before. */
  const folderAt = Effect.fnUntraced(function* (
    authority: ComputeAuthority,
    target: ComputeTargetRef,
  ) {
    const { threadId } = authority;
    const { binding } = (yield* readBinding(store, threadId)).status;
    const root = sandboxScope(authority, target, "offload")?.roots[0];
    if (
      !root ||
      !sandboxScope(authority, target, "exec") ||
      (binding && sameTarget(binding.target, target))
    )
      return yield* failure("denied", "grant");
    yield* verifyAccess(ports, authority, target);
    if (yield* isTaken(store, threadId, target, [root])) return yield* failure("denied", "roots");
    return root;
  });

  /** Another command of the thread there may be using the copy that a new one would replace. */
  const checkFree = Effect.fnUntraced(function* (threadId: ThreadId, target: ComputeTargetRef) {
    const jobs = yield* store.jobs.forThread(threadId);
    if (jobs.some(({ value }) => sameTarget(value.target, target) && !complete(value)))
      return yield* failure("busy", "job");
  });

  /** The new sandbox T3 would make now, of the thread's own rights. */
  const planNew = Effect.fnUntraced(function* (authority: ComputeAuthority) {
    const { threadId, grants, interactionMode, runtimeMode } = authority;
    const rights = grants.flatMap(({ scope }) => (scope.kind === "create" ? [scope] : []));
    const next = yield* nextSandbox(store, threadId, rights.length ? rights : undefined);
    if (!next || rights.length) return next;
    if (interactionMode === "plan") return { problem: { reason: "interaction_mode" } as const };
    if (runtimeMode !== "full-access") return { problem: { reason: "access_mode" } as const };
    return null;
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
        product: rate.product,
        hourlyMicros: rate.hourlyMicros,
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
      yield* checkFree(threadId, place.target);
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

  /** The thread's files as they are now, for a folder at `root`. */
  const saveFiles = Effect.fnUntraced(function* (
    actor: ComputeActor,
    input: ComputeRunElsewhereInput,
    root: string,
  ) {
    const { threadId } = input;
    const { binding, revision } = (yield* readBinding(store, threadId)).status;
    if (!binding) {
      const { policyRevision } = yield* policy.resolve(actor, threadId);
      const here = yield* workspaces.captureHere(threadId, root, policyRevision);
      return { bindingRevision: revision, snapshotDigest: here.digest, byUser: { here } };
    }
    const saved = yield* calls.capture(actor, {
      threadId,
      bindingRevision: revision,
      clientRequestId: requestId(input, "files"),
    });
    if (saved.kind === "approval") return yield* failure("approval_required", "workspace");
    return { bindingRevision: revision, snapshotDigest: saved.snapshot.digest, byUser: {} };
  });

  const makeSandbox = Effect.fnUntraced(function* (
    actor: ComputeActor,
    input: ComputeRunElsewhereInput,
    place: Extract<ComputeRunElsewhereInput["place"], { kind: "new" }>,
  ) {
    const { threadId } = input;
    const { adapterId, product, maxCostMicros } = place;
    const next = yield* nextSandbox(store, threadId, [
      { kind: "create", adapterId, products: [product] },
    ]);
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
    if (next.plan.maxCostMicros > maxCostMicros) return yield* failure("budget_exceeded", "rate");
    return yield* calls.create(actor, {
      ...next.plan,
      threadId,
      clientRequestId: requestId(input, "create"),
      adapterId,
      product,
    });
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
      root: string,
      files: Effect.Success<ReturnType<typeof saveFiles>>,
    ) {
      const key = fingerprint([threadId, target]);
      if (copying.has(key)) return yield* failure("busy", "job");
      copying.add(key);
      return yield* checkFree(threadId, target).pipe(
        Effect.andThen(onStep()),
        Effect.andThen(
          calls.dispatch(
            actor,
            {
              threadId,
              clientRequestId,
              bindingRevision: files.bindingRevision,
              snapshotDigest: files.snapshotDigest,
              target,
              operation: operation(root),
            },
            files.byUser,
          ),
        ),
        Effect.flatMap(sent),
        Effect.ensuring(Effect.sync(() => copying.delete(key))),
      );
    });
    yield* onStep();
    if (place.kind === "sandbox") {
      const root = yield* folderAt(yield* policy.resolve(actor, threadId), place.target);
      return yield* copyAndRun(place.target, root, yield* saveFiles(actor, input, root));
    }
    // Before the sandbox, which costs money even when the files can't be copied.
    const files = yield* saveFiles(actor, input, CREATED_ROOT);
    yield* onStep();
    const made = yield* makeSandbox(actor, input, place);
    yield* onStep(made.name);
    const root = yield* folderAt(yield* policy.resolve(actor, threadId), made);
    return yield* copyAndRun(ref(made), root, files);
  }, publicResult);

  return { elsewherePlaces, elsewherePlace, startElsewhere };
}
