import type { OrchestrationV2StoredEvent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ComputeService } from "../compute/ComputeService.ts";
import * as EventSink from "./EventSink.ts";

const stops = new Set(["interrupted", "cancelled", "superseded"]);

/**
 * Stops the commands of turns that were stopped or replaced. Not every harness ends a tool call it
 * waits for, so this follows the end of the turn itself.
 */
export const follow = <E>(
  events: Stream.Stream<OrchestrationV2StoredEvent, E>,
  { turnStopped }: Pick<ComputeService["Service"], "turnStopped">,
) =>
  events.pipe(
    Stream.mapEffect(
      Effect.fnUntraced(function* ({ event }: OrchestrationV2StoredEvent) {
        if (event.type !== "run-attempt.updated" || !stops.has(event.payload.status)) return;
        const { threadId } = event;
        const { startedAt, completedAt } = event.payload;
        if (!startedAt) return;
        yield* turnStopped(threadId, {
          startedAtMs: DateTime.toEpochMillis(startedAt),
          endedAtMs: DateTime.toEpochMillis(completedAt ?? event.occurredAt),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Commands of a stopped turn not stopped", { threadId, error }),
          ),
        );
      }),
      { concurrency: "unbounded" },
    ),
    Stream.runDrain,
  );

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const compute = yield* ComputeService;
    const afterSequence = yield* eventSink.latestSequence();
    yield* follow(
      eventSink.stream({ afterSequence, eventType: "run-attempt.updated" }),
      compute,
    ).pipe(
      Effect.catch((error) => Effect.logError("No longer follows stopped turns", { error })),
      Effect.forkScoped,
    );
  }),
);
