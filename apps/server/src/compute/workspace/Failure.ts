import { ComputeFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { failure } from "../Core.ts";

export const isFailure = Schema.is(ComputeFailure);

/** The disk of the sandbox had no room for a copy. */
export const isDiskFull = (error: unknown) =>
  isFailure(error) && error.code === "no_capacity" && error.reason === "storage";
const noSpace = (error: unknown) =>
  error instanceof Error && "code" in error && (error.code === "ENOSPC" || error.code === "EDQUOT");

/**
 * Runs file or Git work. Anything but a named failure or a full disk reads as an unavailable
 * workspace. The signal aborts once nobody waits for the result.
 */
export const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      isFailure(error)
        ? error
        : noSpace(error)
          ? failure("no_capacity", "storage")
          : failure("unavailable", "workspace"),
  });
