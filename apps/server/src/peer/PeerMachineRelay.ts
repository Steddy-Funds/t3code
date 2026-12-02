import {
  type EnvironmentId,
  LINKED_MACHINE_MIN_INTERVAL_MS,
  type LinkedMachineFrame,
  type LinkedMachineInput,
  LinkedMachineReadError,
  LinkedMachineStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/**
 * The narrowest modes a call can carry. The linked machine admits `t3_machine_read` at any mode,
 * so the read still answers, and the link's session can do nothing else on this call's behalf.
 */
const READ_ONLY_LIMITS = { runtimeMode: "approval-required", interactionMode: "plan" } as const;

/** A tool call over a link is otherwise unbounded; a status read that takes this long is lost. */
const READ_TIMEOUT = Duration.seconds(15);

/**
 * Relays the status of a machine this environment links to, to a client of this environment.
 * Each read is the linked machine's own `t3_machine_read`, made over the link this environment
 * already holds and with nothing else asked of it: no processes, no `environmentId`, so the read
 * never goes on to a machine that one links to.
 */
export class PeerMachineRelay extends Context.Service<
  PeerMachineRelay,
  {
    /** A read at once, then one every `intervalMs`, until the client stops listening. */
    readonly subscribe: (
      input: LinkedMachineInput,
    ) => Stream.Stream<LinkedMachineFrame, LinkedMachineReadError>;
  }
>()("t3/peer/PeerMachineRelay") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;

  /** Asked again before every read, so turning links off or unlinking ends the stream. */
  const linkLabel = Effect.fn("PeerMachineRelay.linkLabel")(function* (
    environmentId: EnvironmentId,
  ) {
    if (!(yield* links.enabled)) {
      return yield* new LinkedMachineReadError({
        reason: "disabled",
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    // A storage hiccup is not an unlink: the read reports it instead.
    const stored = yield* links.get(environmentId).pipe(Effect.option);
    if (Option.isSome(stored) && Option.isNone(stored.value)) {
      return yield* new LinkedMachineReadError({
        reason: "unknown_link",
        message: "This environment is no longer linked to that machine.",
      });
    }
    return Option.isSome(stored) && Option.isSome(stored.value)
      ? stored.value.value.label
      : "The linked machine";
  });

  const read = (environmentId: EnvironmentId) =>
    linkLabel(environmentId).pipe(
      Effect.flatMap((label) =>
        peers
          .call({
            environmentId,
            tool: "t3_machine_read",
            arguments: {},
            limits: READ_ONLY_LIMITS,
            success: LinkedMachineStatus,
          })
          .pipe(
            Effect.map((status): LinkedMachineFrame => ({ type: "status", status })),
            // The client keeps listening: the next read may answer.
            Effect.catch((error) =>
              Effect.succeed<LinkedMachineFrame>({ type: "unavailable", message: error.message }),
            ),
            Effect.timeoutOrElse({
              duration: READ_TIMEOUT,
              orElse: () =>
                Effect.succeed<LinkedMachineFrame>({
                  type: "unavailable",
                  message: `${label} did not answer.`,
                }),
            }),
          ),
      ),
    );

  const subscribe: PeerMachineRelay["Service"]["subscribe"] = (input) =>
    Stream.fromEffectSchedule(
      read(input.environmentId),
      Schedule.spaced(Duration.millis(input.intervalMs ?? LINKED_MACHINE_MIN_INTERVAL_MS)),
    );

  return PeerMachineRelay.of({ subscribe });
});

export const layer = Layer.effect(PeerMachineRelay, make);
