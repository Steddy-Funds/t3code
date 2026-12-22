import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Sqlite from "../persistence/Sqlite.ts";
import { ComputeService } from "./ComputeService.ts";
import * as ComputeStore from "./ComputeStore.ts";

export const layerEmptyStore = ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory));

/** A server where only the given threads count as bound to a sandbox. */
export const layerBound = (sandboxed: ReadonlySet<ThreadId>) =>
  Layer.merge(
    Layer.mock(ComputeService)({
      binding: (_, { threadId }) => Effect.succeed({ threadId, revision: 0, binding: null }),
      session: () => Effect.succeed(null),
      service: () => Effect.succeed(null),
      bound: (threadId) => Effect.sync(() => sandboxed.has(threadId)),
      working: () => Effect.succeed(false),
      onBindingChange: () => Effect.void,
    }),
    layerEmptyStore,
  );

export const layerUnbound = layerBound(new Set());

/** A compute service with only the given methods, for tests of what calls it. */
export const layerStub = Layer.mock(ComputeService);
