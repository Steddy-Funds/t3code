import {
  budgetPauseCauseOf,
  type BudgetStopReason,
  budgetStopReasonOf,
  isPaused,
  isStoppedByBudget,
  loadPauseCauseOf,
  BUDGET_PAUSE_INTERRUPT_REASON,
  LOAD_PAUSE_INTERRUPT_REASON,
  type OrchestrationV2BudgetPauseCause,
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

export const mayStart = (thread: MaybePaused, message: Sender): boolean => {
  const pause = pauseOf(thread);
  return pause === null || (letsUserStart(pause) && isSentByPerson(message));
};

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
      pause.causes.every(({ at }) => DateTime.toEpochMillis(run.requestedAt) >= Date.parse(at)))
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

export const workCutByPause = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
  const cutAtByRun = new Map(
    items.filter(isPauseInterrupt).map(({ runId, startedAt }) => [runId, startedAt] as const),
  );
  return items.flatMap((item) => {
    const cutAt = cutAtByRun.get(item.runId);
    return cutAt != null &&
      (item.status === "interrupted" || item.status === "cancelled") &&
      item.completedAt !== null &&
      DateTime.isGreaterThanOrEqualTo(item.completedAt, cutAt) &&
      !(item.type === "subagent" && item.origin === "app_owned")
      ? (cancelledTurnItemWork(item) ?? [])
      : [];
  });
};

const budgetCauseInWords = (
  { id }: OrchestrationV2BudgetPauseCause,
  reason: "used up" | "past due",
  whose: { readonly ownBudgetId: string | undefined } | undefined,
) => {
  const isOwn = whose !== undefined && id === whose.ownBudgetId;
  const article = isOwn ? "its" : "a";
  const above = whose === undefined || isOwn ? "" : " above it";
  return reason === "past due"
    ? `${article} due date${above} has passed`
    : `${article} budget${above} is used up`;
};

const causeInWords = (
  { causes }: Pause,
  whose?: { readonly ownBudgetId: string | undefined } | undefined,
) => {
  const isLoad = causes.some(({ type }) => type === "load");
  const budgets = causes.filter((cause) => cause.type === "budget");
  const usedUp = budgets.filter((cause) => budgetStopReasonOf(cause).isUsedUp);
  const pastDue = budgets.filter((cause) => budgetStopReasonOf(cause).isPastDue);
  const needs = [
    ...(usedUp.length > 0 ? ["the budget is raised"] : []),
    ...(pastDue.length > 0 ? ["the due date is moved"] : []),
  ].join(" and ");
  return {
    why: [
      ...new Set([
        ...usedUp.map((cause) => budgetCauseInWords(cause, "used up", whose)),
        ...pastDue.map((cause) => budgetCauseInWords(cause, "past due", whose)),
      ]),
      ...(isLoad ? ["this machine is under load"] : []),
    ].join(" and "),
    needs,
    goesOn:
      needs === "" ? "It goes on by itself when the load is gone" : `It goes on when ${needs}`,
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
  cause.type === "load" ? LOAD_PAUSE_INTERRUPT_REASON : BUDGET_PAUSE_INTERRUPT_REASON;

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

export const restateCause = (pause: Pause, causeId: string, reason: BudgetStopReason): Pause => ({
  ...pause,
  causes: pause.causes.map((cause) =>
    cause.type === "budget" && cause.id === causeId ? budgetPauseCauseOf(cause, reason) : cause,
  ),
});

const withoutCut = ({ cutOnlyBackgroundWork: _cut, ...pause }: Pause): Pause => ({
  ...pause,
  cutRunId: null,
});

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

const isCutShort = (run: Pick<OrchestrationV2Run, "status">) =>
  run.status === "preparing" ||
  run.status === "starting" ||
  run.status === "running" ||
  run.status === "waiting" ||
  run.status === "interrupted" ||
  run.status === "cancelled";

export const owesContinuation = (
  owed: Pick<OrchestrationV2PauseContinuation, "cutOnlyBackgroundWork">,
  cut: Pick<OrchestrationV2Run, "status">,
): boolean => owed.cutOnlyBackgroundWork === true || isCutShort(cut);

export const oweAgain = (pause: Pause, owed: OrchestrationV2PauseContinuation): Pause =>
  pause.cutRunId !== null
    ? {
        ...pause,
        staysHeldRunIds: (pause.staysHeldRunIds ?? []).filter((id) =>
          owed.staysHeldRunIds?.includes(id),
        ),
      }
    : {
        ...pause,
        cutRunId: owed.cutRunId,
        ...(owed.cutOnlyBackgroundWork === undefined
          ? {}
          : { cutOnlyBackgroundWork: owed.cutOnlyBackgroundWork }),
        staysHeldRunIds: owed.staysHeldRunIds ?? [],
      };

export const isReleasable = (
  run: Pick<OrchestrationV2Run, "id" | "status" | "queueHeld">,
  staysHeldRunIds: ReadonlyArray<RunId> = [],
): boolean =>
  run.status === "queued" && run.queueHeld === true && !staysHeldRunIds.includes(run.id);

export const pausedByBudget = (
  thread: MaybePaused & { readonly budget?: { readonly id: string } | null | undefined },
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "queueHeld">>,
): string | undefined => {
  const pause = pauseOf(thread);
  if (pause === null || !isStoppedByBudget(thread)) return undefined;
  const { why, needs } = causeInWords(pause, { ownBudgetId: thread.budget?.id });
  const until = loadPauseCauseOf(thread) === undefined ? needs : `${needs} and the load is gone`;
  const hasWorkLeft = runs.some(
    (run) =>
      (run.id === pause.cutRunId && owesContinuation(pause, run)) ||
      isReleasable(run, pause.staysHeldRunIds),
  );
  return hasWorkLeft
    ? `It is paused because ${why}. It hasn't failed and keeps its work. It goes on when ${until}, so don't start a new thread for the same piece.`
    : `It is paused because ${why}. It starts no new work until ${until}.`;
};
