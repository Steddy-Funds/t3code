import * as HostProcess from "@t3tools/shared/HostProcess";
import { isIdle } from "@t3tools/shared/nodeVerdict";
import { AuthSessionId, type ComputeAdapter, type EnvironmentId } from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { MCP_CLIENT_SUBJECT } from "../auth/EnvironmentAuth.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as PeerComputeRelay from "../peer/PeerComputeRelay.ts";
import { LINK_CLIENT_NAME_PREFIX } from "../peer/PeerLinks.ts";
import { PeerMachineRelay } from "../peer/PeerMachineRelay.ts";
import { AuthSessionRepository } from "../persistence/AuthSessions.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { MachineStatus } from "../resourceTelemetry/MachineStatus.ts";
import type { ComputePeerPort } from "./ComputePorts.ts";
import * as ComputeStore from "./ComputeStore.ts";
import * as Controller from "./Controller.ts";
import { failure } from "./Core.ts";
import * as Drivers from "./Drivers.ts";
import * as Policy from "./Policy.ts";
import { ownMachine, rawHost } from "./RawHost.ts";
import { makeSupervisor } from "./worker/Supervisor.ts";
import * as Workspaces from "./workspace/Workspaces.ts";

const makeIdle = Effect.fn("ComputeLayer.makeIdle")(function* (own: EnvironmentId) {
  const machine = yield* MachineStatus;
  const linked = yield* PeerMachineRelay;
  const idle = yield* Cache.make({
    capacity: 256,
    // It is a five-minute average, and every open start card asks.
    timeToLive: "30 seconds",
    lookup: (environmentId: EnvironmentId) =>
      (environmentId === own
        ? Stream.map(machine.status, isIdle)
        : Stream.map(
            linked.subscribe({ environmentId }),
            (frame) => frame.type === "status" && isIdle(frame.status),
          )
      ).pipe(
        Stream.runHead,
        Effect.map(Option.getOrElse(() => false)),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => false),
      ),
  });
  return (environmentId: EnvironmentId) => Cache.get(idle, environmentId);
});

const makeLent = Effect.fn("ComputeLayer.makeLent")(function* (peers: ComputePeerPort) {
  type Machine = Pick<ComputeAdapter, "environmentId" | "linkId">;
  const lent = yield* Cache.makeWith(
    (machine: Machine) =>
      peers.lent(machine).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    {
      capacity: 256,
      // Soon again until a person there allows it, since someone here waits for that.
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value?.allowed ? "30 seconds" : "3 seconds",
    },
  );
  return ({ environmentId, linkId }: Machine) => Cache.get(lent, { environmentId, linkId });
});

/** This server's controller. Its store is shared by everything that must know a thread is bound. */
export const layer = Controller.layer(
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment;
    const supervisor = yield* makeSupervisor({
      target: null,
      environment: yield* HostProcess.Environment,
      threadVariable: AGENT_THREAD_ENV,
    });
    const drivers = yield* Drivers.ComputeDrivers;
    const environmentId = yield* environment.getEnvironmentId;
    const peers = yield* PeerComputeRelay.PeerComputeRelay;
    const sessions = yield* AuthSessionRepository;
    return {
      environmentId,
      isIdle: yield* makeIdle(environmentId),
      store: yield* ComputeStore.ComputeStore,
      policy: yield* Policy.ComputePolicy,
      peers,
      lent: yield* makeLent(peers),
      linkName: Effect.fn("ComputeLayer.linkName")(function* (link: string) {
        const session = yield* sessions
          .getById({ sessionId: AuthSessionId.make(link) })
          .pipe(Effect.mapError(() => failure("unavailable", "storage")));
        const now = yield* DateTime.now;
        return Option.match(session, {
          onNone: () => null,
          onSome: ({ client, expiresAt, revokedAt }) =>
            revokedAt || DateTime.isLessThanOrEqualTo(expiresAt, now)
              ? null
              : (client.label?.replace(LINK_CLIENT_NAME_PREFIX, "") ?? link),
        });
      }),
      openLinks: Effect.gen(function* () {
        const active = yield* sessions
          .listActive({ now: yield* DateTime.now })
          .pipe(Effect.mapError(() => failure("unavailable", "storage")));
        return active.flatMap(({ sessionId, subject, client }) =>
          subject === MCP_CLIENT_SUBJECT && client.label?.startsWith(LINK_CLIENT_NAME_PREFIX)
            ? [sessionId]
            : [],
        );
      }),
      machine: ownMachine(rawHost((yield* HostProcess.Platform) !== "win32", supervisor.channel)),
      drivers,
      providers: drivers,
      workspaces: yield* Workspaces.ComputeWorkspaces,
      verifyClient: Policy.verifyClient(sessions),
    };
  }),
).pipe(
  Layer.provide(Layer.mergeAll(Policy.layer, PeerComputeRelay.layer, Workspaces.layer)),
  Layer.provideMerge(Drivers.layer),
  Layer.provideMerge(ComputeStore.layer),
);
