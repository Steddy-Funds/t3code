import type { ThreadBudget, ThreadBudgetNotice } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { BudgetStanding } from "./budgetPolicy.ts";

export const usdText = (usd: number) =>
  `$${usd.toLocaleString("en-US", {
    minimumFractionDigits: Number.isInteger(usd) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;

export const timeText = (at: DateTime.Utc) =>
  `${DateTime.formatIso(at).slice(0, 16).replace("T", " ")} UTC`;

export const lengthText = (ms: number) => {
  const minutes = Math.max(1, Math.round(Math.abs(ms) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [days && `${days}d`, hours && `${hours}h`, days === 0 && rest && `${rest}m`]
    .filter(Boolean)
    .join(" ");
};

const dueText = (dueAt: DateTime.Utc, now: DateTime.Utc) => {
  const leftMs = dueAt.epochMilliseconds - now.epochMilliseconds;
  return leftMs > 0
    ? `due ${timeText(dueAt)}, ${lengthText(leftMs)} left`
    : `was due ${timeText(dueAt)}, ${lengthText(leftMs)} late`;
};

type Money = NonNullable<ThreadBudgetNotice["money"]>;
type Due = NonNullable<ThreadBudgetNotice["due"]>;

export const moneyOf = ({ usd }: Pick<ThreadBudget, "usd">, standing: BudgetStanding) =>
  usd === null || standing.stopUsd === null
    ? null
    : ({ usedUsd: standing.usedUsd, usd, stopUsd: standing.stopUsd } satisfies Money);

export const dueNoticeOf = (dueAt: DateTime.Utc | null, standing: BudgetStanding) =>
  dueAt === null ? null : ({ dueAt, stopAt: standing.stopAt } satisfies Due);

const moneySentence = ({ usedUsd, usd, stopUsd }: Money, above: string | null = null) =>
  above === null
    ? `${usdText(usedUsd)} of this thread's ${usdText(usd)} budget is used. The thread and all agents under it stop at ${usdText(stopUsd)}.`
    : `${usdText(usedUsd)} of the ${usdText(usd)} budget of "${above}", which this thread works under, is used. All of it stops at ${usdText(stopUsd)}, this thread too.`;

const dueSentence = ({ dueAt, stopAt }: Due, now: DateTime.Utc) =>
  `This thread is ${dueText(dueAt, now)}.${stopAt === null ? "" : ` The thread and all agents under it stop at ${timeText(stopAt)}.`}`;

export const warningText = (
  { money, due }: { readonly money: Money | null; readonly due: Due | null },
  now: DateTime.Utc,
) =>
  [
    ...(money === null ? [] : [moneySentence(money)]),
    ...(due === null ? [] : [dueSentence(due, now)]),
    "Bring the work to a point where it can stop: finish what is nearly done, start nothing large, and say what is left.",
  ].join(" ");

export const warningSummary = (
  { money, due }: { readonly money: Money | null; readonly due: Due | null },
  now: DateTime.Utc,
) =>
  [
    ...(money === null ? [] : [`${usdText(money.usedUsd)} of ${usdText(money.usd)} used`]),
    ...(due === null ? [] : [dueText(due.dueAt, now)]),
  ].join(", ");

export const stopLine = (
  { money, due }: { readonly money: Money | null; readonly due: Due | null },
  above: { readonly title: string } | null,
) => {
  const reason = [
    ...(money === null ? [] : [`${usdText(money.usedUsd)} of ${usdText(money.usd)} is used`]),
    ...(due === null ? [] : [`it was due ${timeText(due.stopAt ?? due.dueAt)}`]),
  ].join(" and ");
  return above === null ? `Stopped: ${reason}.` : `Stopped with "${above.title}": ${reason}.`;
};

export const turnLine = (
  input: {
    readonly money: Money | null;
    readonly moneyAbove: string | null;
    readonly due: Due | null;
  },
  now: DateTime.Utc,
) => {
  const { money, moneyAbove, due } = input;
  const parts = [
    ...(due === null ? [] : [dueSentence(due, now)]),
    ...(money === null ? [] : [moneySentence(money, moneyAbove)]),
  ];
  return parts.length === 0 ? "" : `[T3 Code] ${parts.join(" ")}`;
};

export const lateAgentText = (input: {
  readonly title: string;
  readonly threadId: string;
  readonly dueAt: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly usedUsd: number;
  readonly isSecond: boolean;
  readonly lastWords: string | null;
}) => {
  const { title, threadId, dueAt, now, usedUsd, isSecond, lastWords } = input;
  const lateMs = now.epochMilliseconds - dueAt.epochMilliseconds;
  const late = lateMs < 60_000 ? "is due now" : `is ${lengthText(lateMs)} late`;
  return [
    `Your agent "${title}" (thread ${threadId}) ${isSecond ? "is still working and " : ""}${late}. It was due ${timeText(dueAt)} and has used ${usdText(usedUsd)}. It goes on working meanwhile.`,
    ...(lastWords === null ? [] : [`It last said: ${lastWords}`]),
    "What went wrong in the plan: could the rest run side by side, was the piece too big, does it wait on something? Then decide: give it a new due date up to your own, start more agents, make the piece smaller, or stop it.",
    ...(isSecond ? ["You won't be told about this date again."] : []),
  ].join("\n");
};

export const changedText = (
  budget: Pick<ThreadBudget, "usd" | "dueAt" | "hard"> | null,
  who: "The user" | "The agent above you" | "T3 Code",
) => {
  if (budget === null) return `${who} took this thread's budget off.`;
  const { usd, dueAt, hard } = budget;
  const figures = [
    ...(usd === null ? [] : [usdText(usd)]),
    ...(dueAt === null ? [] : [`due ${timeText(dueAt)}`]),
  ].join(", ");
  return `${who} changed this thread's budget. It is now ${figures}${hard ? ", and the thread stops there" : ""}.`;
};
