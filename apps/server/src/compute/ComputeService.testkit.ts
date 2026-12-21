import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ComputeService } from "./ComputeService.ts";

/** A controller with no bound threads. */
export const layerUnbound = Layer.mock(ComputeService)({
  session: () => Effect.succeed(null),
  service: () => Effect.succeed(null),
  bound: () => Effect.succeed(false),
  onBindingChange: () => Effect.void,
});
