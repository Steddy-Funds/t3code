import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  ComputePeerMessage,
  managedCapabilityDenial,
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { EnvironmentAuth, isServerAuthCredentialError } from "../auth/EnvironmentAuth.ts";
import { ComputeService } from "../compute/ComputeService.ts";
import { ComputeStore } from "../compute/ComputeStore.ts";
import { failure, fingerprint } from "../compute/Core.ts";
import { deployHost } from "../compute/DeployHost.ts";
import { rawHost } from "../compute/RawHost.ts";
import { isTunnel } from "../compute/worker/Frames.ts";
import { connectFrom } from "../compute/worker/Sockets.ts";
import { makeSupervisor } from "../compute/worker/Supervisor.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { allowLongUpload } from "../httpResponseErrorGuard.ts";
import { LINK_EXPIRES_AT_HEADER } from "../mcp/McpInvocationContext.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isLent, receive, receiveWorker, type Receiver } from "./ComputeReceiver.ts";
import {
  CORRELATION_HEADER,
  LINK_ENDED_HEADER,
  PEER_COMPUTE_PATH,
  TUNNEL_HEADER,
} from "./PeerComputeRelay.ts";
import { LINK_CLIENT_NAME_PREFIX } from "./PeerLinks.ts";

const decode = Schema.decodeUnknownEffect(ComputePeerMessage);
const decodeTunnel = Schema.decodeUnknownEffect(Schema.fromJsonString(ComputePeerMessage));
const headers = { "cache-control": "no-store, no-transform" };
const refuse = (status: number) => HttpServerResponse.empty({ status, headers });
const encode = (frame: ComputeWorkerFrame) =>
  new TextEncoder().encode(JSON.stringify(frame) + "\n");

const layerRoutes = (receiver: Receiver) =>
  HttpRouter.add(
    "POST",
    PEER_COMPUTE_PATH,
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
      const signedIn = auth.authenticateMcpClient(request);
      const verify = signedIn.pipe(Effect.mapError(() => failure("denied", "link")));
      const caller = yield* signedIn.pipe(
        Effect.catchIf(isServerAuthCredentialError, () => Effect.succeed(null)),
        Effect.mapError(() => failure("denied", "link")),
      );
      if (!caller) return HttpServerResponse.setHeader(refuse(401), LINK_ENDED_HEADER, "true");
      if (!caller.peerLink) return refuse(403);
      const tunnel = request.headers[TUNNEL_HEADER];
      const message: ComputePeerMessage =
        tunnel !== undefined
          ? yield* Effect.fromResult(Base64Url.decodeString(tunnel)).pipe(
              Effect.flatMap(decodeTunnel),
            )
          : yield* request.json.pipe(
              Effect.provideService(
                HttpIncomingMessage.MaxBodySize,
                ByteSize.bytes(4 * 1024 * 1024),
              ),
              Effect.flatMap(decode),
            );
      const mayUse = ({ access }: typeof caller) =>
        access === "full-access" || isLent(receiver, message);
      if (!mayUse(caller)) return refuse(403);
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
      const carries = worker !== null && isTunnel(worker);
      if (carries !== (tunnel !== undefined)) return refuse(400);
      if (worker && (carries || worker.command.kind === "events")) {
        const { channel } = yield* receiveWorker(receiver, caller.sessionId, message);
        const revoked = Effect.gen(function* () {
          const current = yield* verify;
          if (
            !current.peerLink ||
            current.sessionId !== caller.sessionId ||
            !mayUse(current) ||
            ("scope" in message && message.expiresAtMs <= (yield* Clock.currentTimeMillis))
          )
            return yield* failure("denied", "link");
        }).pipe(Effect.repeat(Schedule.spaced("5 seconds")));
        const { target, operationId } = worker;
        if (carries) allowLongUpload(NodeHttpServerRequest.toIncomingMessage(request));
        const stream = carries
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
          contentType: carries ? "application/octet-stream" : "application/x-ndjson",
        });
      }
      // A create can take minutes. Blank lines before the reply carry the headers at once and
      // keep the connection open through proxies.
      const reply = receive(
        receiver,
        caller.sessionId,
        message,
        caller.label.replace(LINK_CLIENT_NAME_PREFIX, ""),
      ).pipe(
        Effect.match({
          onSuccess: (result): ComputePeerResponse => ({ kind: "result", result }),
          onFailure: (failure) => ({ kind: "failure", failure }),
        }),
        Effect.map((response) => JSON.stringify(response)),
      );
      return HttpServerResponse.stream(
        Stream.fromEffectSchedule(Effect.succeed("\n"), Schedule.spaced("15 seconds")).pipe(
          Stream.merge(Stream.fromEffect(reply), { haltStrategy: "right" }),
          Stream.encodeText,
        ),
        { headers: outgoingHeaders, contentType: "application/json" },
      );
    }).pipe(
      Effect.catch((error) => Effect.succeed(refuse(error._tag === "ComputeFailure" ? 403 : 400))),
    ),
  );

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
    const { port, stateDir } = yield* ServerConfig;
    return {
      environmentId: yield* (yield* ServerEnvironment).getEnvironmentId,
      store: yield* ComputeStore,
      lender: (yield* ComputeService).lender,
      raw: rawHost(processJobs, supervisor.channel, deployHost(stateDir), connectFrom(port)),
    };
  }),
);
