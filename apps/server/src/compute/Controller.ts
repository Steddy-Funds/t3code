import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { reconcileHolds } from "./Accounting.ts";
import { administration } from "./Administration.ts";
import { abandon, bindings } from "./Bindings.ts";
import { capacity, notStopping } from "./Capacity.ts";
import { ComputeService } from "./ComputeService.ts";
import { failure, fingerprint, publicResult, updateReceipt, type Store } from "./Core.ts";
import { dispatches } from "./Dispatch.ts";
import { closeEnded, jobs, recordStatus } from "./Jobs.ts";
import { refresh, type ControllerPorts } from "./Routing.ts";
import { snapshots } from "./Snapshots.ts";
import { captureUnattended } from "./workspace/AutoCapture.ts";

export function makeController(ports: ControllerPorts) {
  const { access, deliverCancel, notRunning, job, cancel, terminal, jobEvents, tunnel, service } =
    jobs(ports);
  return ComputeService.of({
    ...administration(ports, deliverCancel),
    ...capacity(ports, notRunning),
    ...bindings(ports, notRunning),
    ...snapshots(ports),
    job,
    cancel,
    terminal,
    jobEvents,
    tunnel,
    service,
    ...dispatches(ports, access, deliverCancel),
  });
}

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
    if (receipt.state === "dispatched" && receipt.verb !== "create" && !receipt.jobId)
      yield* updateReceipt(store, receipt.operationId, {
        state: "unknown",
        failure: failure("outcome_unknown"),
      });
    if (receipt.state === "dispatched" && receipt.verb === "stop" && receipt.target)
      yield* notStopping(store, receipt.target, "unknown");
  }
  for (const { value: job } of yield* store.jobs.active())
    if (job.state === "dispatching") yield* recordStatus(store, job.jobId, { state: "unknown" });
}, publicResult);

export const reconcile = Effect.fn("ComputeController.reconcile")(function* (
  ports: ControllerPorts,
) {
  const { store } = ports;
  const { settle } = jobs(ports);
  yield* store.transaction(reconcileHolds(store));
  yield* closeEnded(store);
  const active = yield* store.jobs.active();
  const used = [...active, ...(yield* store.bindings.active()), ...(yield* store.holds.active())];
  if (!used.length) return;
  yield* refresh(ports, {
    namespace: fingerprint(["compute-monitor", ports.environmentId]),
    runtimeMode: "approval-required",
    interactionMode: "plan",
  });
  yield* Effect.forEach(
    active,
    ({ value: { jobId } }) => settle(jobId).pipe(Effect.timeout("15 seconds"), Effect.ignore),
    { discard: true, concurrency: 4 },
  );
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
      const controller = makeController(ports);
      yield* reconcile(ports).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Compute reconciliation deferred", { code: error.code }),
        ),
        Effect.repeat(Schedule.spaced("30 seconds")),
        Effect.forkScoped,
      );
      yield* captureUnattended(ports.store, controller.capture).pipe(Effect.forkScoped);
      return controller;
    }),
  );
