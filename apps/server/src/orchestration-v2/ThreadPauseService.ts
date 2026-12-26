import {
  type BudgetStopReason,
  CommandId,
  type OrchestrationV2ThreadPauseCause,
  type ThreadId,
} from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Orchestrator from "./Orchestrator.ts";

export class ThreadPauseService extends Context.Service<
  ThreadPauseService,
  {
    readonly add: (
      threadId: ThreadId,
      cause: OrchestrationV2ThreadPauseCause,
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly restate: (
      threadId: ThreadId,
      causeId: string,
      reason: BudgetStopReason,
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
    readonly drop: (
      threadId: ThreadId,
      causeId: string,
    ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  }
>()("t3/orchestration-v2/ThreadPauseService") {}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return ThreadPauseService.of({
    add: Effect.fn("ThreadPauseService.add")(function* (threadId, cause) {
      yield* orchestrator.dispatch({
        type: "thread.pause.add",
        commandId: CommandId.make(`server:pause-add:${yield* randomUuidV4}`),
        threadId,
        cause,
      });
    }),
    restate: Effect.fn("ThreadPauseService.restate")(function* (threadId, causeId, reason) {
      yield* orchestrator.dispatch({
        type: "thread.pause.restate",
        commandId: CommandId.make(`server:pause-restate:${yield* randomUuidV4}`),
        threadId,
        causeId,
        ...reason,
      });
    }),
    drop: Effect.fn("ThreadPauseService.drop")(function* (threadId, causeId) {
      yield* orchestrator.dispatch({
        type: "thread.pause.drop",
        commandId: CommandId.make(`server:pause-drop:${yield* randomUuidV4}`),
        threadId,
        causeId,
      });
    }),
  });
});

export const layer = Layer.effect(ThreadPauseService, make);
