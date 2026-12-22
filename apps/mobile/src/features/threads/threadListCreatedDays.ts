import { msg, mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dayFormatters = new Map<boolean, Intl.DateTimeFormat>();

function dayIndex(date: Date): number {
  return Math.round(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / (24 * 60 * 60 * 1000),
  );
}

/** A created-date row's label: the time of day; its day heading carries the date. */
export function formatCreatedTime(isoDate: string): string {
  const ms = Date.parse(isoDate);
  return Number.isNaN(ms) ? "" : timeFormatter.format(ms);
}

/** A day heading: Today, Yesterday, then the weekday and date (the year only when it differs). */
export function formatDayHeading(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = mSource,
): string {
  const ms = Date.parse(isoDate);
  if (Number.isNaN(ms)) return "";
  const date = new Date(ms);
  const now = new Date(Number.isNaN(nowMs) ? Date.now() : nowMs);
  const dayDiff = dayIndex(now) - dayIndex(date);
  if (dayDiff <= 0) return resolve(msg("Today"));
  if (dayDiff === 1) return resolve(msg("Yesterday"));
  const sameYear = date.getFullYear() === now.getFullYear();
  let formatter = dayFormatters.get(sameYear);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    });
    dayFormatters.set(sameYear, formatter);
  }
  return formatter.format(date);
}
