import {
  CommandId,
  MessageId,
  type ComputeFailure,
  type ComputeSwitchInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { operationId } from "./Core.ts";

const idOf = (threadId: ThreadId, requestId: string) =>
  `mcp:${encodeURIComponent(threadId)}:bind-compute:${encodeURIComponent(requestId)}`;

/** The ids of what an agent says to itself for its next turn, in the place it asked to move to. */
export const nextMessageIds = (threadId: ThreadId, requestId: string) => ({
  commandId: CommandId.make(`command:${idOf(threadId, requestId)}`),
  messageId: MessageId.make(`message:${idOf(threadId, requestId)}`),
});

/** Whether a message is one of those. Nobody but its agent waits for it. */
export const isNextMessage = (threadId: ThreadId, messageId: MessageId) =>
  messageId.startsWith(`message:${idOf(threadId, "")}`);

/** One that failed can be asked for again under its old id, and is another request then. */
export const switchRequestId = (asked: {
  readonly clientRequestId: string;
  readonly requestedAtMs: number;
}) => `${asked.clientRequestId}:${asked.requestedAtMs}`;

/** A switch that a person asks for or takes back, and with it what its agent would go on with. */
export const switchAs = Effect.fn("SwitchMessage.switchAs")(function* (
  threads: Pick<ThreadManagementService["Service"], "dispatch" | "getThreadRecords">,
  service: Pick<ComputeService["Service"], "binding" | "switchTo">,
  actor: ComputeActor,
  input: ComputeSwitchInput,
): Effect.fn.Return<
  Effect.Success<ReturnType<ComputeService["Service"]["switchTo"]>>,
  ComputeFailure
> {
  const { threadId } = input;
  const before = input.to === null ? yield* service.binding(actor, { threadId }) : null;
  const status = yield* service.switchTo(actor, input);
  const asked = before?.switching;
  if (!asked?.byAgent || status.switching) return status;
  const { messageId } = nextMessageIds(threadId, switchRequestId(asked));
  yield* Effect.gen(function* () {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const run = runs.find((run) => run.userMessageId === messageId && run.status === "queued");
    if (!run) return;
    yield* threads.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make(`command:switch-taken-back:${run.id}`),
      threadId,
      runId: run.id,
    });
  }).pipe(
    // It can have started just now. Its agent hears that the switch was taken back either way.
    Effect.catch((error) =>
      Effect.logInfo("The message of a switch that was taken back stays", { threadId, error }),
    ),
  );
  return status;
});

/** The same for an agent that asks once more in a turn. */
export const withdraw = Effect.fn("SwitchMessage.withdraw")(function* (
  threads: Parameters<typeof switchAs>[0],
  service: Parameters<typeof switchAs>[1],
  actor: Extract<ComputeActor, { kind: "thread" }>,
) {
  const { threadId } = actor;
  const { revision: bindingRevision } = yield* service.binding(actor, { threadId });
  return yield* switchAs(threads, service, actor, {
    threadId,
    bindingRevision,
    clientRequestId: operationId(),
    to: null,
  });
});
