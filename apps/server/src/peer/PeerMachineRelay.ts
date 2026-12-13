import {
  type EnvironmentId,
  LINKED_MACHINE_MIN_INTERVAL_MS,
  type LinkedMachineFrame,
  type LinkedMachineInput,
  LinkedMachineReadError,
  LinkedMachineStatus,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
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

/** A read this much younger than the interval is still the current one for another viewer. */
const SHARE_SLACK_MS = 500;

/**
 * Relays the status of a machine this environment links to, to a client of this environment.
 * Each read is the linked machine's own `t3_machine_read`, made over the link this environment
 * already holds and with nothing else asked of it: no processes, no `environmentId`, so the read
 * never goes on to a machine that one links to. A read is use of the link, so watching a machine
 * renews its session like any other call; revoking it there ends the reads.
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
            requires: {
              capability: "machineResources",
              refused: "runs a T3 Code version that does not report its resources.",
            },
          })
          .pipe(
            Effect.map((status): LinkedMachineFrame => ({ type: "status", status })),
            // Fixed words only: the link's own errors name its addresses, which a reader of
            // status may not see (`PeerLinkName`). The relay keeps them in the link's last error.
            Effect.catch((error) =>
              // A refusal (revoked, expired, too old) answers the same every time: stop asking.
              error.code === "capability_denied" || error.code === "invalid_request"
                ? Effect.fail(
                    new LinkedMachineReadError({
                      reason: "rejected",
                      message: `${label} refused the read. Its link may have been revoked or have expired, or it runs an older T3 Code.`,
                    }),
                  )
                : // The client keeps listening: the next read may answer.
                  Effect.succeed<LinkedMachineFrame>({
                    type: "unavailable",
                    message: `${label} did not answer.`,
                  }),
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

  // Every view of a machine shares one read per interval, so more viewers or relays' clients
  // never make the linked machine walk its processes more often.
  const reads = yield* Cache.make({
    lookup: read,
    capacity: 256,
    timeToLive: Duration.millis(LINKED_MACHINE_MIN_INTERVAL_MS - SHARE_SLACK_MS),
  });

  const subscribe: PeerMachineRelay["Service"]["subscribe"] = (input) =>
    Stream.fromEffectSchedule(
      Cache.get(reads, input.environmentId),
      Schedule.spaced(Duration.millis(input.intervalMs ?? LINKED_MACHINE_MIN_INTERVAL_MS)),
    ).pipe(Stream.withSpan("PeerMachineRelay.subscribe"));

  return PeerMachineRelay.of({ subscribe });
});

export const layer = Layer.effect(PeerMachineRelay, make);
