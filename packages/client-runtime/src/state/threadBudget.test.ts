// oxlint-disable effecttsgo/global-date -- A typed due date is read on the calendar of the device.
import {
  EnvironmentId,
  type ThreadBudget,
  type ThreadBudgetAgent,
  type ThreadBudgetAmounts,
  ThreadBudgetId,
  type ThreadBudgetRead,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  formatBudgetUsd,
  moneyLeftWords,
  nearWords,
  notCountedWords,
  readTypedUsd,
  spentAlreadyWords,
  stopReason,
  threadBudgetBreakdown,
  threadBudgetChange,
  threadBudgetStopped,
  threadBudgetView,
  timeLeftWords,
  whereItStopsWords,
  whyStoppedWords,
} from "./threadBudget.ts";
import { dueAsTyped, readTypedDue } from "./threadBudgetDue.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = DateTime.toEpochMillis(at("2027-01-05T18:00:00Z"));
const HERE = EnvironmentId.make("environment-here");
const ELSEWHERE = EnvironmentId.make("environment-elsewhere");
const THREAD = ThreadId.make("thread-1");
const MANAGER = ThreadId.make("thread-manager");
const OWN = ThreadBudgetId.make("budget-own");
const ABOVE = ThreadBudgetId.make("budget-above");
const clock = (iso: string) => iso.slice(11, 16);

const budget = (fields: Partial<ThreadBudget> = {}): ThreadBudget => ({
  id: OWN,
  startedAt: at("2027-01-05T08:00:00Z"),
  changedAt: at("2027-01-05T08:00:00Z"),
  offsetUsd: 0,
  usd: 600,
  dueAt: null,
  hard: false,
  wentOnTo: {},
  usedUsd: 100,
  warnedPercent: { usd: 0, due: 0 },
  linked: [],
  ...fields,
});

const amounts = (fields: Partial<ThreadBudgetAmounts> = {}): ThreadBudgetAmounts => ({
  threadId: THREAD,
  budgetId: OWN,
  usedUsd: 552,
  usedIsPartial: false,
  stopUsd: 750,
  stopAt: null,
  ...fields,
});

describe("the amount", () => {
  it("never shows less spent, or more left, than a dollar off", () => {
    expect(formatBudgetUsd(552.99, "down")).toBe("$552");
    expect(formatBudgetUsd(47.01, "up")).toBe("$48");
    expect(formatBudgetUsd(0.1 + 0.2, "up")).toBe("$0.30");
    expect(formatBudgetUsd(1234567.5)).toBe("$1,234,567.50");
  });

  it("uses the live amount only for the budget the thread has now", () => {
    expect(threadBudgetView(budget(), amounts(), NOW).usedUsd).toBe(552);
    const older = threadBudgetView(budget(), amounts({ budgetId: ABOVE }), NOW);
    expect(older.usedUsd).toBe(100);
    expect(older.money?.stopUsd).toBeNull();
  });

  it("says what is left, over, and at least spent", () => {
    const words = (usedUsd: number, usedIsPartial = false) =>
      moneyLeftWords(threadBudgetView(budget(), amounts({ usedUsd, usedIsPartial }), NOW).money!);
    expect(words(552)).toBe("$48 left");
    expect(words(600)).toBe("$0 left");
    expect(words(684.9)).toBe("$84 over");
    expect(words(684, true)).toBe("$84+ over");
  });

  it.each([
    ["", { type: "empty" }],
    ["900", { type: "usd", usd: 900 }],
    ["$1,200", { type: "usd", usd: 1200 }],
    ["1.200", { type: "usd", usd: 1200 }],
    ["1,234.50", { type: "usd", usd: 1234.5 }],
    ["1,5", { type: "usd", usd: 1.5 }],
    ["1.5k", { type: "usd", usd: 1500 }],
    ["0", { type: "unreadable" }],
    ["-5", { type: "unreadable" }],
    ["12,34,56", { type: "unreadable" }],
    ["lots", { type: "unreadable" }],
  ])("reads %j as typed", (text, expected) => {
    expect(readTypedUsd(text)).toEqual(expected);
  });

  it("says an amount is spent before it is saved, and whether the thread stops", () => {
    const view = threadBudgetView(budget(), amounts(), NOW);
    const words = (usd: number, over = view) => spentAlreadyWords(over, usd, { overPercent: 25 });
    expect(words(553)).toBeNull();
    expect(words(500)).toBe("$552 is spent. Enter saves it, and the thread stops at $625.");
    expect(words(400)).toBe("$552 is spent. Enter saves it and stops the thread.");
    expect(words(552, threadBudgetView(budget({ hard: true }), amounts(), NOW))).toBe(
      "$552 is spent. Enter saves it and stops the thread.",
    );
  });
});

describe("the row's mark", () => {
  const due = (iso: string, usedUsd: number) =>
    nearWords(threadBudgetView(budget({ dueAt: at(iso) }), amounts({ usedUsd }), NOW));

  it("is quiet until a tenth is left, and puts late before over", () => {
    expect(due("2027-01-06T08:00:00Z", 539)).toBeNull();
    expect(due("2027-01-06T08:00:00Z", 552)).toBe("$48 left");
    expect(due("2027-01-05T18:18:00Z", 200)).toBe("18m left");
    expect(due("2027-01-05T17:40:00Z", 700)).toBe("20m late");
  });

  it("is never zero minutes late", () => {
    expect(timeLeftWords(0)).toBe("1m late");
  });

  it("says where it stops from the server's stop alone", () => {
    const dueAt = at("2027-01-05T17:30:00Z");
    const view = threadBudgetView(budget({ dueAt }), amounts(), NOW);
    expect(whereItStopsWords(view, "due", clock)).toBe("Was due 17:30. Goes on until $750.");
    expect(whereItStopsWords(view, "money", clock)).toBe(
      "$48 left of its $600 budget. Stops at $750.",
    );
    expect(whereItStopsWords(threadBudgetView(budget(), null, NOW), "money", clock)).toBe(
      "$500 left of its $600 budget.",
    );
  });
});

describe("a stopped thread", () => {
  const cause = (id: string) => ({ causes: [{ type: "budget", id }] });

  it("is stopped only by a pause of a budget", () => {
    expect(threadBudgetStopped(HERE, { budget: budget() }, new Map())).toBeNull();
    expect(
      threadBudgetStopped(HERE, { pause: { causes: [{ type: "load", id: OWN }] } }, new Map()),
    ).toBeNull();
    expect(threadBudgetStopped(HERE, { budget: budget(), pause: cause(OWN) }, new Map())).toEqual({
      by: "own",
    });
  });

  it("names the thread above, on this machine or another", () => {
    expect(
      threadBudgetStopped(
        HERE,
        { budget: budget(), pause: cause(ABOVE) },
        new Map([[ABOVE, MANAGER]]),
      ),
    ).toEqual({ by: "above", thread: { environmentId: HERE, threadId: MANAGER } });
    const from = { environmentId: ELSEWHERE, threadId: MANAGER };
    expect(
      threadBudgetStopped(
        HERE,
        {
          pause: cause(ABOVE),
          budgetsAbove: [{ id: ABOVE, from, stopUsd: null, dueAt: null, revision: 1 }],
        },
        new Map(),
      ),
    ).toEqual({ by: "above", thread: from });
    expect(threadBudgetStopped(HERE, { pause: cause(ABOVE) }, new Map())).toEqual({
      by: "above",
      thread: null,
    });
  });

  it("says which of the two stopped it", () => {
    const dueAt = at("2027-01-05T17:30:00Z");
    const byDue = threadBudgetView(
      budget({ usd: null, dueAt }),
      amounts({ stopUsd: null, stopAt: dueAt }),
      NOW,
    );
    expect(stopReason(byDue)).toBe("pastDue");
    expect(whyStoppedWords(byDue, clock)).toBe("Stopped at its due date, 17:30");
    const byMoney = threadBudgetView(budget({ dueAt }), amounts({ usedUsd: 752 }), NOW);
    expect(stopReason(byMoney)).toBe("outOfBudget");
    expect(whyStoppedWords(byMoney, clock)).toBe(
      "Stopped with $752 spent, 25% over its $600 budget",
    );
    expect(
      whyStoppedWords(
        threadBudgetView(budget({ hard: true }), amounts({ usedUsd: 600 }), NOW),
        clock,
      ),
    ).toBe("Stopped with $600 spent of its $600 budget");
  });
});

describe("a change", () => {
  const dueAt = at("2027-01-05T20:00:00Z");

  it("sends only what changed, and clears a budget with nothing left in it", () => {
    const both = { usd: 600, dueAt };
    expect(threadBudgetChange(THREAD, both, { usd: 600 })).toEqual({ type: "none" });
    expect(threadBudgetChange(THREAD, both, { dueAt: at("2027-01-05T20:00:00Z") })).toEqual({
      type: "none",
    });
    expect(threadBudgetChange(THREAD, both, { usd: null })).toEqual({
      type: "set",
      input: { threadId: THREAD, usd: null },
    });
    expect(threadBudgetChange(THREAD, { usd: 600, dueAt: null }, { usd: null })).toEqual({
      type: "clear",
      input: { threadId: THREAD },
    });
    expect(threadBudgetChange(THREAD, { usd: null, dueAt }, { dueAt: null })).toEqual({
      type: "clear",
      input: { threadId: THREAD },
    });
  });
});

describe("by agent", () => {
  const agent = (title: string, usedUsd: number, isLate = false): ThreadBudgetAgent => ({
    environmentId: HERE,
    threadId: ThreadId.make(title),
    title,
    usedUsd,
    usd: null,
    dueAt: isLate ? at("2027-01-05T17:40:00Z") : null,
    isStopped: false,
  });
  const read: ThreadBudgetRead = {
    threadId: THREAD,
    budget: null,
    nearestAbove: null,
    agents: [
      agent("a", 5),
      agent("b", 50),
      agent("c", 20),
      agent("d", 10, true),
      agent("e", 30),
      agent("f", 1),
    ],
    apps: [
      { label: "x", usedUsd: 3, calls: 2 },
      { label: "y", usedUsd: 4, calls: 1 },
    ],
    unpricedModels: [],
    uncounted: [],
  };
  const isLate = ({ dueAt }: ThreadBudgetAgent) => dueAt !== null;

  it("puts the late first, folds the rest, and adds up to the amount", () => {
    const folded = threadBudgetBreakdown(read, { usedUsd: 200, showAll: false, isLate });
    expect(folded.agents.map(({ title }) => title)).toEqual(["d", "b", "e", "c"]);
    expect(folded.more).toEqual({ count: 2, usedUsd: 6 });
    expect(folded.apps).toEqual({ usedUsd: 7, calls: 3 });
    expect(folded.ownUsd).toBe(77);
    const all = threadBudgetBreakdown(read, { usedUsd: 200, showAll: true, isLate });
    expect(all.agents).toHaveLength(6);
    expect(all.more).toBeNull();
  });

  it("names what isn't counted", () => {
    expect(
      notCountedWords({
        uncounted: [{ environmentId: ELSEWHERE, label: "build-box" }],
        unpricedModels: ["model-a", "model-b"],
      }),
    ).toEqual([
      "build-box doesn't answer. Its threads stop by themselves.",
      "model-a, model-b have no price and are not counted.",
    ]);
  });
});

describe("a typed due date", () => {
  const now = new Date(2027, 0, 5, 18, 0);
  const typed = (text: string, locale?: string) => {
    const due = readTypedDue(text, now, locale);
    if (due.type !== "at") return due.type;
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${due.at.getFullYear()}-${pad(due.at.getMonth() + 1)}-${pad(due.at.getDate())} ${pad(due.at.getHours())}:${pad(due.at.getMinutes())}`;
  };

  it.each([
    ["8pm", "2027-01-05 20:00"],
    ["8:30 p.m.", "2027-01-05 20:30"],
    ["20:00", "2027-01-05 20:00"],
    ["17:00", "2027-01-06 17:00"],
    ["12am", "2027-01-06 00:00"],
    ["tomorrow noon", "2027-01-06 12:00"],
    ["Friday", "2027-01-08 09:00"],
    ["Tuesday 9:00", "2027-01-12 09:00"],
    ["in 3 hours", "2027-01-05 21:00"],
    ["3h 30m", "2027-01-05 21:30"],
    ["1.5h", "2027-01-05 19:30"],
    ["Jan 9, 2028 at 10:00", "2028-01-09 10:00"],
    ["4 Jan", "2028-01-04 09:00"],
    ["2027-02-01 08:15", "2027-02-01 08:15"],
    ["2027-01-04", "past"],
    ["2027-02-30", "unreadable"],
    ["25:00", "unreadable"],
    ["13pm", "unreadable"],
    ["20", "unreadable"],
    ["soon", "unreadable"],
    [" ", "empty"],
  ])("reads %j", (text, expected) => {
    expect(typed(text)).toBe(expected);
  });

  it.each([
    ["de", "morgen 18:30", "3 Std.", "28. Dezember"],
    ["es", "mañana 18:30", "3 horas", "28 diciembre"],
    ["fr", "demain 18:30", "3 heures", "28 décembre"],
    ["ja", "明日 18:30", "3時間", "2027-12-28"],
    ["ko", "내일 18:30", "3시간", "2027-12-28"],
    ["pl", "jutro 18:30", "3 godziny", "28 grudnia"],
    ["pt-BR", "amanhã 18:30", "3 horas", "28 dezembro"],
    ["ru", "завтра 18:30", "3 часа", "28 декабря"],
    ["sv", "i morgon 18:30", "3 timmar", "28 december"],
    ["zh", "明天 18:30", "3小时", "2027-12-28"],
  ])("reads the words of %s", (locale, tomorrow, hours, date) => {
    expect([typed(tomorrow, locale), typed(hours, locale), typed(date, locale)]).toEqual([
      "2027-01-06 18:30",
      "2027-01-05 21:00",
      "2027-12-28 09:00",
    ]);
  });

  it("reads back what it writes", () => {
    for (const due of [new Date(2027, 0, 5, 18, 1), new Date(2027, 0, 9, 7, 5)]) {
      expect(readTypedDue(dueAsTyped(due, now), now)).toEqual({ type: "at", at: due });
    }
  });
});
