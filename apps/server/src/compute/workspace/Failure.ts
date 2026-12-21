import { ComputeFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { failure } from "../Core.ts";

export const isFailure = Schema.is(ComputeFailure);

/** Runs file or Git work. Anything but a named failure reads as an unavailable workspace. */
export const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => (isFailure(error) ? error : failure("unavailable", "workspace")),
  });
