import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import { reconcileHolds } from "./Accounting.ts";
import { administration } from "./Administration.ts";
import { bindings } from "./Bindings.ts";
import { capacity } from "./Capacity.ts";
import { ComputeService } from "./ComputeService.ts";
import { failure, fingerprint, publicResult, updateReceipt, written, type Store } from "./Core.ts";
import { dispatches } from "./Dispatch.ts";
import { jobs } from "./Jobs.ts";
import { refresh, type ControllerPorts } from "./Routing.ts";
import { snapshots } from "./Snapshots.ts";

export function makeController(ports: ControllerPorts) {
  const { access, deliverCancel, job, cancel, terminal, jobEvents, tunnel, service } = jobs(ports);
  return ComputeService.of({
    ...administration(ports, deliverCancel),
    ...capacity(ports),
    ...bindings(ports),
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

// A crash can leave a preparation without its publication transaction. The old verified
// workspace stays attached during replacement, and an incomplete first bind stays sealed.
export const recoverPreparations = Effect.fn("ComputeController.recoverPreparations")(function* (
  store: Store,
) {
  for (const { value: receipt } of yield* store.operations.pending()) {
    if (receipt.state === "reserved" && receipt.verb === "offload") {
      yield* updateReceipt(store, receipt.operationId, {
        state: "failed",
        failure: failure("unavailable", "workspace"),
      });
      continue;
    }
    if (
      receipt.state !== "reserved" ||
      !receipt.binding ||
      !receipt.threadId ||
      (receipt.verb !== "bind" && receipt.verb !== "replace")
    )
      continue;
    const row = yield* store.bindings.get(receipt.threadId);
    const binding = row?.value.binding;
    const error = failure("unavailable", "workspace");
    if (
      row &&
      binding &&
      binding.revision === receipt.binding.revision &&
      (binding.state === "preparing" || binding.state === "replacing")
    ) {
      yield* written(
        yield* store.bindings.replace(
          {
            ...row.value,
            binding: { ...binding, state: "blocked", failure: error },
          },
          row.version,
        ),
      );
    }
    yield* updateReceipt(store, receipt.operationId, { state: "failed", failure: error });
  }
}, publicResult);

export const reconcile = Effect.fn("ComputeController.reconcile")(function* (
  ports: ControllerPorts,
) {
  const { store } = ports;
  const { settle } = jobs(ports);
  yield* store.transaction(reconcileHolds(store));
  const active = yield* store.jobs.active();
  if (!active.length && !(yield* store.bindings.active()).length) return;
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
      yield* ports.store.transaction(recoverPreparations(ports.store)).pipe(publicResult);
      const controller = makeController(ports);
      yield* reconcile(ports).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Compute reconciliation deferred", { code: error.code }),
        ),
        Effect.repeat(Schedule.spaced("30 seconds")),
        Effect.forkScoped,
      );
      return controller;
    }),
  );
