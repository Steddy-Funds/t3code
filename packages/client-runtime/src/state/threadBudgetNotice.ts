import type { ScopedThreadRef, ThreadBudgetNotice } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { type M, mSource, msg } from "gt-i18n";

import {
  formatBudgetUsd,
  stoppedAtDueWords,
  stoppedAtMoneyWords,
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
): ThreadBudgetNoticeLine {
  if (notice.kind === "stopped" && notice.above !== null) {
    const { title, environmentId, threadId } = notice.above;
    const words =
      notice.money === null && notice.due !== null
        ? resolve(msg`Stopped with ${{ thread: TITLE_PLACE }}, which is past due`)
        : resolve(msg`Stopped with ${{ thread: TITLE_PLACE }}, which is out of budget`);
    const [before = "", after = ""] = words.split(TITLE_PLACE);
    return { before, link: { title, thread: { environmentId, threadId } }, after };
  }
  return { before: ownNoticeWords(notice, at, format, resolve), link: null, after: "" };
}

export function threadBudgetNoticeText(line: ThreadBudgetNoticeLine): string {
  return `${line.before}${line.link?.title ?? ""}${line.after}`;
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
    if (money === null) return stoppedAtDueWords(time, resolve);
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
