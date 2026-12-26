import { describe, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2Run,
  type ReaderClock,
  RunId,
  type ThreadBudget,
  ThreadBudgetId,
  type ThreadBudgetSettings,
  type ThreadBudgetStop,
} from "@t3tools/contracts";
import { clockOfLocale, quickActionLabel, quickActionMessage } from "@t3tools/shared/quickActions";
import { budgetGoOnActions } from "@t3tools/shared/threadBudgetGoOn";
import * as DateTime from "effect/DateTime";

import { withFigures, withStopMoved } from "./budgetChange.ts";
import {
  type BudgetAbove,
  figuresAfter,
  goOnTargetOf,
  goOnToOf,
  isRaise,
  isSameFigures,
  managerWakeOf,
  refusalOf,
  standingOf,
  userEventsOf,
  warningOf,
} from "./budgetPolicy.ts";
import { turnLine, warningText } from "./budgetText.ts";

const settings: ThreadBudgetSettings = {
  overPercent: 25,
  warnEveryPercent: 5,
  tellUserOverPercent: 10,
  tellUserLatePercent: 5,
};
const start = DateTime.makeUnsafe("2026-04-20T09:00:00.000Z");
const at = (hours: number) => DateTime.add(start, { minutes: hours * 60 });
const budget = (changes: Partial<ThreadBudget> = {}): ThreadBudget => ({
  id: ThreadBudgetId.make("budget-1"),
  startedAt: start,
  changedAt: start,
  offsetUsd: 0,
  usd: null,
  dueAt: null,
  hard: false,
  wentOnTo: {},
  usedUsd: 0,
  warnedPercent: { usd: 0, due: 0 },
  linked: [],
  ...changes,
});
const standing = (
  value: ThreadBudget,
  { usedUsd = 0, now = start, isTop = true, live = settings } = {},
) => standingOf(value, { usedUsd, now, isTop, settings: live });

describe("where a budget stops", () => {
  it.each([
    { name: "amount: at 25% over", usd: 600, usedUsd: 750, hour: 0, isTop: true, stops: true },
    { name: "amount: not before", usd: 600, usedUsd: 749.99, hour: 0, isTop: true, stops: false },
    {
      name: "hard: at the amount",
      usd: 600,
      hard: true,
      usedUsd: 600,
      hour: 0,
      isTop: true,
      stops: true,
    },
    { name: "date alone, top thread", due: 5, usedUsd: 0, hour: 5, isTop: true, stops: true },
    { name: "date alone, before it", due: 5, usedUsd: 9999, hour: 4.99, isTop: true, stops: false },
    {
      name: "date beside an amount",
      due: 5,
      usd: 600,
      usedUsd: 10,
      hour: 50,
      isTop: true,
      stops: false,
    },
    {
      name: "hard date beside an amount",
      due: 5,
      usd: 600,
      hard: true,
      usedUsd: 10,
      hour: 5,
      isTop: true,
      stops: true,
    },
    { name: "an agent's date", due: 5, usedUsd: 0, hour: 50, isTop: false, stops: false },
    {
      name: "an agent's hard date",
      due: 5,
      hard: true,
      usedUsd: 0,
      hour: 5,
      isTop: false,
      stops: true,
    },
    { name: "an agent's amount", usd: 600, usedUsd: 750, hour: 0, isTop: false, stops: true },
  ])("$name", ({ usd = null, due, hard = false, usedUsd, hour, isTop, stops }) => {
    const { isOutOfMoney, isOutOfTime } = standing(
      budget({ usd, dueAt: due === undefined ? null : at(due), hard }),
      { usedUsd, now: at(hour), isTop },
    );
    expect(isOutOfMoney || isOutOfTime).toBe(stops);
  });

  it("follows the setting live", () => {
    expect(standing(budget({ usd: 100 }), { live: { ...settings, overPercent: 40 } }).stopUsd).toBe(
      140,
    );
  });
});

describe("warnings", () => {
  const run = (value: ThreadBudget, percents: ReadonlyArray<number>) => {
    let warnedPercent = value.warnedPercent;
    return percents.flatMap((percent) => {
      const warning = warningOf(
        { warnedPercent },
        standing(value, { usedUsd: percent, now: at(percent / 10) }),
        settings,
      );
      if (warning === null) return [];
      warnedPercent = warning.warnedPercent;
      return [{ percent, whole: warning.reachesWhole }];
    });
  };

  it("come at 90% and every 5%, each once, and one for several steps", () => {
    expect(run(budget({ usd: 100 }), [50, 89.9, 90, 91, 94.9, 95, 100, 101, 112, 116])).toEqual([
      { percent: 90, whole: false },
      { percent: 95, whole: false },
      { percent: 100, whole: true },
      { percent: 112, whole: false },
      { percent: 116, whole: false },
    ]);
  });

  it("are one when money and time pass a step together", () => {
    const value = budget({ usd: 100, dueAt: at(10) });
    const warning = warningOf(value, standing(value, { usedUsd: 96, now: at(9.1) }), settings);
    expect(warning).toMatchObject({
      isMoney: true,
      isDue: true,
      warnedPercent: { usd: 95, due: 90 },
    });
  });

  it("end for a date that stops nothing, however late it gets", () => {
    const value = budget({ usd: 1_000_000, dueAt: at(10) });
    const hours = Array.from({ length: 400 }, (_, index) => index);
    expect(run(value, hours).map(({ percent }) => percent)).toEqual([
      90, 95, 100, 105, 110, 115, 120, 125,
    ]);
  });
});

describe("who hears", () => {
  const kinds = (value: ThreadBudget, usedUsd: number, hour: number) =>
    userEventsOf(value, standing(value, { usedUsd, now: at(hour) }), settings).map(
      ({ kinds: told }) => told,
    );

  it.each([
    { usd: 100, due: null, usedUsd: 109, hour: 0, heard: [] },
    { usd: 100, due: null, usedUsd: 110, hour: 0, heard: [["over"]] },
    { usd: 100, due: null, usedUsd: 125, hour: 0, heard: [["stopped", "over"]] },
    { usd: 100, due: 10, usedUsd: 0, hour: 10.4, heard: [] },
    { usd: 100, due: 10, usedUsd: 0, hour: 10.5, heard: [["late"]] },
    { usd: null, due: 10, usedUsd: 0, hour: 10, heard: [["stopped"]] },
  ])("the user, of $usedUsd at $hour h", ({ usd, due, usedUsd, hour, heard }) => {
    expect(kinds(budget({ usd, dueAt: due === null ? null : at(due) }), usedUsd, hour)).toEqual(
      heard,
    );
  });

  it("hears of a step again only after a raise took the thread back under it", () => {
    const now = at(1);
    const heardOf = (value: ThreadBudget, usedUsd: number) =>
      userEventsOf(value, standing(value, { usedUsd, now }), settings);
    const told = (value: ThreadBudget, usedUsd: number): ThreadBudget => ({
      ...value,
      alerts: {
        ...value.alerts,
        ...Object.fromEntries(
          heardOf(value, usedUsd).flatMap(({ kinds: told, key }) =>
            told.map((kind) => [kind, { key, at: now }]),
          ),
        ),
      },
    });
    const raised = (value: ThreadBudget, usd: number, usedUsd: number, minutes: number) =>
      withFigures(
        value,
        { usd, dueAt: null, hard: false, wentOnTo: {} },
        {
          now: DateTime.add(now, { minutes }),
          usedUsd,
          isTop: true,
          settings,
        },
      );

    const over = told(budget({ usd: 100 }), 112);
    expect(heardOf(over, 113)).toEqual([]);
    expect(heardOf(raised(over, 101, 113, 1), 113)).toEqual([]);

    const under = raised(over, 200, 113, 1);
    expect(heardOf(under, 113)).toEqual([]);
    const again = heardOf(under, 220);
    expect(again.map(({ kinds }) => kinds)).toEqual([["over"]]);
    expect(again[0]?.key).not.toBe(over.alerts?.over?.key);

    const stopped = told(over, 125);
    expect(heardOf(stopped, 126)).toEqual([]);
    const wentOn = withStopMoved(
      stopped,
      { usd: 150 },
      { now: DateTime.add(now, { minutes: 2 }), usedUsd: 126, isTop: true, settings },
    );
    expect(heardOf(wentOn, 149)).toEqual([]);
    const nextStop = heardOf(wentOn, 150);
    expect(nextStop.map(({ kinds }) => kinds)).toEqual([["stopped"]]);
    expect(nextStop[0]?.key).not.toBe(stopped.alerts?.stopped?.key);
  });

  it("the manager, at the date and at 25% late, one key each", () => {
    const value = budget({ dueAt: at(10) });
    const key = (hour: number) =>
      managerWakeOf(value, standing(value, { now: at(hour), isTop: false }))?.key ?? null;
    expect(key(9.99)).toBeNull();
    expect(key(10)).toBe(key(12.4));
    expect(key(12.5)).not.toBe(key(10));
    expect(key(12.5)).toBe(key(99));
  });
});

describe("letting it go on", () => {
  it("moves an amount by 25%, past what is used", () => {
    const value = budget({ usd: 600 });
    const target = (usedUsd: number) =>
      goOnTargetOf(value, standing(value, { usedUsd }), start, settings, null);
    expect(target(751)).toEqual({ usd: 900 });
    expect(target(900)).toEqual({ usd: 1050 });
    expect(target(905)).toEqual({ usd: 1050 });
    const cents = budget({ usd: 0.1, hard: true });
    expect(
      goOnTargetOf(cents, standing(cents, { usedUsd: 0.15 }), start, settings, null).usd,
    ).toBeGreaterThan(0.15);
  });

  it("keeps the date it offered while half of the time to it is left", () => {
    const offerAt = (hour: number, goOnTo?: ThreadBudgetStop) => {
      const value = { ...budget({ dueAt: at(5) }), ...(goOnTo && { goOnTo }) };
      return goOnToOf(value, standing(value, { now: at(hour) }), at(hour), settings, null);
    };
    const offered = offerAt(9);
    expect(offerAt(9.5, offered)).toEqual(offered);
    expect(offerAt(9.75, offered)).toEqual({ at: at(11) });
    expect(offerAt(4)).toBeUndefined();
  });

  it("moves a date by 25% of its span, from now once that has passed", () => {
    const value = budget({ dueAt: at(5) });
    const target = (hour: number, dueAbove: DateTime.Utc | null = null) =>
      goOnTargetOf(value, standing(value, { now: at(hour) }), at(hour), settings, dueAbove);
    expect(target(5)).toEqual({ at: at(6.25) });
    expect(target(9)).toEqual({ at: at(10.25) });
    expect(target(5, at(6))).toEqual({ at: at(6) });
    expect(target(9, at(6))).toEqual({ at: at(10.25) });
    expect(target(15)).toEqual({ at: at(17.5) });
    expect(target(500)).toEqual({ at: at(506) });
  });

  it("names the moment in the zone and on the clock of whoever reads it", () => {
    const now = at(5);
    const run = { id: RunId.make("run"), ordinal: 1, status: "interrupted" } as OrchestrationV2Run;
    const value = { ...budget({ dueAt: now }), goOnTo: { at: at(6.25) } };
    const pause = {
      cutRunId: run.id,
      causes: [{ type: "budget" as const, id: value.id, at: DateTime.formatIso(now) }],
    };
    const action = budgetGoOnActions({ budget: value, pause }, [run])!.actions[0]!;
    const read = (timeZone: string, clock?: ReaderClock) =>
      quickActionLabel(action, {
        now: now.epochMilliseconds,
        timeZone,
        ...(clock !== undefined && { clock }),
      });
    expect(read("UTC")).toBe("Let it go on, to 15:15");
    expect(read("America/New_York")).toBe("Let it go on, to 11:15");
    expect(read("Asia/Tokyo")).toBe("Let it go on, to 21 Apr, 00:15");
    expect(quickActionLabel(action, { now: at(-20).epochMilliseconds, timeZone: "UTC" })).toBe(
      "Let it go on, to 20 Apr, 15:15",
    );
    expect(read("UTC", "24-hour")).toBe(read("UTC"));
    expect(read("America/New_York", "12-hour")).toBe("Let it go on, to 11:15 AM");
    expect(read("Asia/Tokyo", "12-hour")).toBe("Let it go on, to Apr 21, 12:15 AM");
    expect(["en-US", "en-GB", "de", "ar-EG"].map(clockOfLocale)).toEqual([
      "12-hour",
      "24-hour",
      "24-hour",
      "12-hour",
    ]);
    const sent = (timeZone?: string, clock?: ReaderClock) =>
      quickActionMessage(action, "", undefined, {
        now: now.epochMilliseconds,
        ...(timeZone !== undefined && { timeZone }),
        ...(clock !== undefined && { clock }),
      }).text;
    expect(sent("Asia/Tokyo")).toBe(read("Asia/Tokyo"));
    expect(sent("Asia/Tokyo", "12-hour")).toBe(read("Asia/Tokyo", "12-hour"));
    expect(sent()).toBe(action.label);
    expect(sent("Nowhere/Land")).toBe(action.label);
    expect(action.label).toMatch(/\d\d:\d\d UTC$/);
  });

  it("always reaches a standing that is not stopped", () => {
    for (const hard of [true, false])
      for (const usedUsd of [0, 600, 750, 2400])
        for (const hour of [0, 5, 80])
          for (const overPercent of [0, 25]) {
            const live = { ...settings, overPercent };
            const value = budget({ usd: 600, dueAt: at(5), hard });
            const now = at(hour);
            const wentOnTo = goOnTargetOf(
              value,
              standing(value, { usedUsd, now, live }),
              now,
              live,
              null,
            );
            expect(standing({ ...value, wentOnTo }, { usedUsd, now, live })).toMatchObject({
              isOutOfMoney: false,
              isOutOfTime: false,
            });
          }
  });
});

describe("who may change a budget", () => {
  const above: BudgetAbove = {
    title: "Manager",
    stopUsd: 1000,
    usedUsd: 700,
    stopAt: null,
    dueAt: at(8),
  };
  const refusal = (input: Partial<Parameters<typeof refusalOf>[0]>) =>
    refusalOf({
      actor: "user",
      isMore: true,
      place: { isTop: false, userWroteSinceChange: false },
      above: [above],
      usedUsd: 100,
      nextUsd: 200,
      nextDueAt: null,
      ...input,
    })?.reason ?? null;

  it.each([
    { actor: "user", isTop: true, wrote: false, more: null, less: null },
    { actor: "user", isTop: false, wrote: false, more: null, less: null },
    { actor: "self", isTop: true, wrote: false, more: "notAllowed", less: null },
    { actor: "self", isTop: true, wrote: true, more: null, less: null },
    { actor: "self", isTop: false, wrote: false, more: "notAllowed", less: null },
    { actor: "self", isTop: false, wrote: true, more: "notAllowed", less: null },
    { actor: "above", isTop: false, wrote: false, more: null, less: null },
    { actor: "other", isTop: true, wrote: true, more: "notAllowed", less: "notAllowed" },
    { actor: "other", isTop: false, wrote: true, more: "notAllowed", less: "notAllowed" },
  ] as const)("$actor, top $isTop, user wrote $wrote", ({ actor, isTop, wrote, more, less }) => {
    const place = { isTop, userWroteSinceChange: wrote };
    const places = isTop ? [] : [above];
    expect(refusal({ actor, place, above: places, isMore: true })).toBe(more);
    expect(refusal({ actor, place, above: places, isMore: false })).toBe(less);
  });

  it("an agent above goes up to the room and nobody past the date above", () => {
    expect(refusal({ actor: "above", nextUsd: 400 })).toBeNull();
    expect(refusal({ actor: "above", nextUsd: 401 })).toBe("noRoomAbove");
    expect(refusal({ actor: "user", nextUsd: 401 })).toBeNull();
    for (const actor of ["user", "above"] as const) {
      expect(refusal({ actor, nextDueAt: at(8) })).toBeNull();
      expect(refusal({ actor, nextDueAt: at(8.01) })).toBe("dueAfterManager");
    }
  });
});

describe("what raises a budget", () => {
  it.each([
    { name: "more money", from: { usd: 100 }, to: { usd: 200 }, raises: true },
    { name: "less money", from: { usd: 100 }, to: { usd: 50 }, raises: false },
    {
      name: "no money limit any more",
      from: { usd: 100, dueAt: at(5) },
      to: { usd: null },
      raises: true,
    },
    { name: "a later date", from: { dueAt: at(5) }, to: { dueAt: at(6) }, raises: true },
    { name: "an earlier date", from: { dueAt: at(5) }, to: { dueAt: at(4) }, raises: false },
    { name: "a date added to an amount", from: { usd: 100 }, to: { dueAt: at(5) }, raises: false },
    {
      name: "an amount that ends a date's stop",
      from: { dueAt: at(5) },
      to: { usd: 100 },
      raises: true,
    },
    { name: "hard off", from: { usd: 100, hard: true }, to: { hard: false }, raises: true },
    { name: "hard on", from: { usd: 100 }, to: { hard: true }, raises: false },
    { name: "taking it off", from: { usd: 100 }, to: { usd: null, dueAt: null }, raises: true },
  ])("$name: $raises", ({ from, to, raises }) => {
    const current = budget(from);
    expect(isRaise(current, figuresAfter(current, to), true, settings)).toBe(raises);
  });

  it.each([
    { name: "the same amount", input: { usd: 100 }, kept: { at: at(6) } },
    { name: "another amount", input: { usd: 200 }, kept: { at: at(6) } },
    { name: "the same date", input: { dueAt: at(5) }, kept: { usd: 150 } },
    { name: "another date", input: { dueAt: at(7) }, kept: { usd: 150 } },
    { name: "both again", input: { usd: 100, dueAt: at(5) }, kept: {} },
    { name: "neither", input: { hard: true }, kept: { usd: 150, at: at(6) } },
  ])("$name ends the go-on of what it names, and no other", ({ input, kept }) => {
    const current = budget({ usd: 100, dueAt: at(5), wentOnTo: { usd: 150, at: at(6) } });
    expect(figuresAfter(current, input)?.wentOnTo).toEqual(kept);
  });

  it("is no raise to name the same figures after it went on", () => {
    const current = budget({ usd: 100, dueAt: at(5), wentOnTo: { usd: 150, at: at(6) } });
    const next = figuresAfter(current, { usd: 100, dueAt: at(5) });
    expect(isRaise(current, next, true, settings)).toBe(false);
    expect(next !== null && isSameFigures(current, next)).toBe(false);
  });
});

describe("the words about a due date", () => {
  const due = { dueAt: at(2), dueTime: "7:00 AM America/New_York", stopAt: null, stopTime: null };

  it.each([
    { hours: 1, said: "This thread is due 7:00 AM America/New_York, 1h left." },
    { hours: 2, said: "This thread is due now, 7:00 AM America/New_York." },
    { hours: 2.5, said: "This thread was due 7:00 AM America/New_York, 30m late." },
  ])("say $said", ({ hours, said }) => {
    expect(turnLine({ money: null, moneyAbove: null, due }, at(hours))).toBe(`[T3 Code] ${said}`);
    expect(warningText({ money: null, due }, at(hours)).startsWith(said)).toBe(true);
  });
});
