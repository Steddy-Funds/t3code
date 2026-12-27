import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  AuthSessionId,
  EnvironmentId,
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

const Usd = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const UsdLimit = Schema.Finite.check(Schema.isGreaterThan(0));
const UsdLimitToSet = UsdLimit.check(Schema.isLessThanOrEqualTo(1_000_000_000));
const Percent = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Time = Schema.DateTimeUtcFromString;

export const ThreadBudgetId = TrimmedNonEmptyString.pipe(Schema.brand("ThreadBudgetId"));
export type ThreadBudgetId = typeof ThreadBudgetId.Type;

export const ThreadBudgetStop = Schema.Struct({
  usd: Schema.optionalKey(UsdLimit),
  at: Schema.optionalKey(Time),
});
export type ThreadBudgetStop = typeof ThreadBudgetStop.Type;

export const ThreadBudgetWarnedPercent = Schema.Struct({ usd: Percent, due: Percent });
export type ThreadBudgetWarnedPercent = typeof ThreadBudgetWarnedPercent.Type;

const ThreadBudgetAlert = Schema.Struct({
  key: TrimmedNonEmptyString,
  at: Time,
  mailbox: Schema.optionalKey(EnvironmentId),
});

export const ThreadBudgetAlerts = Schema.Struct({
  over: Schema.optionalKey(ThreadBudgetAlert),
  late: Schema.optionalKey(ThreadBudgetAlert),
  stopped: Schema.optionalKey(ThreadBudgetAlert),
});
export type ThreadBudgetAlerts = typeof ThreadBudgetAlerts.Type;

export const ThreadBudgetLinkedMachine = Schema.Struct({
  environmentId: EnvironmentId,
  usedUsd: Usd,
});
export type ThreadBudgetLinkedMachine = typeof ThreadBudgetLinkedMachine.Type;

export const ThreadBudget = Schema.Struct({
  id: ThreadBudgetId,
  startedAt: Time,
  dueFrom: Schema.optional(Time),
  changedAt: Time,
  offsetUsd: Schema.Finite,
  usd: Schema.NullOr(UsdLimit),
  dueAt: Schema.NullOr(Time),
  hard: Schema.Boolean,
  wentOnTo: ThreadBudgetStop,
  goOnTo: ForwardCompatibleOptional(ThreadBudgetStop),
  usedUsd: Usd,
  warnedPercent: ThreadBudgetWarnedPercent,
  linked: ForwardCompatibleArray(ThreadBudgetLinkedMachine),
  alerts: ForwardCompatibleOptional(ThreadBudgetAlerts),
}).check(
  Schema.makeFilter(
    (budget) =>
      budget.usd !== null || budget.dueAt !== null || "A budget has an amount, a due date or both.",
  ),
);
export type ThreadBudget = typeof ThreadBudget.Type;

export const ThreadBudgetAbove = Schema.Struct({
  id: ThreadBudgetId,
  from: Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId }),
  title: Schema.NullOr(Schema.String),
  startedAt: Time,
  stopUsd: Schema.NullOr(Usd),
  dueAt: Schema.NullOr(Time),
  via: Schema.optionalKey(Schema.Array(EnvironmentId)),
  changedAt: Schema.optionalKey(Time),
  revision: NonNegativeInt,
  linkSessionId: AuthSessionId,
});
export type ThreadBudgetAbove = typeof ThreadBudgetAbove.Type;

export const ThreadManagedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ThreadManagedFrom = typeof ThreadManagedFrom.Type;

export const ThreadBudgetFields = {
  budget: Schema.optional(ForwardCompatibleNullable(ThreadBudget)),
  budgetsAbove: Schema.optional(ForwardCompatibleArray(ThreadBudgetAbove)),
};

export const ThreadBudgetSettings = Schema.Struct({
  overPercent: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(25))),
  warnEveryPercent: PositiveInt.pipe(Schema.withDecodingDefault(Effect.succeed(5))),
  tellUserOverPercent: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(10))),
  tellUserLatePercent: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(5))),
});
export type ThreadBudgetSettings = typeof ThreadBudgetSettings.Type;

export const ThreadBudgetSettingsPatch = Schema.Struct({
  overPercent: Schema.optionalKey(NonNegativeInt),
  warnEveryPercent: Schema.optionalKey(PositiveInt),
  tellUserOverPercent: Schema.optionalKey(NonNegativeInt),
  tellUserLatePercent: Schema.optionalKey(NonNegativeInt),
});
export type ThreadBudgetSettingsPatch = typeof ThreadBudgetSettingsPatch.Type;

export const ThreadBudgetSetInput = Schema.Struct({
  threadId: ThreadId,
  usd: Schema.optionalKey(Schema.NullOr(UsdLimitToSet)),
  dueAt: Schema.optionalKey(Schema.NullOr(Time)),
  hard: Schema.optionalKey(Schema.Boolean),
});
export type ThreadBudgetSetInput = typeof ThreadBudgetSetInput.Type;

export const ThreadBudgetClearInput = Schema.Struct({ threadId: ThreadId });
export type ThreadBudgetClearInput = typeof ThreadBudgetClearInput.Type;

export const ThreadBudgetGoOnInput = Schema.Struct({
  threadId: ThreadId,
  budgetId: ThreadBudgetId,
  to: Schema.Struct({ ...ThreadBudgetStop.fields, usd: Schema.optionalKey(UsdLimitToSet) }),
});
export type ThreadBudgetGoOnInput = typeof ThreadBudgetGoOnInput.Type;

export const ThreadBudgetReadInput = Schema.Struct({ threadId: ThreadId });
export type ThreadBudgetReadInput = typeof ThreadBudgetReadInput.Type;

export const ThreadBudgetAmounts = Schema.Struct({
  threadId: ThreadId,
  budgetId: ThreadBudgetId,
  usedUsd: Usd,
  usedIsPartial: Schema.Boolean,
  stopUsd: Schema.NullOr(Usd),
  stopAt: Schema.NullOr(Time),
});
export type ThreadBudgetAmounts = typeof ThreadBudgetAmounts.Type;

export const ThreadBudgetsSnapshot = Schema.Struct({
  readAt: Time,
  budgets: ForwardCompatibleArray(ThreadBudgetAmounts),
});
export type ThreadBudgetsSnapshot = typeof ThreadBudgetsSnapshot.Type;

export const ThreadBudgetReading = Schema.Struct({
  ...ThreadBudgetAmounts.fields,
  environmentId: EnvironmentId,
  title: Schema.String,
  startedAt: Time,
  usd: Schema.NullOr(UsdLimit),
  leftUsd: Schema.NullOr(Schema.Finite),
  dueAt: Schema.NullOr(Time),
  hard: Schema.Boolean,
  isStopped: Schema.Boolean,
});
export type ThreadBudgetReading = typeof ThreadBudgetReading.Type;

export const ThreadBudgetAgent = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  usedUsd: Usd,
  usd: Schema.NullOr(UsdLimit),
  dueAt: Schema.NullOr(Time),
  isStopped: Schema.Boolean,
  isSettled: Schema.Boolean,
});
export type ThreadBudgetAgent = typeof ThreadBudgetAgent.Type;

export const ThreadBudgetRest = Schema.Struct({ agents: NonNegativeInt, usedUsd: Usd });
export type ThreadBudgetRest = typeof ThreadBudgetRest.Type;

export const ThreadBudgetApp = Schema.Struct({
  label: Schema.String,
  usedUsd: Usd,
  calls: NonNegativeInt,
});
export type ThreadBudgetApp = typeof ThreadBudgetApp.Type;

export const ThreadBudgetUncounted = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type ThreadBudgetUncounted = typeof ThreadBudgetUncounted.Type;

export const ThreadBudgetRead = Schema.Struct({
  threadId: ThreadId,
  budget: Schema.NullOr(ThreadBudgetReading),
  nearestAbove: Schema.NullOr(ThreadBudgetReading),
  ownUsd: Usd,
  agents: ForwardCompatibleArray(ThreadBudgetAgent),
  rest: ThreadBudgetRest,
  apps: ForwardCompatibleArray(ThreadBudgetApp),
  unpricedModels: Schema.Array(Schema.String),
  uncounted: ForwardCompatibleArray(ThreadBudgetUncounted),
});
export type ThreadBudgetRead = typeof ThreadBudgetRead.Type;

export const ThreadBudgetErrorReason = Schema.Literals([
  "threadNotFound",
  "noBudget",
  "budgetChanged",
  "nothingToSet",
  "dueAfterManager",
  "notAllowed",
  "noRoomAbove",
  "machineTooOld",
  "notServed",
  "failed",
]);
export type ThreadBudgetErrorReason = typeof ThreadBudgetErrorReason.Type;

export const ThreadBudgetDueAbove = Schema.Struct({ title: Schema.String, dueAt: Time });
export type ThreadBudgetDueAbove = typeof ThreadBudgetDueAbove.Type;

export class ThreadBudgetError extends Schema.TaggedError<ThreadBudgetError>()(
  "ThreadBudgetError",
  {
    reason: ForwardCompatibleOptional(ThreadBudgetErrorReason),
    detail: TrimmedNonEmptyString,
    dueAbove: Schema.optional(ThreadBudgetDueAbove),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
