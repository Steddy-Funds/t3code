import {
  ComputePeerRequest,
  ComputeRawPeerRequest,
  managedCapabilityDenial,
  type ComputeFailure,
  type ComputeAdapterResult,
  type ComputePeerResponse,
  type ComputeWorkerFrame,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Layer from "effect/Layer";
import type * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ComputeStore } from "../compute/ComputeStore.ts";
import { failure, fingerprint } from "../compute/Core.ts";
import { ComputeDrivers } from "../compute/Drivers.ts";
import { rawHost } from "../compute/RawHost.ts";
import { makeSupervisor } from "../compute/worker/Supervisor.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { receive, receiveWorker, type Message, type Receiver } from "./ComputeReceiver.ts";
import {
  CORRELATION_HEADER,
  PEER_COMPUTE_PATH,
  RAW_COMPUTE_PATH,
  TUNNEL_HEADER,
} from "./PeerComputeRelay.ts";

const decode = Schema.decodeUnknownEffect(ComputePeerRequest);
const decodeRaw = Schema.decodeUnknownEffect(ComputeRawPeerRequest);
const decodeTunnel = Schema.decodeUnknownEffect(Schema.fromJsonString(ComputePeerRequest));
const headers = { "cache-control": "no-store, no-transform" };
const refuse = (status: number) => HttpServerResponse.empty({ status, headers });
const encode = (frame: ComputeWorkerFrame) =>
  new TextEncoder().encode(JSON.stringify(frame) + "\n");

function response(message: Message, result: Result.Result<ComputeAdapterResult, ComputeFailure>) {
  if ("scope" in message) {
    const { target, operationId } = message.request;
    const correlation = { version: 1 as const, target, operationId };
    const frame: ComputeWorkerFrame =
      result._tag === "Success" && result.success.kind === "worker"
        ? { ...correlation, kind: "result", result: result.success.result }
        : {
            ...correlation,
            kind: "failure",
            failure:
              result._tag === "Failure" ? result.failure : failure("unavailable", "protocol"),
          };
    return frame;
  }
  const { environmentId, operationId, adapterId } = message;
  const correlation = { version: 1 as const, environmentId, operationId, adapterId };
  const reply: ComputePeerResponse =
    result._tag === "Success"
      ? { ...correlation, kind: "result", result: result.success }
      : { ...correlation, kind: "failure", failure: result.failure };
  return reply;
}

const layerRoutes = (receiver: Receiver) => {
  const route = (raw: boolean) =>
    HttpRouter.add(
      "POST",
      raw ? RAW_COMPUTE_PATH : PEER_COMPUTE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return refuse(403);
        const { managedPolicy } = yield* ServerSettingsService;
        if (
          managedCapabilityDenial(managedPolicy, "linkedEnvironments") !== undefined ||
          (managedPolicy?.limits?.maxRuntimeMode &&
            managedPolicy.limits.maxRuntimeMode !== "full-access")
        )
          return refuse(403);
        const auth = yield* EnvironmentAuth;
        const verify = auth
          .authenticateMcpClient(request)
          .pipe(Effect.mapError(() => failure("denied", "link")));
        const caller = yield* verify;
        if (!caller.peerLink || caller.access !== "full-access") return refuse(403);
        const tunnel = request.headers[TUNNEL_HEADER];
        if (tunnel !== undefined && raw) return refuse(403);
        const body = request.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4 * 1024 * 1024)),
        );
        const message: Message =
          tunnel !== undefined
            ? yield* Effect.fromResult(Base64Url.decodeString(tunnel)).pipe(
                Effect.flatMap(decodeTunnel),
              )
            : raw
              ? yield* decodeRaw(yield* body)
              : yield* decode(yield* body);
        const outgoingHeaders = {
          ...headers,
          [CORRELATION_HEADER]: fingerprint(message),
          ...(caller.linkExpiresAt
            ? { [LINK_EXPIRES_AT_HEADER]: DateTime.formatIso(caller.linkExpiresAt) }
            : {}),
        };
        const worker =
          "scope" in message
            ? message.request
            : message.command.kind === "worker"
              ? message.command.request
              : null;
        if ((worker?.command.kind === "tunnel") !== (tunnel !== undefined)) return refuse(400);
        if (worker?.command.kind === "tunnel" || worker?.command.kind === "events") {
          const { channel } = yield* receiveWorker(receiver, caller.sessionId, message);
          const revoked = Effect.gen(function* () {
            const current = yield* verify;
            if (
              !current.peerLink ||
              current.sessionId !== caller.sessionId ||
              current.access !== "full-access" ||
              ("scope" in message && message.expiresAtMs <= (yield* Clock.currentTimeMillis))
            )
              return yield* failure("denied", "link");
          }).pipe(Effect.repeat(Schedule.spaced("5 seconds")));
          const { target, operationId } = worker;
          const stream =
            tunnel !== undefined
              ? channel.tunnel(
                  worker,
                  request.stream.pipe(Stream.mapError(() => failure("unavailable", "channel"))),
                )
              : channel.events(worker).pipe(
                  Stream.map((event) =>
                    encode({ version: 1, kind: "event", target, operationId, event }),
                  ),
                  Stream.catch((error) =>
                    Stream.make(
                      encode({ version: 1, kind: "failure", target, operationId, failure: error }),
                    ),
                  ),
                );
          return HttpServerResponse.stream(stream.pipe(Stream.interruptWhen(revoked)), {
            headers: outgoingHeaders,
            contentType: tunnel !== undefined ? "application/octet-stream" : "application/x-ndjson",
          });
        }
        // A create can take minutes. Blank lines before the reply carry the headers at once and
        // keep the connection open through proxies.
        const reply = receive(receiver, caller.sessionId, message).pipe(
          Effect.result,
          Effect.map((outcome) => JSON.stringify(response(message, outcome))),
        );
        return HttpServerResponse.stream(
          Stream.fromEffectSchedule(Effect.succeed("\n"), Schedule.spaced("15 seconds")).pipe(
            Stream.merge(Stream.fromEffect(reply), { haltStrategy: "right" }),
            Stream.encodeText,
          ),
          { headers: outgoingHeaders, contentType: "application/json" },
        );
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(refuse(error._tag === "ComputeFailure" ? 403 : 400)),
        ),
      ),
    );
  return Layer.merge(route(false), route(true));
};

export const routes = <E, R>(make: Effect.Effect<Receiver, E, R>) =>
  Layer.unwrap(Effect.map(make, layerRoutes));

/** Serves this machine's sandboxes, and the machine itself, to the environments linked to it. */
export const layer = routes(
  Effect.gen(function* () {
    const supervisor = yield* makeSupervisor({
      target: null,
      environment: yield* HostProcess.Environment,
    });
    const processJobs = (yield* HostProcess.Platform) !== "win32";
    return {
      environmentId: yield* (yield* ServerEnvironment).getEnvironmentId,
      store: yield* ComputeStore,
      drivers: yield* ComputeDrivers,
      raw: rawHost(processJobs, supervisor.channel),
    };
  }),
);
