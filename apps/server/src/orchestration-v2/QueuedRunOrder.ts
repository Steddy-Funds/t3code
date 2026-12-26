import {
  ORCHESTRATOR_MCP_PROMPT_MAX_CHARS,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  return message.notification === undefined ? "message" : "notification";
}

/** A delegated completion or wake notification: delivered in request order, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

/** Its start made way for a provider's own turn, and nobody has held it since. */
export function awaitsWakeEnd(run: OrchestrationV2Run): boolean {
  return run.status === "queued" && run.yieldedToWake === true && run.queueHeld !== true;
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = queuedRunsByLane(projection);
  // It started ahead of everything still queued, so it goes first again, unless the user has since
  // moved another message above it.
  const head = queued.find((run) => !isAutomaticCompletionRun(projection, run));
  return head !== undefined && awaitsWakeEnd(head)
    ? [head, ...queued.filter((run) => run !== head)]
    : queued;
}

function queuedRunsByLane(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) laneByMessageId.set(message.id, queueLane(message));
  }
  queued.sort(
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  );
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}

/** Plain text an agent sent, with nothing else depending on its run starting by itself. */
function isMergeableQueuedRun(
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage,
): boolean {
  return (
    run.queueHeld !== true &&
    run.explicitQueue !== true &&
    run.freshContext !== true &&
    run.delegatedTaskId === undefined &&
    run.delegatedCompletion === undefined &&
    run.sourcePlanRef === undefined &&
    run.restartContinuationOfRunId === undefined &&
    run.usageLimitContinuationOfRunId === undefined &&
    run.pauseContinuationOfRunId === undefined &&
    run.manualContinuationOfRunId === undefined &&
    run.steerWhenReadyRunId === undefined &&
    run.outputSchema === undefined &&
    run.restartCancelledBackgroundWork === undefined &&
    run.workspacePreparation === undefined &&
    message.runId === run.id &&
    message.createdBy === "agent" &&
    message.creationSource === "mcp" &&
    message.attachments.length === 0 &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.scheduledTaskId === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    message.text.trim() !== "" &&
    !message.text.trimStart().startsWith("/")
  );
}

/**
 * The queued agent messages that start in `head`'s turn: the ones directly behind it in delivery
 * order. A person's message, a command or an automatic delivery ends the batch, so merging never
 * moves a message ahead of one queued before it.
 */
export function queuedRunsMergedInto(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "turnItems">,
  head: OrchestrationV2Run,
): ReadonlyArray<{
  readonly run: OrchestrationV2Run;
  readonly message: OrchestrationV2ConversationMessage;
}> {
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  // Older versions gave a queued message its transcript row, and position, when it was queued.
  const positioned = new Set(
    projection.turnItems.flatMap((item) => (item.type === "user_message" ? [item.messageId] : [])),
  );
  const mergeable = (run: OrchestrationV2Run) => {
    const message = messages.get(run.userMessageId);
    return message !== undefined &&
      !positioned.has(message.id) &&
      isMergeableQueuedRun(run, message)
      ? message
      : undefined;
  };
  const headMessage = mergeable(head);
  const queue = queuedRunsInDeliveryOrder(projection);
  const headIndex = queue.findIndex((run) => run.id === head.id);
  if (headMessage === undefined || headIndex === -1) return [];
  const merged: Array<{ run: OrchestrationV2Run; message: OrchestrationV2ConversationMessage }> =
    [];
  let chars = headMessage.text.length;
  for (const run of queue.slice(headIndex + 1)) {
    const message = mergeable(run);
    if (
      message === undefined ||
      run.forSandbox !== head.forSandbox ||
      message.followsThreadSelection !== headMessage.followsThreadSelection ||
      !modelSelectionsEqual(run.modelSelection, head.modelSelection)
    ) {
      break;
    }
    chars += message.text.length;
    // A merged turn stays within what `t3_thread_send` accepts for one message.
    if (chars > ORCHESTRATOR_MCP_PROMPT_MAX_CHARS) break;
    merged.push({ run, message });
  }
  return merged;
}

/** The prompt for a turn that delivers several queued messages at once. */
export function mergedTurnText(texts: ReadonlyArray<string>): string {
  if (texts.length <= 1) return texts[0] ?? "";
  return [
    `${texts.length} messages were waiting for you. Read them all before you act; they are in the order they were sent.`,
    ...texts.map((text, index) => `[Message ${index + 1} of ${texts.length}]\n${text}`),
  ].join("\n\n");
}
