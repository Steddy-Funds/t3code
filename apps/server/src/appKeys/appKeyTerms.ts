import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import type { AppKeyRow } from "./appKeyRows.ts";
import type { ChildKeyTerms } from "./GatewayChildKeys.ts";

const LASTS = Duration.days(30);
const RENEWED_WITHIN = Duration.days(10);
const COUNTED_AFTER_ITS_END = Duration.days(1);
const STOPS_ALONE_AFTER = Duration.minutes(2);
export const ROUNDING_USD = 1e-6;

const lowest = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.min(a, b);

const capPastItsDate = (
  { sent, usedUsd, usedBeforeUsd }: Pick<AppKeyRow, "sent" | "usedUsd" | "usedBeforeUsd">,
  stopAt: DateTime.Utc,
  capUsd: number | null,
) => {
  const usedThereUsd = Math.max(0, usedUsd - usedBeforeUsd);
  const isShut =
    sent !== null &&
    sent.capUsd !== null &&
    sent.capUsd <= usedThereUsd &&
    DateTime.isGreaterThan(sent.expiresAt, DateTime.addDuration(stopAt, STOPS_ALONE_AFTER));
  return isShut ? lowest(capUsd, usedUsd - ROUNDING_USD) : 0;
};

export const termsOf = (
  row: Pick<
    AppKeyRow,
    "ownCapUsd" | "budgetCapUsd" | "stopAt" | "usedUsd" | "usedBeforeUsd" | "sent" | "isThreadOver"
  >,
  now: DateTime.Utc,
): ChildKeyTerms => {
  const ended = row.isThreadOver;
  const isPastItsDate = row.stopAt !== null && DateTime.isLessThanOrEqualTo(row.stopAt, now);
  const stopsAlone =
    ended || isPastItsDate || row.stopAt === null
      ? null
      : DateTime.addDuration(row.stopAt, STOPS_ALONE_AFTER);
  const soonest = DateTime.addDuration(now, ended ? COUNTED_AFTER_ITS_END : RENEWED_WITHIN);
  const isKept =
    row.sent !== null &&
    ((ended && row.sent.ended) || DateTime.isGreaterThan(row.sent.expiresAt, soonest));
  const lasting = isKept ? row.sent!.expiresAt : DateTime.addDuration(now, LASTS);
  const amountUsd = lowest(row.ownCapUsd, row.budgetCapUsd);
  const capUsd =
    row.stopAt !== null && isPastItsDate ? capPastItsDate(row, row.stopAt, amountUsd) : amountUsd;
  return {
    capUsd: capUsd === null ? null : Math.max(0, capUsd - row.usedBeforeUsd),
    expiresAt: stopsAlone === null ? lasting : DateTime.min(lasting, stopsAlone),
    ended,
  };
};

export const isSent = (sent: ChildKeyTerms | null, terms: ChildKeyTerms) =>
  sent !== null &&
  sent.capUsd === terms.capUsd &&
  sent.ended === terms.ended &&
  DateTime.Equivalence(sent.expiresAt, terms.expiresAt);
