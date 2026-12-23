import {
  ComputeRawPeerRequest,
  computeRawPermissions,
  type ComputeWorkerRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Receiver } from "../peer/ComputeReceiver.ts";
import { rawEnvelope } from "../peer/PeerComputeRelay.ts";
import type { ComputePeerPort, ComputeWorkerChannel } from "./ComputePorts.ts";
import { failure, fingerprint, sameTarget } from "./Core.ts";
import type { DeployHost } from "./DeployHost.ts";
import { files } from "./worker/Files.ts";
import type { connectFrom } from "./worker/Sockets.ts";
import type { CommandHold } from "./worker/Supervisor.ts";

/** The machine this server runs on, held to the grant that a linked one would check. */
export const ownMachine =
  (open: Receiver["raw"]): ComputePeerPort["raw"] =>
  (authority, target) => {
    const channelFor = (request: ComputeWorkerRequest) =>
      rawEnvelope(authority, target, request).pipe(
        Effect.flatMap((message) => open("own", message)),
      );
    const channel: ComputeWorkerChannel = {
      request: (request) =>
        channelFor(request).pipe(Effect.flatMap((worker) => worker.request(request))),
      events: (request) =>
        Stream.unwrap(Effect.map(channelFor(request), (worker) => worker.events(request))),
      tunnel: (request, outgoing) =>
        Stream.unwrap(
          Effect.map(channelFor(request), (worker) => worker.tunnel(request, outgoing)),
        ),
    };
    return Effect.succeed(channel);
  };

const raw = Schema.is(ComputeRawPeerRequest);

// A file-only grant never reaches a process adapter, including for search and patch.
export function rawHost(
  enabled: boolean,
  processes: (principal: string, hold?: CommandHold) => ComputeWorkerChannel,
  deploy?: DeployHost,
  connect?: ReturnType<typeof connectFrom>,
): Receiver["raw"] {
  return Effect.fn("RawHost.open")(function* (session, message) {
    if (!enabled) return yield* failure("unsupported_surface", "policy");
    if (!raw(message)) return yield* failure("denied", "grant");
    const { scope, grantId, request: original } = message;
    // No grant revision here: a revoke raises it, and the cancel it sends must still find the job.
    const principal = fingerprint([session, grantId, message.namespace, original.context.threadId]);
    const approved = scope.deploy?.command;
    const exec =
      approved !== undefined || computeRawPermissions(scope).includes("exec")
        ? processes(principal)
        : null;
    const allows = (request: typeof original) =>
      sameTarget(original.target, request.target) &&
      fingerprint(original.context) === fingerprint(request.context) &&
      raw({ ...message, request });
    const channel: ComputeWorkerChannel = {
      request: Effect.fn("RawHost.request")((request) => {
        if (!allows(request)) return Effect.fail(failure("denied", "grant"));
        const { context, command } = request;
        const [folder] = context.roots;
        if (command.kind === "dispatch" && !("jobId" in command)) {
          if (command.operation.kind === "skill") return Effect.fail(failure("denied", "grant"));
          return files(context.roots, command.operation);
        }
        if (
          folder !== undefined &&
          (command.kind === "fetchBlob" ||
            command.kind === "stageBlob" ||
            command.kind === "deliver")
        )
          return (
            deploy?.request(
              { principal, server: fingerprint([session]), threadId: context.threadId },
              folder,
              command,
            ) ?? Effect.fail(failure("unsupported_surface", "workspace"))
          );
        if (command.kind !== "start")
          return exec?.request(request) ?? Effect.fail(failure("denied", "grant"));
        if (!exec || approved === undefined || folder === undefined)
          return Effect.fail(failure("denied", "grant"));
        const { jobId, expiresAtMs } = command;
        return processes(principal, deploy?.hold(folder, jobId)).request({
          ...request,
          command: {
            kind: "dispatch",
            operation: { kind: "exec", cwd: folder, command: approved },
            jobId,
            expiresAtMs,
            resources: null,
          },
        });
      }),
      events: (request) =>
        allows(request) && exec && request.command.kind === "events"
          ? exec.events(request)
          : Stream.fail(failure("denied", "grant")),
      tunnel: (request, outgoing) =>
        connect && allows(request) && request.command.kind === "machinePort"
          ? connect(request.command, outgoing)
          : Stream.fail(failure("denied", "grant")),
    };
    return channel;
  });
}
