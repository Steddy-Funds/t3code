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
import * as Redacted from "effect/Redacted";

import type {
  ComputeRoute,
  ComputeTransport,
  ComputeWorkerChannel,
} from "../compute/ComputePorts.ts";
import type { ComputeReceipt } from "../compute/ComputeReceipt.ts";
import type { ComputeStoreError } from "../compute/ComputeStore.ts";
import {
  failure,
  fingerprint,
  operationId,
  publicResult,
  refused,
  replay,
  sameTarget,
  updateReceipt,
  written,
  type Store,
} from "../compute/Core.ts";
import { rawTarget, validGrantRoot } from "../compute/Policy.ts";

export interface Receiver {
  readonly environmentId: EnvironmentId;
  readonly store: Store;
  readonly drivers: ComputeTransport;
  readonly raw: (
    session: string,
    message: ComputeRawPeerRequest,
  ) => Effect.Effect<ComputeWorkerChannel, ComputeFailure>;
}

const capabilityFor = (
  kind: Exclude<ComputePeerRequest["command"]["kind"], "enrollment">,
): ComputeAdapter["capabilities"][number] =>
  kind === "worker"
    ? "channel"
    : kind === "recover" || kind === "join"
      ? "create"
      : kind === "leave"
        ? "stop"
        : kind;

const local = Effect.fn("ComputeReceiver.local")(function* (
  receiver: Receiver,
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
  const adapter = yield* receiver.drivers.enrolled(environmentId, adapterId);
  if (command.kind !== "enrollment" && !adapter.capabilities.includes(capabilityFor(command.kind)))
    return yield* failure("unsupported_surface", "provider");
  if (command.kind !== "enrollment" && command.kind !== "inventory" && command.kind !== "worker") {
    if (runtimeMode !== "full-access" || interactionMode !== "default")
      return yield* failure("denied", "permission");
    if (
      command.kind === "create" &&
      command.request.validUntilMs <= (yield* Clock.currentTimeMillis)
    )
      return yield* failure("budget_exceeded", "expired");
  }
  return { adapter, operationId, namespace, runtimeMode, interactionMode } satisfies ComputeRoute;
});

const restrictCommand = (message: ComputePeerRequest, request: ComputeWorkerRequest) => {
  const { command, context } = request;
  if (context.bindingRevision === 0 || !context.roots.every(validGrantRoot)) return false;
  if (message.runtimeMode === "full-access" && message.interactionMode === "default") return true;
  const edits =
    message.interactionMode === "default" && message.runtimeMode !== "approval-required";
  switch (command.kind) {
    case "sample":
    case "inspect":
    case "fetchBlob":
      return true;
    case "capture":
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
    const actual = rawTarget(receiver.environmentId, scope.target.linkId, scope.target.name);
    if (
      scope.target.environmentId !== receiver.environmentId ||
      !sameTarget(actual, request.target) ||
      !scope.roots.every(validGrantRoot) ||
      expiresAtMs <= (yield* Clock.currentTimeMillis)
    )
      return yield* failure("denied", "grant");
    return { request, channel: yield* receiver.raw(session, message) };
  }
  const { command } = message;
  if (command.kind !== "worker" || !restrictCommand(message, command.request))
    return yield* failure("denied", "permission");
  const route = yield* local(receiver, message);
  const channel = yield* receiver.drivers.channel(route, command.request.target);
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
  const route = yield* local(receiver, message);
  const { command } = message;
  switch (command.kind) {
    case "enrollment":
      return { kind: "enrollment", adapter: route.adapter };
    case "inventory":
      return { kind: "inventory", targets: yield* receiver.drivers.inventory(route) };
    case "create":
      return { kind: "created", target: yield* receiver.drivers.create(route, command.request) };
    case "recover":
      return { kind: "created", target: yield* receiver.drivers.recover(route, command.request) };
    case "stop": {
      yield* receiver.drivers.stop(route, command.target);
      return { kind: "stopping" };
    }
    case "join": {
      const { key, ...input } = command.request;
      yield* receiver.drivers.join(route, { ...input, key: Redacted.make(key) });
      return { kind: "joined" };
    }
    case "leave": {
      yield* receiver.drivers.leave(route, command.target);
      return { kind: "left" };
    }
  }
});

export const receive = Effect.fn("ComputeReceiver.receive")(function* (
  receiver: Receiver,
  session: string,
  message: ComputePeerMessage,
): Effect.fn.Return<ComputeAdapterResult, ComputeFailure | ComputeStoreError> {
  const { store } = receiver;
  const command =
    "scope" in message ? { kind: "worker" as const, request: message.request } : message.command;
  const request = command.kind === "worker" ? command.request : null;
  const operation = request?.command;
  const mutation =
    operation?.kind === "dispatch" &&
    ("jobId" in operation ||
      operation.operation.kind === "write" ||
      operation.operation.kind === "patch");
  if (!mutation && command.kind !== "create" && command.kind !== "stop")
    return yield* dispatch(receiver, session, message);
  const id = "scope" in message ? message.request.operationId : message.operationId;
  const now = yield* Clock.currentTimeMillis;
  const peerSession = fingerprint(["peer", session]);
  const receipt: ComputeReceipt = {
    peerSession,
    namespace: fingerprint([peerSession, message.namespace]),
    threadId: request?.context.threadId ?? null,
    verb: command.kind === "create" ? "create" : command.kind === "stop" ? "stop" : "dispatch",
    operationId: ComputeOperationId.make(fingerprint([peerSession, id])),
    clientRequestId: id,
    requestDigest: fingerprint(message),
    state: "dispatched",
    createdAtMs: now,
    updatedAtMs: now,
    ...(request ? { target: request.target } : {}),
    ...(operation?.kind === "dispatch" && "jobId" in operation ? { jobId: operation.jobId } : {}),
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
        : yield* Effect.as(local(receiver, message), null);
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
