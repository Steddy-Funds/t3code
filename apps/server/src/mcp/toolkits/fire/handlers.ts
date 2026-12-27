import {
  type FireError,
  type FireReceiveInput,
  OrchestratorMcpFailure,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Fire } from "../../../fire/Fire.ts";
import { continuedRunId } from "../../../orchestration-v2/RestartBackgroundNote.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { FireToolkit } from "./tools.ts";

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const failure = (error: FireError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "not-found"
        ? "thread_not_found"
        : error.reason === "unavailable" || error.reason === "failed"
          ? "orchestration_error"
          : "invalid_request",
    message: error.detail,
    ...(error.signedOnly && { signedOnly: error.signedOnly }),
  });

const linked = Effect.gen(function* () {
  const { thread, client } = yield* McpInvocationContext.McpInvocationContext;
  if (thread || !client?.linked || !client.senderThread) {
    return yield* denied("Only a linked server may receive or retire a fired delivery.");
  }
  return { sessionId: client.sessionId, sender: client.senderThread };
});

const startedByUser = Effect.fn("fire.startedByUser")(function* (
  threadId: ThreadId,
  activeRunId: RunId,
) {
  const threads = yield* ThreadManagementService;
  const seen = new Set<RunId>();
  let id = activeRunId;
  while (!seen.has(id)) {
    seen.add(id);
    const { runs, messages } = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
      runIds: [id],
      messageRunIds: [id],
      messageRoles: ["user"],
    });
    const run = runs.find((candidate) => candidate.id === id);
    if (!run) return false;
    const message = messages.find((candidate) => candidate.id === run.userMessageId);
    if (
      !message ||
      message.context?.guest ||
      message.context?.editedByAgent ||
      message.scheduledTaskId
    )
      return false;
    const previous = continuedRunId(run);
    if (!previous)
      return (
        message.createdBy === "user" &&
        (message.creationSource === "web" || message.creationSource === "mobile") &&
        !message.notification
      );
    if (message.createdBy !== "agent" || message.creationSource !== "server") return false;
    id = previous;
  }
  return false;
}, Effect.mapError(unavailable));

const make = Effect.gen(function* () {
  const fire = yield* Fire;
  return {
    t3_fire_deliver: McpToolAccess.actsAsCaller((input, activeRunId) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.McpInvocationContext;
        if (!thread?.fired || !activeRunId)
          return yield* denied("Only the agent in a fired thread can deliver it.");
        if (!(yield* startedByUser(thread.threadId, activeRunId))) {
          return yield* denied("Only a turn started by the user can deliver a fired message.");
        }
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
