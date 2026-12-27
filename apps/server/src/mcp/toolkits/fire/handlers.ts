import { type FireError, type FireReceiveInput, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Fire } from "../../../fire/Fire.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FireToolkit } from "./tools.ts";

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const failure = (error: FireError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-found"
        ? "thread_not_found"
        : error.reason === "refused"
          ? "invalid_request"
          : "orchestration_error",
    message: error.detail,
  });

const linked = Effect.gen(function* () {
  const { thread, client } = yield* McpInvocationContext.McpInvocationContext;
  if (thread || !client?.linked || !client.senderThread) {
    return yield* denied("Only a linked server may receive or retire a fired delivery.");
  }
  return { sessionId: client.sessionId, sender: client.senderThread };
});

const make = Effect.gen(function* () {
  const fire = yield* Fire;
  return {
    t3_fire_deliver: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        if (!thread?.fired)
          return yield* denied("Only the agent in a fired thread can deliver it.");
        return yield* fire.deliver(thread.threadId, input).pipe(Effect.mapError(failure));
      }),
    ),
    t3_fire_receive: McpToolAccess.either(
      (input: FireReceiveInput) => "threadId" in input.to,
      McpToolAccess.writesThreads(
        (input) => ("threadId" in input.to ? [input.to.threadId] : []),
        (input) =>
          linked.pipe(
            Effect.flatMap((caller) => fire.receive(input, caller).pipe(Effect.mapError(failure))),
          ),
      ),
      McpToolAccess.startsThreads(
        () => ({}),
        (input, modes) =>
          linked.pipe(
            Effect.flatMap((caller) =>
              fire.receive(input, { ...caller, modes }).pipe(Effect.mapError(failure)),
            ),
          ),
        "stamped",
      ),
    ),
    t3_fire_retire: McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        linked.pipe(
          Effect.flatMap((caller) => fire.retire(input, caller).pipe(Effect.mapError(failure))),
        ),
    ),
  } satisfies McpToolAccess.Handlers<typeof FireToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(FireToolkit, make);
