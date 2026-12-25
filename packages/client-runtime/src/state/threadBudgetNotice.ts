import type {
  EnvironmentId,
  ScopedThreadRef,
  ThreadBudgetNotice,
  ThreadBudgetStoppedNotice,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { type M, mSource, msg } from "gt-i18n";

import {
  budgetAlertWords,
  formatBudgetUsd,
  stoppedAtDueWords,
  stoppedAtMoneyWords,
  stoppedWithWords,
  timeLeftWords,
  usedWords,
} from "./threadBudget.ts";

const TITLE_PLACE = "\uFFFC";

export function threadBudgetNoticeOf(
  item:
    | { readonly type: string; readonly budget?: ThreadBudgetNotice | undefined }
    | null
    | undefined,
): ThreadBudgetNotice | null {
  return item?.type === "system_notice" || item?.type === "notification"
    ? (item.budget ?? null)
    : null;
}

export interface ThreadBudgetNoticeLine {
  readonly before: string;
  readonly link: { readonly title: string; readonly thread: ScopedThreadRef } | null;
  readonly after: string;
}

export function threadBudgetNoticeLine(
  notice: ThreadBudgetNotice,
  at: DateTime.Utc,
  format: (iso: string) => string,
  resolve: M = mSource,
  machineOf?: (environmentId: EnvironmentId) => string | null,
): ThreadBudgetNoticeLine {
  if (notice.kind === "stopped" && notice.above !== null) {
    const { title, environmentId, threadId } = notice.above;
    const machine = machineOf?.(environmentId) ?? null;
    const name = title === "" ? machine : title;
    if (name === null) {
      const before = resolve(msg("Stopped by a budget on another machine"));
      return { before, link: null, after: "" };
    }
    const words = stoppedAboveWords(notice, name === title, resolve);
    const canOpen = machineOf === undefined || machine !== null;
    return lineWithLink(words, name, canOpen ? { environmentId, threadId } : null);
  }
  return { before: ownNoticeWords(notice, at, format, resolve), link: null, after: "" };
}

const lineWithLink = (
  words: string,
  title: string,
  thread: ScopedThreadRef | null,
): ThreadBudgetNoticeLine => {
  if (thread === null) {
    return { before: words.replace(TITLE_PLACE, () => title), link: null, after: "" };
  }
  const [before = "", after = ""] = words.split(TITLE_PLACE);
  return { before, link: { title, thread }, after };
};

export const stoppedWithLine = (
  title: string | null,
  thread: ScopedThreadRef | null,
  resolve: M = mSource,
): ThreadBudgetNoticeLine =>
  title === null
    ? { before: stoppedWithWords(null, resolve), link: null, after: "" }
    : lineWithLink(stoppedWithWords(TITLE_PLACE, resolve), title, thread);

export const dueAfterAboveLine = (
  title: string,
  thread: ScopedThreadRef | null,
  time: string,
  resolve: M = mSource,
): ThreadBudgetNoticeLine =>
  lineWithLink(
    resolve(msg`${{ thread: TITLE_PLACE }} is due ${{ time }}. This can't be later.`),
    title,
    thread,
  );

export function threadBudgetNoticeText(line: ThreadBudgetNoticeLine): string {
  return `${line.before}${line.link?.title ?? ""}${line.after}`;
}

function stoppedAboveWords(
  { money, due }: ThreadBudgetStoppedNotice,
  hasTitle: boolean,
  resolve: M,
): string {
  if (!hasTitle) return resolve(msg`Stopped by a budget on ${{ machine: TITLE_PLACE }}`);
  if (money !== null)
    return resolve(msg`Stopped with ${{ thread: TITLE_PLACE }}, which is out of budget`);
  return due === null
    ? resolve(msg`Stopped by the budget of ${{ thread: TITLE_PLACE }}`)
    : resolve(msg`Stopped with ${{ thread: TITLE_PLACE }}, which is past due`);
}

function ownNoticeWords(
  notice: ThreadBudgetNotice,
  at: DateTime.Utc,
  format: (iso: string) => string,
  resolve: M,
): string {
  const money =
    notice.money === null
      ? null
      : { usedUsd: notice.money.usedUsd, isPartial: false, limitUsd: notice.money.usd };
  const used = money === null ? "" : usedWords(money);
  const limit = money === null ? "" : formatBudgetUsd(money.limitUsd);
  const time = notice.due === null ? "" : format(DateTime.formatIso(notice.due.dueAt));
  if (notice.kind === "stopped") {
    if (money === null)
      return notice.due === null
        ? budgetAlertWords("stopped", resolve)
        : stoppedAtDueWords(time, resolve);
    return notice.due === null
      ? stoppedAtMoneyWords(money, resolve)
      : resolve(
          msg`Stopped past its due date, ${{ time }}, with ${{ used }} spent of its ${{ limit }} budget`,
        );
  }
  const timeLeft =
    notice.due === null
      ? ""
      : timeLeftWords(
          DateTime.toEpochMillis(notice.due.dueAt) - DateTime.toEpochMillis(at),
          resolve,
        );
  if (money === null) return resolve(msg`Agent warned: ${{ timeLeft }}, due ${{ time }}`);
  return notice.due === null
    ? resolve(msg`Agent warned: ${{ used }} of ${{ limit }} spent`)
    : resolve(msg`Agent warned: ${{ used }} of ${{ limit }} spent, ${{ timeLeft }}`);
}
