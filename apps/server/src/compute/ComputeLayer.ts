import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as PeerComputeRelay from "../peer/PeerComputeRelay.ts";
import { AuthSessionRepository } from "../persistence/AuthSessions.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as ComputeStore from "./ComputeStore.ts";
import * as Controller from "./Controller.ts";
import { deployHost } from "./DeployHost.ts";
import * as Drivers from "./Drivers.ts";
import * as Policy from "./Policy.ts";
import { ownMachine, rawHost } from "./RawHost.ts";
import { connectFrom } from "./worker/Sockets.ts";
import { makeSupervisor } from "./worker/Supervisor.ts";
import * as Workspaces from "./workspace/Workspaces.ts";

/** This server's controller. Its store is shared by everything that must know a thread is bound. */
export const layer = Controller.layer(
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment;
    const { port, stateDir } = yield* ServerConfig;
    const supervisor = yield* makeSupervisor({
      target: null,
      environment: yield* HostProcess.Environment,
      threadVariable: AGENT_THREAD_ENV,
    });
    const drivers = yield* Drivers.ComputeDrivers;
    return {
      environmentId: yield* environment.getEnvironmentId,
      store: yield* ComputeStore.ComputeStore,
      policy: yield* Policy.ComputePolicy,
      peers: yield* PeerComputeRelay.PeerComputeRelay,
      machine: ownMachine(
        rawHost(
          (yield* HostProcess.Platform) !== "win32",
          supervisor.channel,
          deployHost(stateDir),
          connectFrom(port),
        ),
      ),
      drivers,
      providers: drivers,
      workspaces: yield* Workspaces.ComputeWorkspaces,
      verifyClient: Policy.verifyClient(yield* AuthSessionRepository),
    };
  }),
).pipe(
  Layer.provide(Layer.mergeAll(Policy.layer, PeerComputeRelay.layer, Workspaces.layer)),
  Layer.provideMerge(Drivers.layer),
  Layer.provideMerge(ComputeStore.layer),
);
