import {
  ComputePeerResponse,
  ComputeWorkerFrame,
  computeRawPermission,
  computeRawPermissions,
  type ComputeAdapterCommand,
  type ComputeFailure,
  type ComputePeerMessage,
  type ComputePeerRequest,
  type ComputeRawPeerRequest,
  type ComputeRawTarget,
  type ComputeWorkerRequest,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import type {
  ComputeAuthority,
  ComputePeerPort,
  ComputeRoute,
  ComputeWorkerChannel,
} from "../compute/ComputePorts.ts";
import { failure, fingerprint, operationId, sameTarget } from "../compute/Core.ts";
import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import { PeerLinks } from "./PeerLinks.ts";

export const PEER_COMPUTE_PATH = "/api/peer/compute";
export const TUNNEL_HEADER = "t3-compute-tunnel";
export const CORRELATION_HEADER = "t3-compute-request";
export class PeerComputeRelay extends Context.Service<PeerComputeRelay, ComputePeerPort>()(
  "t3/peer/PeerComputeRelay",
) {}

type Bytes = Stream.Stream<Uint8Array, ComputeFailure>;

const decodeResponse = Schema.decodeUnknownEffect(ComputePeerResponse);
const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(ComputeWorkerFrame));

const tunnelHeader = (message: ComputePeerMessage) => Base64Url.encode(JSON.stringify(message));

function envelope(route: ComputeRoute, command: ComputeAdapterCommand): ComputePeerRequest {
  const { adapter, operationId, namespace, interactionMode, runtimeMode } = route;
  return {
    version: 1,
    operationId,
    environmentId: adapter.environmentId,
    adapterId: adapter.adapterId,
    namespace,
    interactionMode,
    runtimeMode,
    command,
  };
}

export const rawEnvelope = Effect.fn("PeerComputeRelay.rawEnvelope")(function* (
  authority: ComputeAuthority,
  target: ComputeRawTarget,
  request: ComputeWorkerRequest,
) {
  const { command } = request;
  const required = command.kind === "dispatch" ? computeRawPermission(command.operation) : "exec";
  const full = authority.runtimeMode === "full-access";
  const grant = authority.grants.find(
    ({ scope }) =>
      scope.kind === "raw" &&
      sameTarget(scope.target, target) &&
      scope.target.linkId === target.linkId &&
      required &&
      (scope.deploy
        ? command.kind !== "dispatch"
        : full && computeRawPermissions(scope).includes(required)) &&
      request.context.roots.every((root) => scope.roots.includes(root)),
  );
  if (
    authority.runtimeMode === "approval-required" ||
    authority.interactionMode !== "default" ||
    !grant ||
    grant.scope.kind !== "raw" ||
    request.context.threadId !== authority.threadId
  )
    return yield* failure("denied", "grant");
  return {
    namespace: authority.namespace,
    grantId: grant.grantId,
    grantRevision: grant.revision,
    expiresAtMs: grant.expiresAtMs,
    scope: grant.scope,
    request,
  } satisfies ComputeRawPeerRequest;
});

/** Below full access, a sandbox's machine packs its files only since threads there may deploy. */
const canPack = (capabilities: ExecutionEnvironmentCapabilities, mode: RuntimeMode) =>
  mode === "full-access" ? capabilities.computeDeployV1 : capabilities.computeDeployGrantV1;

/** Whether a server is from before what a message asks for. */
const isTooOld = (capabilities: ExecutionEnvironmentCapabilities, message: ComputePeerMessage) => {
  if (!("scope" in message))
    return (
      message.command.kind === "worker" &&
      message.command.request.command.kind === "pack" &&
      !canPack(capabilities, message.runtimeMode)
    );
  if (message.scope.deploy) return !capabilities.computeDeployGrantV1;
  const delivery = ["fetchBlob", "stageBlob", "deliver"].includes(message.request.command.kind);
  return delivery && !capabilities.computeDeployV1;
};

/** The request as the peer knows it. An older one gives a job's output only once it ended. */
function understood(
  request: ComputeWorkerRequest,
  { capabilities }: { readonly capabilities: ExecutionEnvironmentCapabilities },
): ComputeWorkerRequest {
  const { command } = request;
  if (capabilities.computeJobOutput || !("output" in command)) return request;
  return { ...request, command: Struct.omit(command, ["output"]) };
}

const matches = (frame: ComputeWorkerFrame, request: ComputeWorkerRequest) =>
  "operationId" in frame &&
  request.operationId === frame.operationId &&
  sameTarget(frame.target, request.target);

function makeRelay(links: PeerLinks["Service"], http: HttpClient.HttpClient) {
  const resolve = Effect.fn("PeerComputeRelay.resolve")(function* (
    environmentId: EnvironmentId,
    linkId?: string | null,
  ) {
    const peer = yield* links
      .resolve(environmentId)
      .pipe(Effect.mapError(() => failure("unavailable", "link")));
    if (
      peer.link.environmentId !== environmentId ||
      peer.link.access !== "full-access" ||
      !peer.incarnation ||
      (linkId !== undefined && peer.incarnation !== linkId)
    )
      return yield* failure("denied", "link");
    if (!peer.capabilities.computeAdapterV1)
      return yield* failure("unsupported_surface", "protocol");
    return { ...peer, incarnation: peer.incarnation };
  });
  const open = Effect.fn("PeerComputeRelay.open")(function* (
    message: ComputePeerMessage,
    linkId: string | null,
    outgoing?: Bytes,
  ) {
    const { environmentId } = "scope" in message ? message.scope.target : message;
    const peer = yield* resolve(environmentId, linkId);
    if (isTooOld(peer.capabilities, message))
      return yield* failure("unsupported_surface", "protocol");
    const post = HttpClientRequest.post(peer.url + PEER_COMPUTE_PATH).pipe(
      HttpClientRequest.setHeader("authorization", `Bearer ${peer.token}`),
    );
    const request = outgoing
      ? post.pipe(
          HttpClientRequest.setHeader(TUNNEL_HEADER, tunnelHeader(message)),
          HttpClientRequest.bodyStream(outgoing),
        )
      : HttpClientRequest.bodyJsonUnsafe(post, message);
    const response = yield* HttpClient.withScope(http)
      .execute(request)
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout("30 seconds"),
        Effect.mapError(() => failure("unavailable", "link")),
      );
    if (response.status === 401 || response.status === 403) return yield* failure("denied", "link");
    // An older server doesn't know every kind of tunnel.
    if (outgoing && response.status === 400)
      return yield* failure("unsupported_surface", "protocol");
    if (response.status !== 200 || response.headers[CORRELATION_HEADER] !== fingerprint(message))
      return yield* failure("unavailable", "protocol");
    const expiry = Option.flatMap(
      Option.fromNullishOr(response.headers[LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(expiry)) yield* links.recordExpiry(environmentId, expiry.value);
    return response;
  });

  const call = Effect.fn("PeerComputeRelay.call")(function* (
    message: ComputePeerMessage,
    linkId: string | null,
  ) {
    const response = yield* open(message, linkId);
    const reply = yield* response.json.pipe(
      Effect.flatMap(decodeResponse),
      Effect.timeout("15 minutes"),
      Effect.mapError(() => failure("unavailable", "protocol")),
    );
    if (reply.kind === "failure") {
      const { code, reason } = reply.failure;
      // Older servers let only full access create sandboxes and run commands in them.
      const outdated =
        code === "denied" &&
        reason === "permission" &&
        "command" in message &&
        message.runtimeMode === "auto" &&
        message.interactionMode === "default";
      return yield* outdated ? failure("unsupported_surface", "protocol") : reply.failure;
    }
    return reply.result;
  }, Effect.scoped);
  const callWorker = Effect.fn("PeerComputeRelay.worker")(function* (
    message: ComputePeerMessage,
    linkId: string | null,
  ) {
    const result = yield* call(message, linkId);
    if (result.kind !== "worker") return yield* failure("unavailable", "protocol");
    return result.result;
  });

  const events = (
    request: ComputeWorkerRequest,
    makeMessage: Effect.Effect<ComputePeerMessage, ComputeFailure>,
    linkId: string | null,
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const response = yield* open(yield* makeMessage, linkId);
        return response.stream.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.mapEffect((line) => decodeEvent(line)),
          Stream.mapError(() => failure("unavailable", "protocol")),
          Stream.mapEffect((frame) =>
            Effect.gen(function* () {
              if (!matches(frame, request)) return yield* failure("unavailable", "protocol");
              if (frame.kind === "failure") return yield* frame.failure;
              if (frame.kind !== "event") return yield* failure("unavailable", "protocol");
              return frame.event;
            }),
          ),
        );
      }),
    );

  const port: ComputePeerPort = {
    packs: Effect.fn("PeerComputeRelay.packs")(function* (environmentId, mode) {
      if (!canPack((yield* resolve(environmentId)).capabilities, mode))
        return yield* failure("unsupported_surface", "protocol");
    }),
    enrolled: Effect.fn("PeerComputeRelay.enrolled")(function* (environmentId, adapterId) {
      const peer = yield* resolve(environmentId);
      const result = yield* call(
        {
          version: 1,
          operationId: operationId(),
          namespace: fingerprint(["enroll", peer.incarnation]),
          runtimeMode: "full-access",
          interactionMode: "default",
          environmentId,
          adapterId,
          command: { kind: "enrollment" },
        },
        peer.incarnation,
      );
      if (
        result.kind !== "enrollment" ||
        result.adapter.adapterId !== adapterId ||
        result.adapter.environmentId !== environmentId ||
        result.adapter.linkId !== null
      )
        return yield* failure("unavailable", "protocol");
      return { ...result.adapter, linkId: peer.incarnation };
    }),
    inventory: Effect.fn("PeerComputeRelay.inventory")(function* (route) {
      const result = yield* call(envelope(route, { kind: "inventory" }), route.adapter.linkId);
      if (result.kind !== "inventory") return yield* failure("unavailable", "protocol");
      return result.targets;
    }),
    create: Effect.fn("PeerComputeRelay.create")(function* (route, request) {
      const result = yield* call(
        envelope(route, { kind: "create", request }),
        route.adapter.linkId,
      );
      if (result.kind !== "created") return yield* failure("unavailable", "protocol");
      return result.target;
    }),
    recover: Effect.fn("PeerComputeRelay.recover")(function* (route, request) {
      const result = yield* call(
        envelope(route, { kind: "recover", request }),
        route.adapter.linkId,
      );
      if (result.kind !== "created") return yield* failure("unavailable", "protocol");
      return result.target;
    }),
    stop: Effect.fn("PeerComputeRelay.stop")(function* (route, target) {
      const result = yield* call(envelope(route, { kind: "stop", target }), route.adapter.linkId);
      if (result.kind !== "stopping") return yield* failure("unavailable", "protocol");
    }),
    extend: Effect.fn("PeerComputeRelay.extend")(function* (route, target, validUntilMs) {
      const { environmentId, linkId } = route.adapter;
      const { capabilities } = yield* resolve(environmentId, linkId);
      if (!capabilities.computeExtendV1) return yield* failure("unsupported_surface", "protocol");
      const result = yield* call(envelope(route, { kind: "extend", target, validUntilMs }), linkId);
      if (result.kind !== "extended") return yield* failure("unavailable", "protocol");
    }),
    channel: Effect.fn("PeerComputeRelay.channel")(function* (route, target) {
      const { linkId } = route.adapter;
      const peer = yield* resolve(route.adapter.environmentId, linkId);
      const message = (request: ComputeWorkerRequest) =>
        envelope({ ...route, operationId: request.operationId }, { kind: "worker", request });
      const channel: ComputeWorkerChannel = {
        request: (request) =>
          sameTarget(request.target, target)
            ? callWorker(message(understood(request, peer)), linkId)
            : Effect.fail(failure("denied", "generation")),
        events: (request) =>
          sameTarget(request.target, target)
            ? events(request, Effect.succeed(message(request)), linkId)
            : Stream.fail(failure("denied", "generation")),
        tunnel: (request, outgoing) =>
          Stream.unwrap(
            Effect.gen(function* () {
              if (!sameTarget(request.target, target))
                return yield* failure("denied", "generation");
              const response = yield* open(message(request), linkId, outgoing);
              return response.stream.pipe(Stream.mapError(() => failure("unavailable", "channel")));
            }),
          ),
      };
      return channel;
    }),
    raw: Effect.fn("PeerComputeRelay.raw")(function* (authority, target) {
      const peer = yield* resolve(target.environmentId, target.linkId);
      const channel: ComputeWorkerChannel = {
        request: (request) =>
          rawEnvelope(authority, target, understood(request, peer)).pipe(
            Effect.flatMap((message) => callWorker(message, target.linkId)),
          ),
        events: (request) =>
          events(request, rawEnvelope(authority, target, request), target.linkId),
        tunnel: () => Stream.fail(failure("denied", "permission")),
      };
      return channel;
    }),
  };
  return port;
}

export const layer = Layer.effect(
  PeerComputeRelay,
  Effect.gen(function* () {
    return makeRelay(yield* PeerLinks, yield* HttpClient.HttpClient);
  }),
);
