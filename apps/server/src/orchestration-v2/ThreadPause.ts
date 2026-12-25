import {
  isPaused,
  LOAD_PAUSE_INTERRUPT_REASON,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PauseContinuation,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadPause,
  type OrchestrationV2ThreadPauseCause,
  type OrchestrationV2TurnItem,
  pauseOf,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { isSentByPerson } from "./NotificationMailbox.ts";
import { cancelledTurnItemWork } from "./RestartBackgroundNote.ts";

type Pause = OrchestrationV2ThreadPause;
type Cause = OrchestrationV2ThreadPauseCause;
type MaybePaused = { readonly pause?: Pause | null | undefined };
type Sender = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "scheduledTaskId"
>;

export { isPaused };

const outlastsUserMessage = (cause: Cause) => cause.type === "budget";
const outlastsStop = (cause: Cause) => cause.type === "budget";

const letsUserStart = (pause: Pause) => pause.causes.every(outlastsUserMessage);

/** While paused, only the user's message starts a turn, and only where no cause is in its way. */
export const mayStart = (thread: MaybePaused, message: Sender): boolean => {
  const pause = pauseOf(thread);
  return pause === null || (letsUserStart(pause) && isSentByPerson(message));
};

/** A turn the user started during the pause goes on after a restart; the turn the pause cut waits. */
export const mayGoOn = (
  thread: MaybePaused,
  run: Pick<OrchestrationV2Run, "id" | "requestedAt"> | undefined,
): boolean => {
  const pause = pauseOf(thread);
  return (
    pause === null ||
    (run !== undefined &&
      letsUserStart(pause) &&
      run.id !== pause.cutRunId &&
      pause.causes.some(({ at }) => DateTime.toEpochMillis(run.requestedAt) >= Date.parse(at)))
  );
};

export const mayStartQueued = (
  thread: MaybePaused,
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  message: Sender | undefined,
): boolean => {
  const pause = pauseOf(thread);
  return (
    pause === null ||
    (message !== undefined && mayStart(thread, message)) ||
    (run.restartContinuationOfRunId !== undefined &&
      run.restartContinuationOfRunId !== pause.cutRunId &&
      letsUserStart(pause))
  );
};

export const isPauseInterrupt = (item: OrchestrationV2TurnItem): boolean =>
  item.type === "run_interrupt_request" &&
  (item.pause === true || item.message === LOAD_PAUSE_INTERRUPT_REASON);

/** The agent's own work that the pause ended with the turn. Delegated tasks run on. */
export const workCutByPause = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
  const cutAt = items.findLast(isPauseInterrupt)?.startedAt;
  return cutAt == null
    ? []
    : items.flatMap((item) =>
        (item.status === "interrupted" || item.status === "cancelled") &&
        item.completedAt !== null &&
        DateTime.isGreaterThanOrEqualTo(item.completedAt, cutAt) &&
        !(item.type === "subagent" && item.origin === "app_owned")
          ? (cancelledTurnItemWork(item) ?? [])
          : [],
      );
};

const causeInWords = ({ causes }: Pause) => {
  const isLoad = causes.some(({ type }) => type === "load");
  const isBudget = causes.some(({ type }) => type === "budget");
  return {
    why: [
      ...(isBudget ? ["a budget is used up"] : []),
      ...(isLoad ? ["this machine is under load"] : []),
    ].join(" and "),
    goesOn: isBudget
      ? "It goes on when the budget is raised"
      : "It goes on by itself when the load is gone",
  };
};

export const startRefusal = (pause: Pause): string => {
  const { why, goesOn } = causeInWords(pause);
  return `This thread is paused because ${why}, so it can't start other agents. Nothing was started, and trying again gives the same answer. ${goesOn}. Finish this turn with what you have and say what is left to start.`;
};

export const pausedTaskNext = (pause: Pause, cancelIfPausedCall: string): string => {
  const { why, goesOn } = causeInWords(pause);
  return `It is paused because ${why}. It hasn't failed and keeps its work. ${goesOn}, and its completion wakes this thread. Do not wait on it or poll it. Before you give the piece to another agent, call ${cancelIfPausedCall}.`;
};

export const pauseInterruptReason = (cause: Cause): string =>
  cause.type === "load" ? LOAD_PAUSE_INTERRUPT_REASON : "Paused: a budget is used up";

export interface PauseCut {
  readonly runId: RunId;
  readonly onlyBackgroundWork: boolean;
}

export const addCause = (
  pause: Pause | null | undefined,
  input: {
    readonly cause: Cause;
    readonly cut?: PauseCut | undefined;
    readonly heldRunIds: ReadonlyArray<RunId>;
  },
): Pause => {
  const base = pause ?? { cutRunId: null, staysHeldRunIds: input.heldRunIds, causes: [] };
  const causes = [...base.causes, input.cause];
  if (input.cut === undefined) return { ...base, causes };
  const { cutOnlyBackgroundWork: _earlier, ...rest } = base;
  return {
    ...rest,
    cutRunId: input.cut.runId,
    ...(input.cut.onlyBackgroundWork ? { cutOnlyBackgroundWork: true as const } : {}),
    causes,
  };
};

const withCauses = (pause: Pause, causes: ReadonlyArray<Cause>): Pause | null =>
  causes.length === 0 ? null : { ...pause, causes };

export const dropCause = (pause: Pause, causeId: string): Pause | null =>
  withCauses(
    pause,
    pause.causes.filter((cause) => cause.id !== causeId),
  );

const withoutCut = ({ cutOnlyBackgroundWork: _cut, ...pause }: Pause): Pause => ({
  ...pause,
  cutRunId: null,
});

/** The message releases the queue a Stop held, which the pause then still holds back. */
export const afterUserMessage = (pause: Pause, continuesRunId?: RunId): Pause | null =>
  withCauses(
    {
      ...(continuesRunId !== undefined && continuesRunId === pause.cutRunId
        ? withoutCut(pause)
        : pause),
      staysHeldRunIds: [],
    },
    pause.causes.filter(outlastsUserMessage),
  );

export const afterStop = (pause: Pause, heldRunIds: ReadonlyArray<RunId>): Pause | null =>
  withCauses(
    { ...withoutCut(pause), staysHeldRunIds: heldRunIds },
    pause.causes.filter(outlastsStop),
  );

export const containersToUnpause = (before: Pause, after: Pause | null) => {
  const stays = new Set(after?.causes.map((cause) => cause.id));
  return before.causes.flatMap((cause) =>
    cause.type === "load" && !stays.has(cause.id) ? cause.containersPaused : [],
  );
};

const isEnding = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "preparing" ||
  run.status === "starting" ||
  run.status === "running" ||
  run.status === "waiting" ||
  run.status === "interrupted";

/** Whether the cut work goes on once the pause ends. A cut turn that finished owes none. */
export const owesContinuation = (
  owed: Pick<OrchestrationV2PauseContinuation, "cutOnlyBackgroundWork">,
  cut: Pick<OrchestrationV2Run, "status">,
): boolean => owed.cutOnlyBackgroundWork === true || isEnding(cut);

/** The thread was paused again before it went on, so the new pause owes what the old one did. */
export const oweAgain = (pause: Pause, owed: OrchestrationV2PauseContinuation): Pause =>
  pause.cutRunId !== null
    ? pause
    : {
        ...pause,
        cutRunId: owed.cutRunId,
        ...(owed.cutOnlyBackgroundWork === undefined
          ? {}
          : { cutOnlyBackgroundWork: owed.cutOnlyBackgroundWork }),
        staysHeldRunIds: owed.staysHeldRunIds ?? [],
      };

/** Names one end of one pause, so a cause that comes back is continued again. */
export const pauseEndKey = (cause: Cause): string =>
  cause.type === "load" ? cause.id : `${cause.id}:${cause.at}`;
