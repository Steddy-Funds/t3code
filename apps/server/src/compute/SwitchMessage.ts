import {
  CommandId,
  MessageId,
  type ComputeFailure,
  type ComputeSwitchInput,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isLoadPauseInterrupt } from "../orchestration-v2/LoadPausePolicy.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { ComputeActor } from "./ComputePorts.ts";
import type { ComputeService } from "./ComputeService.ts";
import { operationId, readBinding, written, type Store } from "./Core.ts";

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

/** Begins the id of what T3 leaves for the next turn of an agent whose sandbox stopped answering. */
export const SILENT = "silent:";

type Threads = Pick<ThreadManagementService["Service"], "dispatch" | "getThreadRecords">;

const waiting = (threadId: ThreadId, runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.filter(({ status, userMessageId }) => {
    return status === "queued" && isNextMessage(threadId, userMessageId);
  });

const isSilent = (threadId: ThreadId) => {
  const silent = nextMessageIds(threadId, SILENT).messageId;
  return ({ userMessageId }: OrchestrationV2Run) => userMessageId.startsWith(silent);
};

const cancel = (threads: Threads, threadId: ThreadId, runs: ReadonlyArray<OrchestrationV2Run>) =>
  Effect.forEach(
    runs,
    ({ id }) =>
      threads
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:next-taken-back:${id}`),
          threadId,
          runId: id,
        })
        .pipe(
          // It can have started just now.
          Effect.catch((error) =>
            Effect.logInfo("What a thread would have gone on with stays", { threadId, error }),
          ),
        ),
    { discard: true },
  );

/** Whether a person stopped the turn, which can take a while to end. */
const wasStopped = Effect.fn("SwitchMessage.wasStopped")(function* (
  threads: Threads,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const run = latestExecutedRun(runs);
  if (!run) return false;
  const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["run_interrupt_request"],
    turnItemRunIds: [run.id],
  });
  return turnItems.some((item) => item.status !== "cancelled" && !isLoadPauseInterrupt(item));
});

/** Who left what the thread goes on with after this turn: its agent, or T3 for a silent sandbox. */
export const nextWaits = (threads: Threads, threadId: ThreadId) =>
  threads.getThreadRecords(threadId, ["runs"]).pipe(
    Effect.map(({ runs }) => {
      const run = waiting(threadId, runs).find(({ queueHeld }) => queueHeld !== true);
      if (!run) return null;
      return isSilent(threadId)(run) ? "t3" : "agent";
    }),
    Effect.orElseSucceed(() => null),
  );

/**
 * Queues what the thread goes on with after this turn. It has one such message, so this replaces
 * the one that waits, whoever left that, but only once it is queued itself. Says whether it is:
 * after a Stop it is not.
 */
export const queueNext = Effect.fn("SwitchMessage.queueNext")(
  function* (
    threads: Threads,
    threadId: ThreadId,
    requestId: string,
    text: string,
    summary?: string,
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    if (yield* wasStopped(threads, threadId, runs)) return false;
    const asked = nextMessageIds(threadId, requestId);
    // Its receipt would answer for a message that was cancelled, and nothing would be queued.
    const ids = runs.some(
      ({ status, userMessageId }) => status === "cancelled" && userMessageId === asked.messageId,
    )
      ? nextMessageIds(threadId, `${requestId}:${operationId()}`)
      : asked;
    yield* threads.dispatch({
      type: "message.dispatch",
      ...ids,
      threadId,
      text,
      attachments: [],
      ...(summary && {
        notification: {
          source: { kind: "background_task" as const },
          outcome: "completed" as const,
          summary,
        },
      }),
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
    });
    const before = waiting(threadId, runs).filter((run) => run.userMessageId !== ids.messageId);
    yield* cancel(threads, threadId, before);
    return true;
  },
  (effect, _, threadId) =>
    Effect.catchCause(effect, (cause) =>
      Effect.logWarning("Could not continue a thread that moves", { threadId, cause }).pipe(
        Effect.as(false),
      ),
    ),
);

/**
 * Cancels what the thread would go on with after this turn, unless that has begun. With `silent`,
 * only what T3 left.
 */
export const withdrawNext = Effect.fn("SwitchMessage.withdrawNext")(
  function* (threads: Threads, threadId: ThreadId, silent?: true) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const next = waiting(threadId, runs);
    yield* cancel(threads, threadId, silent ? next.filter(isSilent(threadId)) : next);
  },
  Effect.ignore({ log: true }),
);

/**
 * Takes back the switch that the agent of a stopped turn asked for in it, and tells it later.
 * Answers whether the thread was to move on to another machine with it.
 */
export const stopSwitch = Effect.fn("SwitchMessage.stopSwitch")(
  function* (store: Store, threadId: ThreadId, startedAt: DateTime.Utc, now: DateTime.Utc) {
    const { row, status } = yield* readBinding(store, threadId);
    const { switching, ...rest } = status;
    // Only an agent gives a reason. A move a person accepted has none and stays.
    const onward = switching?.onwardTo !== undefined && switching.reason !== undefined;
    if (!row || !switching || switching.problem || !(switching.byAgent || onward)) return false;
    // One asked for before is what this turn itself waited for.
    if (switching.requestedAtMs < DateTime.toEpochMillis(startedAt)) return false;
    const takenBack = { to: switching.to, atMs: DateTime.toEpochMillis(now) };
    yield* written(yield* store.bindings.replace({ ...rest, takenBack }, row.version));
    return onward;
  },
  Effect.retry({ while: (error) => "code" in error && error.code === "busy", times: 3 }),
);

/** A switch that a person asks for or takes back, and with it what its agent would go on with. */
export const switchAs = Effect.fn("SwitchMessage.switchAs")(function* (
  threads: Threads,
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
  if (asked?.byAgent && !asked.problem && !status.switching) yield* withdrawNext(threads, threadId);
  // Its text is about the sandbox, and the thread's next message goes to the machine now.
  if (status.switching?.to === "machine" && !status.switching.problem)
    yield* withdrawNext(threads, threadId, true);
  return status;
});
