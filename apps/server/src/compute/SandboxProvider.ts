// What the sbx and Boat drivers have in common. A provider lists, creates and stops. Only `shell`
// could start a stopped sandbox, which is why it is used through the drivers' `enter` alone.
import type {
  ComputeFailure,
  ComputeOperationId,
  ComputeProviderCheck,
  ComputeProvision,
  ComputeReuseCost,
  ComputeSandboxTarget,
  ComputeSize,
  ComputeStartProblem,
} from "@t3tools/contracts";
import { CommandResolutionCache, isCommandAvailable } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";
import { failure, fingerprint } from "./Core.ts";

/** Looks each time, since a person installs the command and then asks again. */
export const isInstalled = (command: string) =>
  Effect.suspend(() =>
    isCommandAvailable(command).pipe(Effect.provideService(CommandResolutionCache, new Map())),
  );

/** What a person sees in the provider's own listing, on every provider alike. */
export const sandboxName = (operationId: ComputeOperationId) =>
  `t3-${fingerprint(operationId).slice(0, 32)}`;

export interface SandboxRow {
  readonly resourceId: string;
  readonly name: string;
  readonly status: ComputeSandboxTarget["status"];
  /** Tells a reused resource ID from the sandbox this server created. */
  readonly createdAt: string | null;
  readonly product: string;
  /** What its create passed to `claim`, when the provider reports it. */
  readonly claim: string | null;
}

/** When the plan has a start again, if that is known, and what one costs until then. */
export type NoStarts = Pick<ComputeStartProblem, "startsAgainAtMs" | "startsKept" | "extraStart">;

/** The plan's starts of the day to leave for people's own threads, and when to leave none. */
export type KeptStarts = Pick<ComputeProvision, "keepStarts" | "paidStartMicros">;

/**
 * Fails where an `extraStart` may not be paid. With `reserve` its price counts from then on, without
 * it this only asks.
 */
export type PayStart = (none: NoStarts, reserve: boolean) => Effect.Effect<void, ComputeFailure>;

export interface SandboxProvider {
  readonly label: string;
  /** Whether `create` can give a sandbox a Docker of its own. */
  readonly docker: boolean;
  /** Its sandboxes run on this host, so sending one a file is faster than having it download it. */
  readonly local: boolean;
  /** Whether threads get a disk of their own in it, since it takes snapshots of the main one. */
  readonly ownDisk?: boolean;
  /** Memory of each sandbox that jobs must leave free, whatever is free when its worker starts. */
  readonly ownMemoryBytes: number;
  /** Whether its client is on the host. The provider is not contacted. */
  readonly available: Effect.Effect<boolean>;
  /** What it offers, as far as that is known without asking. */
  readonly sizes: ReadonlyArray<ComputeSize>;
  /** Asks who is signed in and what may still be made. Fails if nothing can be made at all. */
  readonly check: Effect.Effect<ComputeProviderCheck, ComputeFailure>;
  /**
   * Changes the host's own setting, so that nothing in a sandbox opens pages in its browser. Only
   * after a person asked for it: it holds for sandboxes T3 didn't make, too.
   */
  readonly closeBrowser?: Effect.Effect<void, ComputeFailure>;
  /** How many more sandboxes fit, after the last check. */
  readonly room: (check: ComputeProviderCheck | null) => number;
  /** The complete listing, or a failure. A partial one could pass for proof that a sandbox ended. */
  readonly list: Effect.Effect<ReadonlyArray<SandboxRow>, ComputeFailure>;
  /** What `create` would say of the plan's starts now. Fails if it would fail for another reason. */
  readonly noStarts?: (kept: KeptStarts) => Effect.Effect<NoStarts | null, ComputeFailure>;
  /** Checks product, size and price before anything is sent. */
  readonly quote: (
    input: ComputeProvision,
    expiresAtMs: number,
  ) => Effect.Effect<ComputeReuseCost, ComputeFailure>;
  /** What `create` passes to `claim` for an operation. */
  readonly mark: (operationId: ComputeOperationId) => string;
  /**
   * `claim` must succeed before anything is sent, with a mark that no other sandbox has and that
   * the listing reports. A sandbox whose create gets no answer is found by it. `pay` is called
   * before that for a start the plan doesn't include. Without it there is none.
   */
  readonly create: (
    input: ComputeProvision,
    ttlSeconds: number,
    claim: (mark: string) => Effect.Effect<void, ComputeFailure>,
    pay?: PayStart,
  ) => Effect.Effect<SandboxRow, ComputeFailure>;
  readonly stop: (row: SandboxRow) => Effect.Effect<void, ComputeFailure>;
  /** For a provider that ends its sandboxes itself: they run this much longer, counted from now. */
  readonly extend?: (row: SandboxRow, ttlSeconds: number) => Effect.Effect<void, ComputeFailure>;
  /** Copies a file of this host to the sandbox, faster than the worker's connection. Wakes none. */
  readonly put?: (
    resourceId: string,
    from: string,
    to: string,
  ) => Effect.Effect<void, ComputeFailure>;
  /** Runs `script` as root. It may start a stopped sandbox: see `BOOT_GUARD`. */
  readonly shell: (
    row: SandboxRow,
    script: string,
  ) => {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: NodeJS.ProcessEnv;
  };
}

/** Runs a provider CLI. Its output can hold credentials, so an error keeps only that it failed. */
export const runCli = Effect.fn("SandboxProvider.runCli")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  command: string,
  args: ReadonlyArray<string>,
  timeout: Duration.Input = "10 seconds",
) {
  const { code, stdout } = yield* runner
    .run({ command, args, timeout })
    .pipe(Effect.mapError(() => failure("unavailable", "provider")));
  if (code !== 0) return yield* failure("unavailable", "provider");
  return stdout;
});
