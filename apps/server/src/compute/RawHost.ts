import { ComputeRawPeerRequest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { Receiver } from "../peer/ComputeReceiver.ts";
import type { ComputeWorkerChannel } from "./ComputePorts.ts";
import { failure, fingerprint, sameTarget } from "./Core.ts";
import { files } from "./worker/Files.ts";

const raw = Schema.is(ComputeRawPeerRequest);

// A file-only grant never reaches a process adapter, including for search and patch.
export function rawHost(
  enabled: boolean,
  processes: (principal: string) => ComputeWorkerChannel,
): Receiver["raw"] {
  return Effect.fn("RawHost.open")(function* (session, message) {
    if (!enabled) return yield* failure("unsupported_surface", "policy");
    if (!raw(message)) return yield* failure("denied", "grant");
    const { scope, grantId, request: original } = message;
    // No grant revision here: a revoke raises it, and the cancel it sends must still find the job.
    const principal = fingerprint([session, grantId, message.namespace, original.context.threadId]);
    const exec = scope.operations.includes("exec") ? processes(principal) : null;
    const allows = (request: typeof original) =>
      sameTarget(original.target, request.target) &&
      fingerprint(original.context) === fingerprint(request.context) &&
      raw({ ...message, request });
    const channel: ComputeWorkerChannel = {
      request: (request) => {
        if (!allows(request)) return Effect.fail(failure("denied", "grant"));
        const { context, command } = request;
        if (command.kind === "dispatch" && !("jobId" in command)) {
          if (command.operation.kind === "skill") return Effect.fail(failure("denied", "grant"));
          return files(context.roots, command.operation);
        }
        return exec?.request(request) ?? Effect.fail(failure("denied", "grant"));
      },
      events: (request) =>
        allows(request) && exec && request.command.kind === "events"
          ? exec.events(request)
          : Stream.fail(failure("denied", "grant")),
      tunnel: () => Stream.fail(failure("unsupported_surface", "permission")),
    };
    return channel;
  });
}
