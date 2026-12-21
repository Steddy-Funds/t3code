import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as PeerComputeRelay from "../peer/PeerComputeRelay.ts";
import { AuthSessionRepository } from "../persistence/AuthSessions.ts";
import * as ComputeStore from "./ComputeStore.ts";
import * as Controller from "./Controller.ts";
import * as Drivers from "./Drivers.ts";
import * as Policy from "./Policy.ts";
import * as Workspaces from "./workspace/Workspaces.ts";

/** This server's controller. Its store is shared by everything that must know a thread is bound. */
export const layer = Controller.layer(
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment;
    return {
      environmentId: yield* environment.getEnvironmentId,
      store: yield* ComputeStore.ComputeStore,
      policy: yield* Policy.ComputePolicy,
      peers: yield* PeerComputeRelay.PeerComputeRelay,
      drivers: yield* Drivers.ComputeDrivers,
      workspaces: yield* Workspaces.ComputeWorkspaces,
      verifyClient: Policy.verifyClient(yield* AuthSessionRepository),
    };
  }),
).pipe(
  Layer.provide(Layer.mergeAll(Policy.layer, PeerComputeRelay.layer, Workspaces.layer)),
  Layer.provideMerge(Drivers.layer),
  Layer.provideMerge(ComputeStore.layer),
);
