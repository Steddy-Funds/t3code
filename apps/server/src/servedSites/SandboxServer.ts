/** A service of a thread's sandbox, as a server that this machine can publish. */
import { type ComputeFailure, type PreviewService, ServedSiteError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Schedule from "effect/Schedule";
import * as NodeNet from "node:net";

import { isFull } from "../compute/Authority.ts";
import type { ComputeService } from "../compute/ComputeService.ts";
import { failure } from "../compute/Core.ts";
import { carrySocket } from "../preview/PreviewTunnel.ts";
import type { SandboxServer } from "./ServedSites.ts";

const LOOK_EVERY = "5 seconds";
/** The bytes of a sandbox go through this process, so a crowd on a public page has a limit. */
const MAX_CONNECTIONS = 256;

/** Whether the service is over for this thread. A sandbox that did not answer may still run it. */
const isOver = ({ code, reason }: ComputeFailure) =>
  code === "denied" ||
  code === "not_found" ||
  code === "stale_binding" ||
  (code === "unavailable" && reason === "job");

export const sandboxServer = (
  compute: ComputeService["Service"],
  service: PreviewService,
): SandboxServer => {
  const { threadId, serviceJobId: jobId, port } = service;
  const actor = { kind: "thread", threadId } as const;
  // T3 learns that a service exited by itself only when it asks for its job.
  const over = compute.authority(actor, { threadId }).pipe(
    Effect.filterOrFail(isFull, () => failure("denied", "grant")),
    Effect.andThen(compute.job(actor, { threadId, jobId })),
    Effect.andThen(compute.service(actor, { threadId, port, tabJobId: jobId })),
    Effect.match({ onFailure: isOver, onSuccess: (found) => found === null }),
  );
  return {
    listen: Effect.gen(function* () {
      const connections = yield* FiberSet.make<void>();
      const run = yield* FiberSet.runtime(connections)();
      const server = NodeNet.createServer((client) => {
        client.on("error", () => client.destroy());
        run(
          // Each connection is checked for the thread's right to the service, and again while open.
          carrySocket(client, (outgoing) => compute.tunnel(actor, service, outgoing)).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() =>
                Exit.isSuccess(exit) ? client.destroySoon() : client.resetAndDestroy(),
              ),
            ),
            Effect.ignoreCause,
          ),
        );
      });
      server.maxConnections = MAX_CONNECTIONS;
      return yield* Effect.acquireRelease(
        Effect.callback<number, ServedSiteError>((resume) => {
          server.once("error", () =>
            resume(
              new ServedSiteError({
                reason: "failed",
                detail: "Could not open a port on this machine.",
              }),
            ),
          );
          server.listen(0, "127.0.0.1", () => {
            const address = server.address() as NodeNet.AddressInfo;
            resume(Effect.succeed(address.port));
          });
        }),
        () => Effect.sync(() => server.close()),
      );
    }),
    ended: over.pipe(
      Effect.repeat({ schedule: Schedule.spaced(LOOK_EVERY), until: (ended) => ended }),
      Effect.asVoid,
    ),
    stop: compute.cancel(actor, { threadId, jobId }).pipe(
      Effect.tapError((error) => Effect.logWarning("sandbox server was not stopped", error)),
      Effect.mapError(
        () =>
          new ServedSiteError({
            reason: "failed",
            detail: "The sandbox did not answer, so the server in it may still run.",
          }),
      ),
      Effect.asVoid,
    ),
  };
};
