import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import { ThreadBudgetId } from "./threadBudget.ts";

const Usd = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const Amount = Schema.Finite.check(Schema.isGreaterThan(0));
const Time = Schema.DateTimeUtcFromString;

const ThreadBudgetNoticeMoney = Schema.Struct({
  usedUsd: Usd,
  usd: Amount,
  stopUsd: Usd,
});

const ThreadBudgetNoticeDue = Schema.Struct({
  dueAt: Time,
  stopAt: Schema.NullOr(Time),
});

export const ThreadBudgetWarnedNotice = Schema.Struct({
  kind: Schema.Literal("warned"),
  budgetId: ThreadBudgetId,
  money: Schema.NullOr(ThreadBudgetNoticeMoney),
  due: Schema.NullOr(ThreadBudgetNoticeDue),
});
export type ThreadBudgetWarnedNotice = typeof ThreadBudgetWarnedNotice.Type;

export const ThreadBudgetStoppedNotice = Schema.Struct({
  kind: Schema.Literal("stopped"),
  budgetId: ThreadBudgetId,
  money: Schema.NullOr(ThreadBudgetNoticeMoney),
  due: Schema.NullOr(ThreadBudgetNoticeDue),
  above: Schema.NullOr(
    Schema.Struct({
      environmentId: EnvironmentId,
      threadId: ThreadId,
      title: Schema.String,
    }),
  ),
});
export type ThreadBudgetStoppedNotice = typeof ThreadBudgetStoppedNotice.Type;

export const ThreadBudgetNotice = Schema.Union([
  ThreadBudgetWarnedNotice,
  ThreadBudgetStoppedNotice,
]);
export type ThreadBudgetNotice = typeof ThreadBudgetNotice.Type;
