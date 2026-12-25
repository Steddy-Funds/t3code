import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ThreadBudgetAbove, ThreadBudgetId } from "./threadBudget.ts";

export const PEER_LINK_BUDGET_LINES_ROUTE = "/api/links/budgets";

export const MAX_BUDGET_LINES = 1_000;
export const MAX_BUDGET_LINE_THREADS = 10_000;

const { id, from, title, startedAt, stopUsd, dueAt } = ThreadBudgetAbove.fields;

export const ThreadBudgetLine = Schema.Struct({
  id,
  from,
  title,
  startedAt,
  stopUsd,
  dueAt,
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_BUDGET_LINE_THREADS)),
});
export type ThreadBudgetLine = typeof ThreadBudgetLine.Type;

export const ThreadBudgetLinesInput = Schema.Struct({
  revision: NonNegativeInt,
  lines: Schema.Array(ThreadBudgetLine).check(Schema.isMaxLength(MAX_BUDGET_LINES)),
});
export type ThreadBudgetLinesInput = typeof ThreadBudgetLinesInput.Type;

export const ThreadBudgetLateThread = Schema.Struct({
  managerThreadId: ThreadId,
  key: TrimmedNonEmptyString,
  text: Schema.String,
  summary: Schema.String,
});
export type ThreadBudgetLateThread = typeof ThreadBudgetLateThread.Type;

export const ThreadBudgetLinesResult = Schema.Struct({
  revision: NonNegativeInt,
  isTaken: Schema.Boolean,
  refusedThreadIds: Schema.Array(ThreadId),
  used: ForwardCompatibleArray(
    Schema.Struct({
      id: ThreadBudgetId,
      usedUsd: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  late: ForwardCompatibleArray(ThreadBudgetLateThread),
  nextDueAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type ThreadBudgetLinesResult = typeof ThreadBudgetLinesResult.Type;
