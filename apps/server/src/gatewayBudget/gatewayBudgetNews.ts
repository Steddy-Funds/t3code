import type { RunId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type {
  GatewayBudgetEvent,
  GatewayBudgetProvider,
  GatewayBudgetsOn,
} from "./GatewayBudgetApi.ts";

const HOUR_MS = 60 * 60 * 1000;
const FREE_RESET_EXPIRES_SOON_MS = 24 * HOUR_MS;
const MAX_QUOTED_LENGTH = 160;
const LEFT_STOPPED = "left-stopped:";

export interface BudgetNews {
  readonly id: string;
  readonly onlyAfter?: string;
  readonly atMs: number;
  readonly summary: string;
  readonly text: string;
}

const shownTime = (time: DateTime.Utc) => `${DateTime.formatIso(time).slice(0, 16)}Z`;

const shownDollars = (usd: number) =>
  `$${Math.abs(usd) < 100 ? Number(usd.toFixed(2)) : Math.round(usd)}`;

const quoted = (text: string) =>
  text
    .replace(/[\w.%+'-]+@[\w.-]+/g, "[email]")
    .replace(/\bsk-[\w-]{8,}/g, "[key]")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ")
    .trim()
    .slice(0, MAX_QUOTED_LENGTH);

const inWords = (sentences: ReadonlyArray<string | false | null>) =>
  [...sentences.filter(Boolean), "`t3_gateway_budget` has the rest."].join(" ");

const freeResetsExpiringSoon = (provider: GatewayBudgetProvider, nowMs: number) =>
  provider.logins
    .flatMap(({ login, index, enabled, free_resets, free_reset_expires_at: expiresAt }) => {
      if (!enabled || !free_resets || expiresAt === null) return [];
      const leftMs = expiresAt.epochMilliseconds - nowMs;
      return leftMs > 0 && leftMs <= FREE_RESET_EXPIRES_SOON_MS
        ? [`${quoted(login)} (login ${quoted(index)}) at ${shownTime(expiresAt)}`]
        : [];
    })
    .join(", ");

const closedBecause: ReadonlyMap<string, string> = new Map([
  ["used", "They are used up."],
  ["swarm_back", "The swarm is back and uses them itself."],
  ["stale", "The gateway couldn't read what the logins have left."],
]);

const spareNews = (provider: GatewayBudgetProvider, nowMs: number): ReadonlyArray<BudgetNews> => {
  const { spare } = provider;
  if (!spare?.since) return [];
  const name = quoted(provider.provider);
  const spell = `${provider.provider}:${DateTime.formatIso(spare.since)}`;
  const openId = `spare-open:${spell}`;
  if (!spare.open) {
    if (spare.last_closed_at === null) return [];
    return [
      {
        id: `spare-closed:${spell}`,
        onlyAfter: openId,
        atMs: spare.last_closed_at.epochMilliseconds,
        summary: `Spare tokens closed: ${name}`,
        text: inWords([
          `SPARE CLOSED: ${name} has no spare tokens since ${shownTime(spare.last_closed_at)}.`,
          closedBecause.get(spare.closed_reason ?? "") ?? null,
        ]),
      },
    ];
  }
  const closedWithinTheHour =
    spare.last_closed_at !== null && nowMs - spare.last_closed_at.epochMilliseconds < HOUR_MS;
  if (spare.usd_now === null || closedWithinTheHour) return [];
  const resets = freeResetsExpiringSoon(provider, nowMs);
  return [
    {
      id: openId,
      atMs: spare.since.epochMilliseconds,
      summary: `Spare tokens open: ${name}`,
      text: inWords([
        `SPARE OPEN: ${name} has ${shownDollars(spare.usd_now)} of spare tokens now, open since ${shownTime(spare.since)}.`,
        spare.usd_expected !== null &&
          spare.expected_until !== null &&
          `About ${shownDollars(spare.usd_expected)} is expected by ${shownTime(spare.expected_until)}.`,
        resets !== "" && `Free resets that expire within a day: ${resets}.`,
      ]),
    },
  ];
};

const lowPotNews = (provider: GatewayBudgetProvider): ReadonlyArray<BudgetNews> => {
  const { pot, pace_usd_per_hour: pace } = provider;
  if (!pot?.low_since) return [];
  const name = quoted(provider.provider);
  return [
    {
      id: `pot-low:${provider.provider}:${DateTime.formatIso(pot.low_since)}`,
      atMs: pot.low_since.epochMilliseconds,
      summary: `Budget low: ${name}`,
      text: inWords([
        `POT LOW: the limited keys have ${shownDollars(pot.usd)} left on ${name}, low since ${shownTime(pot.low_since)}.`,
        pace !== null && `It fills at ${shownDollars(pace)} an hour.`,
        pot.opens_at !== null &&
          `They are refused now, and it opens again at ${shownTime(pot.opens_at)}.`,
      ]),
    },
  ];
};

const failedCheckNews = (provider: GatewayBudgetProvider): ReadonlyArray<BudgetNews> => {
  const { error_check: check } = provider;
  if (!check?.failing_since) return [];
  const name = quoted(provider.provider);
  return [
    {
      id: `check-failed:${provider.provider}:${DateTime.formatIso(check.failing_since)}`,
      atMs: check.failing_since.epochMilliseconds,
      summary: `Needs you: error check failed for ${name}`,
      text: inWords([
        `NEEDS YOU: the gateway's error check for ${name} fails since ${shownTime(check.failing_since)}.`,
        `${check.good} of ${check.blocks} blocks are good, and it needs ${check.needed}.`,
        "What it counts may not match what the logins really use.",
      ]),
    },
  ];
};

const detailOf = (event: GatewayBudgetEvent, name: string) => {
  const value = event.detail?.[name];
  return typeof value === "string" || typeof value === "number" ? value : null;
};

const redemptionEnds: ReadonlyMap<string, string> = new Map([
  ["attempted", "was tried. How it ended isn't known yet"],
  ["worked", "worked"],
  ["failed", "failed"],
  ["unknown", "was tried, and the gateway can't tell how it ended"],
]);

const redemptionNews = (events: ReadonlyArray<GatewayBudgetEvent>): ReadonlyArray<BudgetNews> => {
  const redemptions = events.filter(({ kind }) => kind === "redemption");
  const ended = new Set(
    redemptions.flatMap((event) =>
      event.reason === "attempted" ? [] : [detailOf(event, "attempt")],
    ),
  );
  return redemptions.flatMap((event) => {
    const end = redemptionEnds.get(event.reason ?? "");
    const attempt = detailOf(event, "attempt");
    const isOver = event.reason === "attempted" && attempt !== null && ended.has(attempt);
    if (end === undefined || isOver) return [];
    const login = detailOf(event, "login");
    const index = detailOf(event, "index");
    return [
      {
        id: `event:${event.id}`,
        atMs: event.at.epochMilliseconds,
        summary: `Needs you: a free reset ${event.reason === "attempted" ? "was tried" : `ended: ${event.reason}`}`,
        text: inWords([
          `NEEDS YOU: redeeming a free reset${event.provider === null ? "" : ` on ${quoted(event.provider)}`}${login === null ? "" : ` for ${quoted(String(login))}`}${index === null ? "" : ` (login ${quoted(String(index))})`} ${end}, at ${shownTime(event.at)}.`,
        ]),
      },
    ];
  });
};

const hourOf = (event: GatewayBudgetEvent) => Math.floor(event.at.epochMilliseconds / HOUR_MS);

const byKeyAndHour = (events: ReadonlyArray<GatewayBudgetEvent>, kind: string) => {
  const groups = new Map<string, Array<GatewayBudgetEvent>>();
  for (const event of events) {
    if (event.kind !== kind) continue;
    const hour = DateTime.formatIso(DateTime.makeUnsafe(hourOf(event) * HOUR_MS));
    const id = `${kind}:${event.key ?? ""}:${hour}`;
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [event]);
    else group.push(event);
  }
  return [...groups].flatMap(([id, group]) => {
    const [first] = group;
    const last = group.at(-1);
    if (first === undefined || last === undefined) return [];
    const count = group.reduce((sum, event) => {
      const merged = detailOf(event, "count");
      return sum + (typeof merged === "number" && merged >= 1 ? merged : 1);
    }, 0);
    const reasons = [...new Set(group.flatMap(({ reason }) => (reason ? [quoted(reason)] : [])))];
    return [{ id, key: quoted(first.key ?? ""), group, first, last, count, reasons }];
  });
};

const times = (count: number) => (count === 1 ? "once" : `${count} times`);

const refusedKeyNews = (events: ReadonlyArray<GatewayBudgetEvent>): ReadonlyArray<BudgetNews> =>
  byKeyAndHour(events, "guaranteed_refused").map(({ id, key, group, first, count, reasons }) => {
    const providers = [
      ...new Set(group.flatMap(({ provider }) => (provider ? [quoted(provider)] : []))),
    ];
    return {
      id,
      atMs: first.at.epochMilliseconds,
      summary: `Needs you: guaranteed key ${key} was refused`,
      text: inWords([
        `NEEDS YOU: the key ${key} has a guarantee and was refused ${times(count)} since ${shownTime(first.at)}${providers.length === 0 ? "" : ` on ${providers.join(", ")}`}${reasons.length === 0 ? "" : ` (${reasons.join(", ")})`}.`,
        "Each clock hour sends one message about it at most.",
      ]),
    };
  });

const refusedChangeNews = (events: ReadonlyArray<GatewayBudgetEvent>): ReadonlyArray<BudgetNews> =>
  byKeyAndHour(events, "change_refused").map(({ id, key, first, last, count, reasons }) => {
    const thread = detailOf(last, "thread");
    const explanation = detailOf(last, "message");
    return {
      id,
      atMs: first.at.epochMilliseconds,
      summary: "Needs you: a budget change was refused",
      text: inWords([
        `NEEDS YOU: the gateway refused a budget change${key === "" ? "" : ` for ${key}`} ${times(count)} since ${shownTime(first.at)}${reasons.length === 0 ? "" : ` (${reasons.join(", ")})`}.`,
        thread !== null && `Last asked by "${quoted(String(thread))}".`,
        explanation !== null && `The gateway said: "${quoted(String(explanation))}"`,
        "Each clock hour sends one message about it at most.",
      ]),
    };
  });

export interface LeftStoppedThread {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly title: string;
  readonly stoppedAt: DateTime.Utc;
}

const stopOf = ({ threadId, stoppedAt }: LeftStoppedThread) =>
  `${threadId}, stopped ${shownTime(stoppedAt)}`;

export const isToldIn = (texts: ReadonlyArray<string>, thread: LeftStoppedThread) =>
  texts.some((text) => text.includes(stopOf(thread)));

export const leftStoppedNews = (
  managingThreadId: ThreadId,
  threads: ReadonlyArray<LeftStoppedThread>,
): ReadonlyArray<BudgetNews> => {
  const ordered = threads.toSorted(
    (left, right) =>
      left.stoppedAt.epochMilliseconds - right.stoppedAt.epochMilliseconds ||
      left.runId.localeCompare(right.runId),
  );
  const last = ordered.at(-1);
  if (last === undefined) return [];
  const count = ordered.length === 1 ? "1 thread" : `${ordered.length} threads`;
  return [
    {
      id: `${LEFT_STOPPED}${managingThreadId}:${last.runId}`,
      atMs: last.stoppedAt.epochMilliseconds,
      summary: `Left stopped by the budget: ${count}`,
      text: [
        `LEFT STOPPED: the gateway's budget stopped ${count} that T3 Code doesn't start again by itself, and no parent hears of it. The budget opened more than a day ago, or the gateway gave no time.`,
        ...ordered.map((thread) => `- ${stopOf(thread)}: ${quoted(thread.title)}`),
        "Read each with `t3_thread_read`. Send it a message to go on if its work is still wanted.",
      ].join("\n"),
    },
  ];
};

export const budgetNews = (
  budgets: GatewayBudgetsOn,
  firstReadAt: DateTime.Utc,
): ReadonlyArray<BudgetNews> => {
  const nowMs = budgets.now.epochMilliseconds;
  const events = budgets.events.filter(
    ({ at }) => at.epochMilliseconds > firstReadAt.epochMilliseconds,
  );
  return [
    ...budgets.providers.flatMap((provider) => [
      ...spareNews(provider, nowMs),
      ...lowPotNews(provider),
      ...failedCheckNews(provider),
    ]),
    ...redemptionNews(events),
    ...refusedKeyNews(events),
    ...refusedChangeNews(events),
  ].toSorted((left, right) => left.atMs - right.atMs);
};

const spareIsOpen = ({ spare }: GatewayBudgetProvider, wasOpen: boolean) =>
  spare?.open === true && (spare.usd_now !== null || wasOpen);

const potIsOpen = ({ enforcing, pot }: GatewayBudgetProvider, wasOpen: boolean) => {
  if (enforcing === false) return true;
  return pot === null ? wasOpen : pot.opens_at === null;
};

export const whatIsOpen = (
  budgets: GatewayBudgetsOn,
  provider: GatewayBudgetProvider,
  before: ReadonlySet<string>,
): ReadonlySet<string> =>
  new Set([
    ...(potIsOpen(provider, before.has("pot")) ? ["pot"] : []),
    ...(spareIsOpen(provider, before.has("spare")) ? ["spare"] : []),
    ...(budgets.limits?.on === false ? ["limits"] : []),
    ...budgets.changes.flatMap(({ id, op, value }) =>
      op === "extra" || (op === "mode" && value === "nitro") ? [`change:${id}`] : [],
    ),
  ]);
