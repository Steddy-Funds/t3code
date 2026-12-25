import type { ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { routineSpan } from "@t3tools/shared/observability";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import { GatewayKeyBudget } from "./GatewayKeyBudget.ts";
import {
  namesOf,
  REFUSED_BEFORE_THE_END_MS,
  withBudgetReset,
  withLimitCause,
} from "./limitCause.ts";

const READ_EVERY_MS = 15_000;
const GIVE_UP_AFTER_MS = 10 * 60_000;

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const keyBudget = yield* GatewayKeyBudget;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      event.type === "turn-item.updated" && event.payload.type === "error"
        ? due.invalidate
        : Effect.void,
    ),
  );

  const settle = Effect.fn("LimitCauseReads.settle")(function* (
    threadId: ThreadId,
    { item, run }: ProjectionStore.UnreadLimitCause,
    cause: Parameters<typeof withLimitCause>[1],
  ) {
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId }),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          ...(item.nodeId !== null && { nodeId: item.nodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...item,
            failure: withBudgetReset(
              withLimitCause(item.failure, cause),
              item.completedAt ?? item.updatedAt,
            ),
            updatedAt: now,
          },
        },
      ],
    });
    yield* orchestrator.limitCauseRead(threadId);
  });

  const read = Effect.fn("LimitCauseReads.read")(function* (
    unread: ProjectionStore.UnreadLimitCause,
    nowMs: number,
  ) {
    const { item, run } = unread;
    const failedAt = DateTime.toEpochMillis(item.completedAt ?? item.updatedAt);
    const instance = yield* instances.getInstance(run.providerInstanceId);
    const access = yield* instance?.gatewayAccess ?? Effect.undefined;
    const cause =
      access === undefined || instance === undefined
        ? ({ by: "unknown" } as const)
        : yield* keyBudget.causeOf(
            access,
            yield* namesOf(instance, run.modelSelection.model),
            failedAt - REFUSED_BEFORE_THE_END_MS,
          );
    if (cause.by !== "unread") yield* settle(item.threadId, unread, cause);
    else if (nowMs - failedAt >= GIVE_UP_AFTER_MS)
      yield* settle(item.threadId, unread, { by: "unknown" });
  });

  return Effect.fn("LimitCauseReads.sweep", { attributes: routineSpan })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const version = yield* due.version;
    const unread = yield* projections.getUnreadLimitCauses;
    yield* Effect.forEach(
      unread,
      (cause) =>
        read(cause, nowMs).pipe(
          Effect.catchCause((error) =>
            Effect.logWarning("gateway-budget.cause-not-read", {
              threadId: cause.item.threadId,
              cause: error,
            }),
          ),
        ),
      { discard: true },
    );
    yield* due.record(version, unread.length === 0 ? Infinity : nowMs + READ_EVERY_MS, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("gateway-budget-causes", sweep());
  }),
);
