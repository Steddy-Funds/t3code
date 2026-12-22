import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ComputeService } from "./ComputeService.ts";
import * as ComputeStore from "./ComputeStore.ts";

export const layerEmptyStore = ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory));

/** A server where no thread is bound to a sandbox. */
export const layerUnbound = Layer.merge(
  Layer.mock(ComputeService)({
    authorized: () => Effect.succeed([]),
    binding: (_, { threadId }) => Effect.succeed({ threadId, revision: 0, binding: null }),
    session: () => Effect.succeed(null),
    service: () => Effect.succeed(null),
    bound: () => Effect.succeed(false),
    onBindingChange: () => Effect.void,
  }),
  layerEmptyStore,
);

/** A compute service with only the given methods, for tests of what calls it. */
export const layerStub = Layer.mock(ComputeService);
