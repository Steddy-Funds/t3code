import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import {
  ForwardCompatibleUnionArray,
  IsoDateTime,
  RunId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const OrchestrationV2LoadPausedContainer = Schema.Struct({
  id: TrimmedNonEmptyString,
  dockerHost: Schema.optional(TrimmedNonEmptyString),
});
export type OrchestrationV2LoadPausedContainer = typeof OrchestrationV2LoadPausedContainer.Type;

export const OrchestrationV2LoadPauseReason = Schema.Struct({
  // A MachineVerdictRule; a string so a rule added later still decodes on older servers.
  rule: Schema.String,
  value: Schema.Finite,
  threshold: Schema.Finite,
  /** This thread's owned plus claimed share of the machine's load, 0 to 1. */
  shareOfLoad: Schema.Finite,
});
export type OrchestrationV2LoadPauseReason = typeof OrchestrationV2LoadPauseReason.Type;

export const OrchestrationV2LoadPauseCause = Schema.Struct({
  type: Schema.Literal("load"),
  id: TrimmedNonEmptyString,
  at: IsoDateTime,
  reason: OrchestrationV2LoadPauseReason,
  containersPaused: Schema.Array(OrchestrationV2LoadPausedContainer),
});
export type OrchestrationV2LoadPauseCause = typeof OrchestrationV2LoadPauseCause.Type;

export const OrchestrationV2BudgetPauseCause = Schema.Struct({
  type: Schema.Literal("budget"),
  id: TrimmedNonEmptyString,
  at: IsoDateTime,
  stoppedAtDueDate: Schema.optional(Schema.Literal(true)),
  isUsedUpToo: Schema.optional(Schema.Literal(true)),
});
export type OrchestrationV2BudgetPauseCause = typeof OrchestrationV2BudgetPauseCause.Type;

export interface BudgetStopReason {
  readonly isUsedUp: boolean;
  readonly isPastDue: boolean;
}

export const budgetStopReasonOf = ({
  stoppedAtDueDate,
  isUsedUpToo,
}: Pick<
  OrchestrationV2BudgetPauseCause,
  "stoppedAtDueDate" | "isUsedUpToo"
>): BudgetStopReason => ({
  isUsedUp: stoppedAtDueDate !== true || isUsedUpToo === true,
  isPastDue: stoppedAtDueDate === true,
});

export const budgetPauseCauseOf = (
  { id, at }: Pick<OrchestrationV2BudgetPauseCause, "id" | "at">,
  { isUsedUp, isPastDue }: BudgetStopReason,
): OrchestrationV2BudgetPauseCause => ({
  type: "budget",
  id,
  at,
  ...(isPastDue && { stoppedAtDueDate: true }),
  ...(isPastDue && isUsedUp && { isUsedUpToo: true }),
});

const threadPauseCauses = [OrchestrationV2LoadPauseCause, OrchestrationV2BudgetPauseCause] as const;
export const OrchestrationV2ThreadPauseCause = Schema.Union(threadPauseCauses);
export type OrchestrationV2ThreadPauseCause = typeof OrchestrationV2ThreadPauseCause.Type;

export const OrchestrationV2ThreadPause = Schema.Struct({
  cutRunId: Schema.NullOr(RunId),
  cutOnlyBackgroundWork: Schema.optional(Schema.Literal(true)),
  staysHeldRunIds: Schema.optional(Schema.Array(RunId)),
  causes: ForwardCompatibleUnionArray(threadPauseCauses, "type"),
});
export type OrchestrationV2ThreadPause = typeof OrchestrationV2ThreadPause.Type;

export const OrchestrationV2PauseContinuation = Schema.Struct({
  resumesBudget: Schema.optional(Schema.Literal(true)),
  afterRunId: RunId,
  cutRunId: RunId,
  cutOnlyBackgroundWork: OrchestrationV2ThreadPause.fields.cutOnlyBackgroundWork,
  staysHeldRunIds: OrchestrationV2ThreadPause.fields.staysHeldRunIds,
});
export type OrchestrationV2PauseContinuation = typeof OrchestrationV2PauseContinuation.Type;

export const OrchestrationV2LegacyLoadPause = Schema.Struct({
  runId: RunId,
  episodeId: TrimmedNonEmptyString,
  pausedAt: IsoDateTime,
  reason: OrchestrationV2LoadPauseReason,
  containersPaused: Schema.Array(OrchestrationV2LoadPausedContainer),
});
export type OrchestrationV2LegacyLoadPause = typeof OrchestrationV2LegacyLoadPause.Type;

export const LOAD_PAUSE_INTERRUPT_REASON = "Paused: this machine is under load";
export const BUDGET_PAUSE_INTERRUPT_REASON = "Paused by a budget";

const pauseFromLegacyLoadPause = ({
  runId,
  episodeId,
  pausedAt,
  ...load
}: OrchestrationV2LegacyLoadPause): OrchestrationV2ThreadPause => ({
  cutRunId: runId,
  causes: [{ type: "load", id: episodeId, at: pausedAt, ...load }],
});

type MaybePaused = {
  readonly pause?: OrchestrationV2ThreadPause | null | undefined;
  readonly loadPause?: OrchestrationV2LegacyLoadPause | null | undefined;
};

export const pauseOf = ({ pause, loadPause }: MaybePaused): OrchestrationV2ThreadPause | null => {
  if (pause === undefined && loadPause != null) return pauseFromLegacyLoadPause(loadPause);
  return pause != null && pause.causes.length > 0 ? pause : null;
};

export const isPaused = (thread: MaybePaused): boolean => pauseOf(thread) !== null;

export const loadPauseCauseOf = (thread: MaybePaused): OrchestrationV2LoadPauseCause | undefined =>
  pauseOf(thread)?.causes.find((cause) => cause.type === "load");

export const isStoppedByBudget = (thread: MaybePaused): boolean =>
  pauseOf(thread)?.causes.some(({ type }) => type === "budget") === true;

export const pauseForThreadUnder = (
  parent: MaybePaused,
): OrchestrationV2ThreadPause | undefined => {
  const causes = pauseOf(parent)?.causes.filter(({ type }) => type === "budget") ?? [];
  return causes.length === 0 ? undefined : { cutRunId: null, causes };
};

const legacyLoadPauseFrom = (
  pause: OrchestrationV2ThreadPause | null | undefined,
): OrchestrationV2LegacyLoadPause | undefined => {
  const load = loadPauseCauseOf({ pause });
  if (load === undefined || pause?.cutRunId == null) return undefined;
  const { type: _type, id, at, ...rest } = load;
  return { runId: pause.cutRunId, episodeId: id, pausedAt: at, ...rest };
};

type StoredThread = {
  readonly pause?: OrchestrationV2ThreadPause | null;
  readonly loadPause?: OrchestrationV2LegacyLoadPause | null;
};

const ParsedJson = Schema.declare((_: unknown): _ is unknown => true);

export const withStoredLoadPause = <S extends Schema.Top>(schema: S) =>
  ParsedJson.pipe(
    Schema.decodeTo(schema, {
      decode: SchemaGetter.transform((stored: unknown): S["Encoded"] => {
        if (typeof stored !== "object" || stored === null || !("loadPause" in stored)) {
          return stored as S["Encoded"];
        }
        const { loadPause, ...thread } = stored as StoredThread;
        return (
          thread.pause !== undefined || loadPause == null
            ? thread
            : { ...thread, pause: pauseFromLegacyLoadPause(loadPause) }
        ) as S["Encoded"];
      }),
      encode: SchemaGetter.transform((thread: S["Encoded"]): unknown => {
        const loadPause = legacyLoadPauseFrom((thread as StoredThread).pause);
        return loadPause === undefined ? thread : { ...(thread as StoredThread), loadPause };
      }),
    }),
  );
