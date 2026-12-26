// oxlint-disable effecttsgo/global-date -- A typed due date is read on the calendar of the device.
import {
  AuthSessionId,
  EnvironmentId,
  ProviderInstanceId,
  type ThreadBudget,
  type ThreadBudgetAbove,
  type ThreadBudgetAgent,
  type ThreadBudgetAmounts,
  ThreadBudgetId,
  type ThreadBudgetNotice,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  formatBudgetUsd,
  moneyLeftWords,
  budgetRowWords,
  budgetToWatch,
  hasOthersToShow,
  nearWords,
  notCountedWords,
  readTypedUsd,
  spentAlreadyWords,
  stopReason,
  threadBudgetBreakdown,
  threadBudgetChange,
  threadBudgetStopped,
  threadBudgetStops,
  threadBudgetView,
  timeLeftWords,
  usedWords,
  whereItStopsWords,
  type BudgetedThread,
  stoppedComposerPlaceholder,
} from "./threadBudget.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { isTopThread, stopsWithoutAmount } from "./threadBudgetAmountOff.ts";
import type { ThreadRuntimeSummary } from "./models.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";
import { dueAsTyped, readTypedDue } from "./threadBudgetDue.ts";
import {
  dueAfterAboveLine,
  stoppedWithLine,
  threadBudgetNoticeLine,
  threadBudgetNoticeText,
} from "./threadBudgetNotice.ts";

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

const FROM = { environmentId: ELSEWHERE, threadId: MANAGER };
const above: ThreadBudgetAbove = {
  id: ABOVE,
  from: FROM,
  title: "Manager",
  startedAt: at("2027-01-05T08:00:00Z"),
  stopUsd: null,
  dueAt: null,
  revision: 1,
  linkSessionId: AuthSessionId.make("session:link"),
};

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
    expect(threadBudgetView(budget({ usedUsd: 560 }), amounts(), NOW).usedUsd).toBe(560);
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

  it("shows cents spent where it shows cents left, so the two add up", () => {
    const words = (usedUsd: number) => {
      const { money } = threadBudgetView(budget({ usd: 40, usedUsd }), null, NOW);
      return `${usedWords(money!)}, ${moneyLeftWords(money!)}`;
    };
    expect(words(39.2)).toBe("$39.20, $0.80 left");
    expect(words(28.7)).toBe("$28, $12 left");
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
    ["0.500", { type: "unreadable" }],
    ["2,000,000,000", { type: "unreadable" }],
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
    expect(words(500)).toBe("$552 is spent. With this, the thread stops at $625.");
    expect(words(400)).toBe("$552 is spent, so this stops the thread.");
    expect(words(552, threadBudgetView(budget({ hard: true }), amounts(), NOW))).toBe(
      "$552 is spent, so this stops the thread.",
    );
  });
});

describe("where a budget stops", () => {
  const DUE = at("2027-01-05T17:30:00Z");
  const LATER = at("2027-01-05T19:45:00Z");
  const stops = (fields: Partial<ThreadBudget>, isTopThread = true) =>
    threadBudgetStops(budget(fields), { overPercent: 25, isTopThread });

  it("is over the amount, and at the due date only without one or when hard", () => {
    expect(stops({ dueAt: DUE })).toEqual({ usd: 750, at: null });
    expect(stops({ dueAt: DUE, hard: true })).toEqual({ usd: 600, at: DUE });
    expect(stops({ dueAt: DUE, usd: null })).toEqual({ usd: null, at: DUE });
    expect(stops({ dueAt: DUE, usd: null }, false)).toEqual({ usd: null, at: null });
  });

  it("is at once for a late top thread that loses its amount", () => {
    const input = { overPercent: 25, isTopThread: true, nowMs: NOW };
    expect(stopsWithoutAmount(budget({ dueAt: DUE }), input)).toBe(true);
    expect(stopsWithoutAmount(budget({ dueAt: LATER }), input)).toBe(false);
    expect(stopsWithoutAmount(budget({ dueAt: DUE }), { ...input, isTopThread: false })).toBe(
      false,
    );
  });

  it("counts a thread as top only when nothing here or on another machine is above it", () => {
    const lineage = { ...v2ThreadShell.lineage, parentThreadId: MANAGER };
    expect(isTopThread({ ...v2ThreadShell, budgetsAbove: [] })).toBe(true);
    expect(isTopThread({ ...v2ThreadShell, lineage })).toBe(false);
    expect(isTopThread({ ...v2ThreadShell, delegatedFrom: { ...FROM, title: "Manager" } })).toBe(
      false,
    );
    expect(
      isTopThread({ ...v2ThreadShell, linkOrigin: { sessionId: "link", label: "studio" } }),
    ).toBe(false);
    expect(isTopThread({ ...v2ThreadShell, budgetsAbove: [above] })).toBe(false);
  });

  it("moves with a thread that went on, and so does its due date", () => {
    const wentOn = { dueAt: DUE, usd: null, wentOnTo: { at: LATER } };
    expect(stops(wentOn).at).toEqual(LATER);
    expect(stops({ wentOnTo: { usd: 900 } }).usd).toBe(900);
    expect(threadBudgetView(budget(wentOn), null, NOW).due).toMatchObject({
      at: LATER,
      leftMs: 105 * 60_000,
    });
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

  it("counts a new due date from the moment it was set", () => {
    const dueAt = at("2027-01-05T18:30:00Z");
    expect(threadBudgetView(budget({ dueAt }), null, NOW).due?.isNear).toBe(true);
    const moved = budget({ dueAt, dueFrom: at("2027-01-05T17:55:00Z") });
    expect(threadBudgetView(moved, null, NOW).due?.isNear).toBe(false);
  });

  it("ends when the thread is settled", () => {
    const late = budget({ dueAt: at("2027-01-05T17:40:00Z") });
    expect(threadBudgetView(late, amounts(), NOW, { isSettled: true }).near).toBeNull();
  });

  it("is never zero minutes late", () => {
    expect(timeLeftWords(0)).toBe("1m late");
  });

  it("names the amount or the date it is about in the row above the composer", () => {
    const row = (iso: string, usedUsd: number) =>
      budgetRowWords(
        threadBudgetView(budget({ dueAt: at(iso) }), amounts({ usedUsd }), NOW),
        clock,
      );
    expect(row("2027-01-06T08:00:00Z", 539)).toBeNull();
    expect(row("2027-01-06T08:00:00Z", 684)).toEqual({ left: "$84 over", about: "$600" });
    expect(row("2027-01-05T17:40:00Z", 684)).toEqual({ left: "20m late", about: "17:40" });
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
  const cause = (id: string) => ({
    cutRunId: null,
    causes: [{ type: "budget" as const, id, at: "2027-01-05T17:30:00Z" }],
  });

  it("is not watched any more, and can be told to go on only when its own budget stopped it", () => {
    const thread = (causes: ReadonlyArray<string>) => ({
      settledOverride: null,
      source: {
        budget: budget(),
        ...(causes.length === 0
          ? {}
          : { pause: { cutRunId: null, causes: causes.flatMap((id) => cause(id).causes) } }),
      },
    });
    expect(budgetToWatch(thread([]))).toEqual(budget());
    expect(budgetToWatch({ ...thread([]), settledOverride: "settled" })).toBeNull();
    expect(budgetToWatch(thread([OWN]))).toBeNull();
    expect(stoppedComposerPlaceholder(thread([]).source)).toBeNull();
    expect(stoppedComposerPlaceholder(thread([OWN]).source)).toBe(
      "Ask something, or tell it to go on",
    );
    expect(stoppedComposerPlaceholder(thread([OWN, ABOVE]).source)).toBe("Ask it something");
  });

  it("is stopped only by a pause of a budget", () => {
    const load = {
      type: "load" as const,
      id: OWN,
      at: "2027-01-05T17:30:00Z",
      reason: { rule: "cpu", value: 1, threshold: 1, shareOfLoad: 1 },
      containersPaused: [],
    };
    expect(threadBudgetStopped(HERE, { budget: budget() }, new Map())).toBeNull();
    expect(
      threadBudgetStopped(HERE, { pause: { cutRunId: null, causes: [load] } }, new Map()),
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
    expect(
      threadBudgetStopped(
        HERE,
        {
          pause: cause(ABOVE),
          budgetsAbove: [above],
        },
        new Map(),
      ),
    ).toEqual({ by: "above", thread: FROM });
    expect(threadBudgetStopped(HERE, { pause: cause(ABOVE) }, new Map())).toEqual({
      by: "above",
      thread: null,
    });
  });

  it("says which of the two stopped it", () => {
    const dueAt = at("2027-01-05T17:30:00Z");
    expect(stopReason(budget({ usd: null, dueAt }))).toBe("pastDue");
    expect(stopReason(budget({ dueAt, usedUsd: 752 }))).toBe("outOfBudget");
    const hard = { dueAt, hard: true };
    expect(stopReason(budget({ ...hard, usedUsd: 200 }))).toBe("pastDue");
    expect(stopReason(budget({ ...hard, usedUsd: 600 }))).toBe("outOfBudget");
    expect(stopReason(budget({ ...hard, usedUsd: 600, wentOnTo: { usd: 750 } }))).toBe("pastDue");
  });

  it("has a status of its own, unless one above stopped it or the user's own turn runs", () => {
    const status = (source: BudgetedThread, runtime: ThreadRuntimeSummary | null = null) =>
      resolveThreadListStatus({
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        pendingSubagentRequest: null,
        pendingGuestMessageCount: 0,
        runtime,
        blockedOnThreadWait: false,
        connectionPhase: "connected",
        remoteWorking: false,
        source: { pendingRuntimeRequest: null, ...source },
      });
    const runtimeOf = (state: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary => ({
      status: state,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: null,
      lastError: null,
      updatedAt: "2027-01-05T17:30:00Z",
    });
    const stopped = { budget: budget(), pause: cause(OWN) };
    expect(status(stopped)).toBe("stopped");
    expect(status(stopped, runtimeOf("running"))).toBe("working");
    expect(status(stopped, runtimeOf("interrupted"))).toBe("stopped");
    expect(status({ budget: budget(), pause: cause(ABOVE) })).toBe("ready");
    expect(status({ budget: budget() })).toBe("ready");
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

describe("a change after the thread went on", () => {
  const first = at("2027-01-05T17:30:00Z");
  const later = at("2027-01-05T19:45:00Z");
  const wentOn = { usd: 600, dueAt: first, wentOnTo: { usd: 900, at: later } };

  it("saves the first date and the first amount again", () => {
    expect(threadBudgetChange(THREAD, wentOn, { dueAt: first })).toEqual({
      type: "set",
      input: { threadId: THREAD, dueAt: first },
    });
    expect(threadBudgetChange(THREAD, wentOn, { usd: 600 })).toEqual({
      type: "set",
      input: { threadId: THREAD, usd: 600 },
    });
  });

  it("is none for the date it shows", () => {
    expect(threadBudgetChange(THREAD, wentOn, { dueAt: later })).toEqual({ type: "none" });
  });

  it("says what the first amount does now", () => {
    const view = threadBudgetView(budget(wentOn), amounts({ usedUsd: 760, stopUsd: 900 }), NOW);
    expect(spentAlreadyWords(view, 600, { overPercent: 25 })).toBe(
      "$760 is spent, so this stops the thread.",
    );
  });
});

describe("by agent", () => {
  const agent = (
    title: string,
    usedUsd: number,
    fields: Partial<ThreadBudgetAgent> = {},
  ): ThreadBudgetAgent => ({
    environmentId: HERE,
    threadId: ThreadId.make(title),
    title,
    usedUsd,
    usd: null,
    dueAt: null,
    isStopped: false,
    isSettled: false,
    ...fields,
  });
  const dueAt = at("2027-01-05T17:40:00Z");
  const read = {
    ownUsd: 118,
    agents: [
      agent("a", 5),
      agent("b", 50),
      agent("c", 20),
      agent("late", 10, { dueAt }),
      agent("done", 2, { dueAt, isSettled: true }),
      agent("e", 30),
      agent("f", 1),
    ],
    rest: { agents: 3, usedUsd: 4 },
    apps: [
      { label: "x", usedUsd: 3, calls: 2 },
      { label: "y", usedUsd: 4, calls: 1 },
    ],
  };

  it("puts the late first, but not one that is done, and folds the rest", () => {
    const folded = threadBudgetBreakdown(read, { nowMs: NOW, showAll: false });
    expect(folded.agents.map(({ title }) => title)).toEqual(["late", "b", "e", "c"]);
    expect(folded.more).toEqual({ count: 6, usedUsd: 12, canOpen: true });
    expect(folded.apps).toEqual({ usedUsd: 7, calls: 3 });
    const all = threadBudgetBreakdown(read, { nowMs: NOW, showAll: true });
    expect(all.agents).toHaveLength(7);
    expect(all.more).toEqual({ count: 3, usedUsd: 4, canOpen: false });
  });

  it("has something to show only with an agent or an app call", () => {
    const alone = { agents: [], rest: { agents: 0, usedUsd: 0 }, apps: [] };
    expect(hasOthersToShow(alone)).toBe(false);
    expect(hasOthersToShow({ ...alone, rest: { agents: 1, usedUsd: 0 } })).toBe(true);
    expect(hasOthersToShow({ ...alone, apps: read.apps })).toBe(true);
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

describe("a line in the chat", () => {
  const dueAt = at("2027-01-05T18:30:00Z");
  const line = (notice: ThreadBudgetNotice, iso = "2027-01-05T18:10:00Z") =>
    threadBudgetNoticeLine(notice, at(iso), clock);
  const money = { usedUsd: 540, usd: 600, stopUsd: 750 };
  const due = { dueAt, stopAt: null };
  const own = { budgetId: OWN, above: null };

  it("says what the agent was told, as it was then", () => {
    const warned = (part: Pick<ThreadBudgetNotice, "money" | "due">, iso?: string) =>
      line({ kind: "warned", budgetId: OWN, ...part }, iso).before;
    expect(warned({ money, due: null })).toBe("Agent warned: $540 of $600 spent");
    expect(warned({ money: null, due })).toBe("Agent warned: 20m left, due 18:30");
    expect(warned({ money, due }, "2027-01-05T18:35:00Z")).toBe(
      "Agent warned: $540 of $600 spent, 5m late",
    );
  });

  it("says why it stopped", () => {
    const over = { ...money, usedUsd: 751 };
    expect(line({ kind: "stopped", ...own, money: over, due: null }).before).toBe(
      "Stopped with $751 spent, 25% over its $600 budget",
    );
    expect(line({ kind: "stopped", ...own, money: null, due }).before).toBe(
      "Stopped at its due date, 18:30",
    );
    expect(line({ kind: "stopped", ...own, money: over, due }).before).toBe(
      "Stopped past its due date, 18:30, with $751 spent of its $600 budget",
    );
  });

  it("links the thread above that stopped it", () => {
    const above = { environmentId: ELSEWHERE, threadId: MANAGER, title: "Checkout, $1 loop" };
    const stopped = line({ kind: "stopped", budgetId: ABOVE, money, due: null, above });
    expect(stopped.link).toEqual({
      title: above.title,
      thread: { environmentId: ELSEWHERE, threadId: MANAGER },
    });
    expect(threadBudgetNoticeText(stopped)).toBe(
      "Stopped with Checkout, $1 loop, which is out of budget",
    );
  });

  it("links the thread above in the details, once it is known and can be opened", () => {
    const thread = { environmentId: ELSEWHERE, threadId: MANAGER };
    expect(stoppedWithLine("Checkout", thread)).toEqual({
      before: "Stopped with ",
      link: { title: "Checkout", thread },
      after: ".",
    });
    expect(stoppedWithLine(null, thread).link).toBeNull();
    expect(dueAfterAboveLine("Checkout", thread, "18:30").link).toEqual({
      title: "Checkout",
      thread,
    });
    expect(dueAfterAboveLine("Checkout", null, "18:30")).toEqual({
      before: "Checkout is due 18:30. This can't be later.",
      link: null,
      after: "",
    });
  });

  it("says whose budget stopped it when the figures are on another machine", () => {
    const thread = { environmentId: ELSEWHERE, threadId: MANAGER };
    const stopped = (title: string, machine: string | null) =>
      threadBudgetNoticeLine(
        {
          kind: "stopped",
          budgetId: ABOVE,
          money: null,
          due: null,
          above: { ...thread, title },
        },
        dueAt,
        clock,
        undefined,
        () => machine,
      );
    const titled = stopped("Checkout", "build-box");
    expect(titled.link).toEqual({ title: "Checkout", thread });
    expect(threadBudgetNoticeText(titled)).toBe("Stopped by the budget of Checkout");
    const untitled = stopped("", "build-box");
    expect(untitled.link).toEqual({ title: "build-box", thread });
    expect(threadBudgetNoticeText(untitled)).toBe("Stopped by a budget on build-box");
    expect(stopped("Checkout", null)).toEqual({
      before: "Stopped by the budget of Checkout",
      link: null,
      after: "",
    });
    expect(stopped("", null)).toEqual({
      before: "Stopped by a budget on another machine",
      link: null,
      after: "",
    });
    expect(line({ kind: "stopped", ...own, money: null, due: null }).before).toBe(
      "Stopped by its budget",
    );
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
    ["Feb 29", "2028-02-29 09:00"],
    ["Feb 30", "unreadable"],
    ["25:00", "unreadable"],
    ["13pm", "unreadable"],
    ["20", "unreadable"],
    ["soon", "unreadable"],
    [" ", "empty"],
  ])("reads %j", (text, expected) => {
    expect(typed(text)).toBe(expected);
  });

  it.each([
    ["de", "morgen um 18:30", "3 Std.", "28. Dezember"],
    ["es", "mañana a las 18:30", "3 horas", "28 diciembre"],
    ["fr", "demain à 18:30", "3 heures", "28 décembre"],
    ["ja", "明日の18:30", "3時間", "12月28日"],
    ["ko", "내일 18:30까지", "3시간", "12월 28일"],
    ["pl", "jutro o 18:30", "3 godziny", "28 grudnia"],
    ["pt-BR", "amanhã às 18:30", "3 horas", "28 dezembro"],
    ["ru", "завтра в 18:30", "3 часа", "28 декабря"],
    ["sv", "i morgon kl. 18:30", "3 timmar", "28 december"],
    ["zh", "明天的 18:30", "3小时", "2027年12月28日"],
  ])("reads the words of %s", (locale, tomorrow, hours, date) => {
    expect([typed(tomorrow, locale), typed(hours, locale), typed(date, locale)]).toEqual([
      "2027-01-06 18:30",
      "2027-01-05 21:00",
      "2027-12-28 09:00",
    ]);
  });

  it.each(["en", "de", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"])(
    "reads back the time it writes on the clock of %s",
    (language) => {
      for (const hour12 of [true, false]) {
        const clock = new Intl.DateTimeFormat(language, {
          hour: "numeric",
          minute: "2-digit",
          hour12,
        });
        for (const locale of [language, "en"]) {
          const monthAndDay = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
          for (const [due, day] of [
            [new Date(2027, 0, 5, 19, 26), ""],
            [new Date(2027, 0, 6, 0, 5), ""],
            [new Date(2027, 0, 6, 12, 5), ""],
            ...Array.from({ length: 12 }, (_, month) => {
              const at = new Date(2027, month, 19, 19, 26);
              return [at, `${monthAndDay.format(at)} `] as const;
            }),
            [new Date(2028, 1, 19, 7, 5), "2028-02-19 "],
          ] as const) {
            const shownTime = clock.format(due);
            const written = dueAsTyped(due, now, { shownTime, locale });
            expect(written).toBe(`${day}${shownTime}`);
            expect(readTypedDue(written, now, locale)).toEqual({ type: "at", at: due });
          }
        }
      }
    },
  );

  it("writes the plain time where it can't read the shown one", () => {
    const due = new Date(2027, 0, 5, 19, 26);
    expect(dueAsTyped(due, now, { shownTime: "19 h 26", locale: "en" })).toBe("19:26");
  });
});
