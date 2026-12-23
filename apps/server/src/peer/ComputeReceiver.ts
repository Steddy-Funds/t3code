import {
  ComputeOperationId,
  type ComputeAdapter,
  type ComputeAdapterResult,
  type ComputeFailure,
  type ComputePeerMessage,
  type ComputePeerRequest,
  type ComputeRawPeerRequest,
  type ComputeWorkerRequest,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { ComputeLender, ComputeWorkerChannel } from "../compute/ComputePorts.ts";
import type { ComputeReceipt } from "../compute/ComputeReceipt.ts";
import type { ComputeStoreError } from "../compute/ComputeStore.ts";
import {
  failure,
  fingerprint,
  lentAdapterId,
  mayRunInSandbox,
  operationId,
  publicResult,
  refused,
  replay,
  sameTarget,
  updateReceipt,
  written,
  type Store,
} from "../compute/Core.ts";
import { inHome, rawTarget, validGrantRoot } from "../compute/Policy.ts";
import { takesNew } from "../compute/Routing.ts";

export interface Receiver {
  readonly environmentId: EnvironmentId;
  readonly store: Store;
  readonly lender: ComputeLender;
  readonly raw: (
    session: string,
    message: ComputeRawPeerRequest,
  ) => Effect.Effect<ComputeWorkerChannel, ComputeFailure>;
}

const capabilityFor = (
  kind: Exclude<ComputePeerRequest["command"]["kind"], "enrollment" | "lent">,
): ComputeAdapter["capabilities"][number] =>
  kind === "worker" ? "channel" : kind === "recover" || kind === "extend" ? "create" : kind;

/** Whether it is for the providers this machine lends, which need no full access here. */
export const isLent = (
  { environmentId }: Pick<Receiver, "environmentId">,
  message: ComputePeerMessage,
) => !("scope" in message) && message.adapterId === lentAdapterId(environmentId);

const local = Effect.fn("ComputeReceiver.local")(function* (
  receiver: Receiver,
  session: string,
  message: ComputePeerRequest,
) {
  const {
    environmentId,
    adapterId,
    operationId,
    namespace,
    runtimeMode,
    interactionMode,
    command,
  } = message;
  if (receiver.environmentId !== environmentId) return yield* failure("denied", "link");
  const { lender } = receiver;
  const drivers = isLent(receiver, message) ? lender.transport(session) : lender.older(session);
  const adapter = yield* drivers.enrolled(environmentId, adapterId);
  if (
    command.kind !== "enrollment" &&
    command.kind !== "lent" &&
    !adapter.capabilities.includes(capabilityFor(command.kind))
  )
    return yield* failure("unsupported_surface", "provider");
  if (command.kind === "create") {
    // Read after the receipt is written, so a removal sees either the other or this one ends here.
    const row = yield* receiver.store.adapters.get(adapterId).pipe(publicResult);
    if (row && !takesNew(row.value)) return yield* failure("unsupported_surface", "provider");
  }
  if (
    command.kind === "create" ||
    command.kind === "recover" ||
    command.kind === "stop" ||
    command.kind === "extend"
  ) {
    if (!mayRunInSandbox({ runtimeMode, interactionMode }))
      return yield* failure("denied", "permission");
    if (
      command.kind === "create" &&
      command.request.validUntilMs <= (yield* Clock.currentTimeMillis)
    )
      return yield* failure("budget_exceeded", "expired");
  }
  const route = { adapter, operationId, namespace, runtimeMode, interactionMode };
  return { drivers, route };
});

const restrictCommand = (message: ComputePeerRequest, request: ComputeWorkerRequest) => {
  const { command, context } = request;
  if (context.bindingRevision === 0 || !context.roots.every(validGrantRoot)) return false;
  if (mayRunInSandbox(message)) return true;
  const edits =
    message.interactionMode === "default" && message.runtimeMode !== "approval-required";
  switch (command.kind) {
    case "sample":
    case "inspect":
    case "fetchBlob":
    case "joinBlobs":
      return true;
    case "capture":
    case "pack":
      return edits;
    case "dispatch":
      return (
        ["read", "list", "search", "skill"].includes(command.operation.kind) ||
        (edits && ["write", "patch"].includes(command.operation.kind))
      );
    default:
      return false;
  }
};

export const receiveWorker = Effect.fn("ComputeReceiver.worker")(function* (
  receiver: Receiver,
  session: string,
  message: ComputePeerMessage,
) {
  if ("scope" in message) {
    const { scope, request, expiresAtMs } = message;
    const { command } = request;
    const checks = command.kind === "deliver" && command.step === "check";
    const actual = rawTarget(receiver.environmentId, scope.target.linkId, scope.target.name);
    if (
      scope.target.environmentId !== receiver.environmentId ||
      !sameTarget(actual, request.target) ||
      !scope.roots.every((root) => validGrantRoot(checks && inHome(root) ? root.slice(1) : root)) ||
      expiresAtMs <= (yield* Clock.currentTimeMillis)
    )
      return yield* failure("denied", "grant");
    return { request, channel: yield* receiver.raw(session, message) };
  }
  const { command } = message;
  if (command.kind !== "worker" || !restrictCommand(message, command.request))
    return yield* failure("denied", "permission");
  const { drivers, route } = yield* local(receiver, session, message);
  const channel = yield* drivers.channel(route, command.request.target);
  return { request: command.request, channel };
});

const dispatch = Effect.fn("ComputeReceiver.dispatch")(function* (
  receiver: Receiver,
  session: string,
  message: ComputePeerMessage,
): Effect.fn.Return<ComputeAdapterResult, ComputeFailure> {
  if ("scope" in message || message.command.kind === "worker") {
    const { channel, request } = yield* receiveWorker(receiver, session, message);
    return { kind: "worker", result: yield* channel.request(request) };
  }
  const { drivers, route } = yield* local(receiver, session, message);
  const { command } = message;
  switch (command.kind) {
    case "enrollment":
      return { kind: "enrollment", adapter: route.adapter };
    case "inventory":
      return { kind: "inventory", targets: yield* drivers.inventory(route, command.saved) };
    case "lent":
      if (!isLent(receiver, message)) return yield* failure("unsupported_surface", "provider");
      return { kind: "lent", lent: yield* receiver.lender.lent(session, command.moved) };
    case "create":
      return { kind: "created", target: yield* drivers.create(route, command.request) };
    case "recover":
      return { kind: "created", target: yield* drivers.recover(route, command.request) };
    case "stop": {
      yield* drivers.stop(route, command.target);
      return { kind: "stopping" };
    }
    case "extend": {
      const { target, validUntilMs } = command;
      return {
        kind: "extended",
        validUntilMs: yield* drivers.extend(route, target, validUntilMs),
      };
    }
  }
});

export const receive = Effect.fn("ComputeReceiver.receive")(function* (
  receiver: Receiver,
  session: string,
  message: ComputePeerMessage,
  machine: string,
): Effect.fn.Return<ComputeAdapterResult, ComputeFailure | ComputeStoreError> {
  const { store } = receiver;
  const command =
    "scope" in message ? { kind: "worker" as const, request: message.request } : message.command;
  const request = command.kind === "worker" ? command.request : null;
  const operation = request?.command;
  const jobId =
    operation?.kind === "start" || (operation?.kind === "dispatch" && "jobId" in operation)
      ? operation.jobId
      : undefined;
  const mutation =
    jobId !== undefined ||
    (operation?.kind === "dispatch" &&
      (operation.operation.kind === "write" || operation.operation.kind === "patch"));
  const id = "scope" in message ? message.request.operationId : message.operationId;
  const peerSession = fingerprint(["peer", session]);
  const receiptId = ComputeOperationId.make(fingerprint([peerSession, id]));
  if (command.kind === "recover") {
    const found = yield* dispatch(receiver, session, message).pipe(Effect.result);
    const target = Result.isSuccess(found) && found.success.kind === "created" && found.success;
    const none = Result.isFailure(found) && found.failure.code === "not_found";
    if ((target || none) && (yield* store.operations.get(receiptId)))
      yield* updateReceipt(
        store,
        receiptId,
        target ? { state: "succeeded", createdTarget: target.target } : { state: "failed" },
      );
    return yield* Effect.fromResult(found);
  }
  if (!mutation && command.kind !== "create" && command.kind !== "stop")
    return yield* dispatch(receiver, session, message);
  const now = yield* Clock.currentTimeMillis;
  const receipt: ComputeReceipt = {
    peerSession,
    namespace: fingerprint([peerSession, message.namespace]),
    threadId: request?.context.threadId ?? null,
    verb: command.kind === "create" ? "create" : command.kind === "stop" ? "stop" : "dispatch",
    operationId: receiptId,
    clientRequestId: id,
    requestDigest: fingerprint(message),
    state: "dispatched",
    createdAtMs: now,
    updatedAtMs: now,
    ...(request ? { target: request.target } : {}),
    ...(command.kind === "stop" && { target: command.target }),
    ...(command.kind === "create" && {
      lentTo: {
        machine,
        adapterId: command.request.adapterId,
        validUntilMs: command.request.validUntilMs,
      },
    }),
    ...(jobId !== undefined && { jobId }),
  };
  const previous = yield* store.transaction(
    Effect.gen(function* () {
      const existing = yield* replay(store, receipt);
      if (!existing) yield* written(yield* store.operations.insert(receipt));
      return existing;
    }),
  );
  if (previous) {
    const worker =
      "scope" in message || message.command.kind === "worker"
        ? yield* receiveWorker(receiver, session, message)
        : yield* Effect.as(local(receiver, session, message), null);
    if (previous.createdTarget) return { kind: "created", target: previous.createdTarget };
    if (previous.verb === "stop") return { kind: "stopping" };
    if (previous.changedPaths)
      return { kind: "worker", result: { kind: "changed", paths: previous.changedPaths } };
    if (previous.jobId && worker) {
      const { channel, request } = worker;
      return {
        kind: "worker",
        result: yield* channel.request({
          ...request,
          operationId: operationId(),
          command: { kind: "inspect", jobId: previous.jobId },
        }),
      };
    }
    return yield* failure("outcome_unknown", "idempotency");
  }
  const result = yield* dispatch(receiver, session, message).pipe(
    Effect.tapError((error) =>
      updateReceipt(
        store,
        receipt.operationId,
        refused(error) ? { state: "failed", failure: error } : { state: "unknown" },
      ),
    ),
  );
  yield* updateReceipt(store, receipt.operationId, {
    state: "succeeded",
    ...(result.kind === "created" ? { createdTarget: result.target } : {}),
    ...(result.kind === "worker" && result.result.kind === "changed"
      ? { changedPaths: result.result.paths }
      : {}),
  });
  return result;
}, publicResult);
