import { COMPUTE_MACHINE, type ComputeThreadInput } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { reconcileHolds } from "./Accounting.ts";
import { administration } from "./Administration.ts";
import { advice } from "./Advice.ts";
import { abandon, bindings, isSaved } from "./Bindings.ts";
import { capacity, notStopping } from "./Capacity.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import { ComputeService } from "./ComputeService.ts";
import { failure, fingerprint, publicResult, ref, updateReceipt, type Store } from "./Core.ts";
import { dispatches } from "./Dispatch.ts";
import { elsewhere } from "./Elsewhere.ts";
import type { Refusals } from "./Extension.ts";
import { hub } from "./Hub.ts";
import { closeEnded, jobs, recordStatus } from "./Jobs.ts";
import { machineAccess } from "./MachineAccess.ts";
import { machinePorts } from "./MachinePorts.ts";
import { moves } from "./Moves.ts";
import { holdsJobFiles, jobFiles } from "./OffloadWork.ts";
import { connectionOf } from "./Placement.ts";
import { providers } from "./Providers.ts";
import { publishedFiles } from "./PublishedFile.ts";
import { reclaim, sinceSave, watchPreview, type Previews } from "./Reclaim.ts";
import { returns } from "./Return.ts";
import { refresh, waitOut, type ControllerPorts } from "./Routing.ts";
import { emptying } from "./Emptying.ts";
import { runs } from "./Runs.ts";
import { sharing, type Arrivals } from "./Sharing.ts";
import { snapshots } from "./Snapshots.ts";
import { starts } from "./Start.ts";
import { switches } from "./Switch.ts";
import { threadFiles } from "./ThreadFiles.ts";
import { captureUnattended } from "./workspace/AutoCapture.ts";

function makeAll(
  ports: ControllerPorts,
  previews: Previews = new Map(),
  refusals: Refusals = new Map(),
) {
  const running = jobs(ports);
  const { access, deliverCancel, notRunning, turnStopped } = running;
  const { job, jobOutput, cancel, terminal, jobEvents, tunnel, connect, service } = running;
  const files = jobFiles(ports, running.settle);
  const arrivals: Arrivals = new Map();
  const { recoverCreate, discard, reserveCreate, provide, ...sandboxes } = capacity(
    ports,
    notRunning,
    files.keepAll,
    arrivals,
  );
  const lending = hub(ports, { reserveCreate, provide, recoverCreate });
  const { openPorts, closeTo, ...machinePort } = machinePorts(ports);
  const {
    dispatch,
    offload,
    started: startedJob,
  } = dispatches(ports, access, deliverCancel, files, closeTo);
  const saved = snapshots(ports, access, files, { dispatch, started: startedJob });
  const { emptyLater, emptyUnused } = emptying(ports, saved.capture);
  const { leave, left, mayLeave, startFromParent, moveTo, ...bound } = bindings(
    ports,
    notRunning,
    files,
    emptyLater,
    refusals,
  );
  const shared = sharing(ports, arrivals);
  const { makeRoom, stopUnused } = reclaim(
    ports,
    previews,
    arrivals,
    saved.capture,
    files.keepAll,
    refusals,
  );
  const started = starts(
    ports,
    { ...sandboxes, recoverCreate, discard },
    { ...bound, leave, startFromParent },
    { makeRoom },
    files,
    shared,
  );
  const { startPlace, startSandbox, dropSandbox } = started;
  const { move, settled, resume } = moves(
    ports,
    started,
    { moveTo },
    { ...sandboxes, discard },
    running,
    saved.capture,
    emptyLater,
  );
  const administered = administration(ports, deliverCancel, saved.capture, files.keepAll, lending);
  const switched = switches(ports, { ...bound, leave }, { settled }, { discard }, running, saved);
  const binding = Effect.fn("ComputeController.binding")(function* (
    actor: ComputeActor,
    input: ComputeThreadInput,
  ) {
    const status = yield* bound.binding(actor, input);
    const open = openPorts(input.threadId);
    return status.binding && open.length ? { ...status, ports: open } : status;
  });
  const controller = ComputeService.of({
    ...administered,
    ...providers(ports, administered.stopSandbox, saved.capture, files.keepAll, lending),
    lender: lending.lender,
    ...sandboxes,
    ...advice(ports, sandboxes.list, shared),
    ...bound,
    outwait: Effect.fn("ComputeController.outwait")((threadId) =>
      waitOut(ports.store, threadId, Effect.void),
    ),
    thisMachine: ports.policy.thisMachine,
    binding,
    startPlace,
    linkState: lending.linkState,
    startSandbox,
    dropSandbox,
    move,
    settled,
    ...switched,
    turnStopped,
    ...saved,
    ...publishedFiles(ports),
    ...threadFiles(ports),
    returnToMachine: returns(ports, { leave, left, mayLeave }, saved),
    ...runs(ports),
    job,
    jobOutput,
    cancel,
    terminal,
    jobEvents,
    tunnel: (actor, input, outgoing) =>
      Stream.scoped(
        Stream.unwrap(
          Effect.as(watchPreview(previews, input.serviceJobId), tunnel(actor, input, outgoing)),
        ),
      ),
    connect,
    service,
    ...machineAccess(ports),
    ...machinePort,
    dispatch,
    offload,
    ...elsewhere(ports, {
      list: sandboxes.list,
      create: sandboxes.create,
      discard,
      capture: saved.capture,
      dispatch,
    }),
  });
  return {
    controller,
    resumeMoves: resume,
    stopUnused,
    emptyUnused,
    stopLeft: lending.stopLeft,
  };
}

export const makeController = (ports: ControllerPorts, previews?: Previews, refusals?: Refusals) =>
  makeAll(ports, previews, refusals).controller;

// A crash can leave a preparation without its publication transaction. It ends as a failure would.
// Nothing sent before it is still under way, so it no longer counts as running.
export const recoverPreparations = Effect.fn("ComputeController.recoverPreparations")(function* (
  store: Store,
) {
  for (const { value: receipt } of yield* store.operations.pending()) {
    const error = failure("unavailable", "workspace");
    if (receipt.state === "reserved" && receipt.verb === "offload")
      yield* updateReceipt(store, receipt.operationId, { state: "failed", failure: error });
    if (receipt.verb === "bind" || receipt.verb === "replace")
      yield* abandon(store, receipt.operationId, error);
    if (receipt.state === "dispatched" && !receipt.jobId)
      yield* updateReceipt(store, receipt.operationId, {
        state: "unknown",
        failure: failure("outcome_unknown"),
      });
    if (receipt.state === "dispatched" && receipt.verb === "stop" && receipt.target)
      yield* notStopping(store, receipt.target, "unknown");
  }
  // The thread they were given to never started.
  for (const { value: grant, version } of yield* store.grants.beforeStart())
    yield* store.grants.replace(
      { ...grant, revision: grant.revision + 1, revokedAtMs: yield* Clock.currentTimeMillis },
      version,
    );
  for (const { value: job } of yield* store.jobs.active())
    if (job.state === "dispatching") yield* recordStatus(store, job.jobId, { state: "unknown" });
  // The lines to the sandboxes ended with the server that held them.
  for (const { value: adapter } of yield* store.adapters.all())
    for (const { value, version } of yield* store.targets.forAdapter(adapter.adapterId))
      if (adapter.enabled && value.channelReady)
        yield* store.targets.replace(
          { ...value, channelReady: false, connection: "connecting" },
          version,
        );
}, publicResult);

/** Asks what became of creates whose answer was lost, so that none keeps its quota and money. */
export const recoverCreates = Effect.fn("ComputeController.recoverCreates")(function* (
  ports: ControllerPorts,
) {
  const { notRunning, settle } = jobs(ports);
  const { recoverCreate, discard } = capacity(ports, notRunning, jobFiles(ports, settle).keepAll);
  const creates = yield* ports.store.operations.provisions(yield* Clock.currentTimeMillis);
  yield* Effect.forEach(
    creates.filter(({ value }) => value.state === "unknown"),
    ({ value: { operationId, threadId } }) =>
      Effect.gen(function* () {
        const target = yield* recoverCreate(operationId);
        const { givenUp } = (yield* ports.store.operations.get(operationId))?.value ?? {};
        if (!target || !threadId || !givenUp) return;
        yield* discard(threadId, ref(target));
      }).pipe(Effect.ignore),
    { discard: true, concurrency: 4 },
  );
}, publicResult);

/** The sandboxes of linked machines in which everything is saved, so that those may stop them. */
const savedTargets = Effect.fn("ComputeController.savedTargets")(function* (store: Store) {
  const saved = [];
  for (const { value: adapter } of yield* store.adapters.all()) {
    if (adapter.provider !== COMPUTE_MACHINE) continue;
    for (const { value: target } of yield* store.targets.forAdapter(adapter.adapterId)) {
      if (target.status !== "running") continue;
      const there = yield* store.bindings.forTarget(target.targetId);
      const unsaved = yield* Effect.filter(there, (row) =>
        Effect.map(isSaved(store, row.value), (all) => !all),
      );
      if (!unsaved.length && !(yield* holdsJobFiles(store, target))) saved.push(ref(target));
    }
  }
  return saved;
});

/** Answers whether a sandbox in use is still connecting, so that the next look comes soon. */
export const reconcile = Effect.fn("ComputeController.reconcile")(function* (
  ports: ControllerPorts,
) {
  const { store } = ports;
  const { settle } = jobs(ports);
  yield* store.transaction(reconcileHolds(store));
  const active = yield* store.jobs.active();
  const bound = yield* store.bindings.active();
  const holds = yield* store.holds.active();
  // What has stopped is only settled once a listing says so.
  const unsettled = yield* store.operations.unsettled();
  const used = active.length + bound.length + holds.length + unsettled.length > 0;
  if (used)
    yield* refresh(
      ports,
      {
        namespace: fingerprint(["compute-monitor", ports.environmentId]),
        runtimeMode: "approval-required",
        interactionMode: "plan",
      },
      undefined,
      yield* savedTargets(store),
    );
  yield* closeEnded(store);
  yield* Effect.forEach(
    active,
    ({ value: { jobId } }) => settle(jobId).pipe(Effect.timeout("15 seconds"), Effect.ignore),
    { discard: true, concurrency: 4 },
  );
  const now = yield* Clock.currentTimeMillis;
  for (const { binding } of bound.map((row) => row.value)) {
    const target = binding && (yield* store.targets.get(binding.target.targetId))?.value;
    if (target && connectionOf(target, binding.target, now) === "connecting") return true;
  }
  return false;
}, publicResult);

export const layer = <E, R>(dependencies: Effect.Effect<ControllerPorts, E, R>) =>
  Layer.effect(
    ComputeService,
    Effect.gen(function* () {
      const ports = yield* dependencies;
      // One unreadable record must not keep the server, and every thread without a sandbox, down.
      yield* ports.store.transaction(recoverPreparations(ports.store)).pipe(
        publicResult,
        Effect.catch((error) =>
          Effect.logError("Compute could not read its records of interrupted work", {
            code: error.code,
          }),
        ),
      );
      const { controller, resumeMoves, stopUnused, emptyUnused, stopLeft } = makeAll(ports);
      yield* resumeMoves.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Moves to other sandboxes not resumed", { code: error.code }),
        ),
      );
      yield* reconcile(ports).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Compute reconciliation deferred", { code: error.code }).pipe(
            Effect.as(false),
          ),
        ),
        Effect.flatMap((connecting) => Effect.sleep(connecting ? "2 seconds" : "30 seconds")),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* recoverCreates(ports).pipe(
        Effect.ignore,
        Effect.andThen(Effect.sleep("30 seconds")),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* captureUnattended(ports.store, controller.capture, (binding, status) =>
        sinceSave(ports, binding, status),
      ).pipe(Effect.forkScoped);
      yield* stopUnused.pipe(Effect.forkScoped);
      yield* emptyUnused.pipe(Effect.forkScoped);
      yield* stopLeft.pipe(Effect.forkScoped);
      return controller;
    }),
  );
