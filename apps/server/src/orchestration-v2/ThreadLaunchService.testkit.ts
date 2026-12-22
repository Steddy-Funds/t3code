import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ThreadLaunchService } from "./ThreadLaunchService.ts";

/** Launches on a server without sandboxes, with only the given methods besides. */
export const layerOnMachine = (methods: Partial<ThreadLaunchService["Service"]> = {}) =>
  Layer.mock(ThreadLaunchService)({
    placeOf: () => Effect.succeed({ place: "machine" }),
    threadStart: () => Effect.succeed(null),
    ...methods,
  });
