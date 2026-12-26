import * as DateTime from "effect/DateTime";

import {
  changedText,
  lateAgentText,
  type SaidDue,
  turnLine,
  warningText,
} from "../../apps/server/src/budget/budgetText.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-10-24T${time}:00Z`);
const dueInNewYork = (time: string, said: string): SaidDue => ({
  dueAt: at(time),
  dueTime: `${said} America/New_York`,
  stopAt: null,
  stopTime: null,
});
const of100 = (usedUsd: number) => ({ usedUsd, usd: 100, stopUsd: 125 });

const lateCsvAgent = {
  title: "Cover the CSV parser",
  threadId: "44444444-4444-4444-8444-000000000001",
  dueAt: at("21:00"),
  dueTime: "5:00 PM America/New_York",
  usedUsd: 11.4,
  lastWords:
    "8 of 12 cases are covered. The four with quoted fields are left. Each one needs a run of the whole suite, and I do them one after the other, about 40 minutes each.",
};

export const BUDGET_LINES = {
  "due-tonight": turnLine(
    { money: null, moneyAbove: null, due: dueInNewYork("23:59", "7:59 PM") },
    at("14:00"),
  ),
  "manager-due-tonight": turnLine(
    { money: null, moneyAbove: null, due: dueInNewYork("23:59", "7:59 PM") },
    at("21:20"),
  ),
  "manager-due-soon": turnLine(
    { money: null, moneyAbove: null, due: dueInNewYork("21:30", "5:30 PM") },
    at("21:20"),
  ),
  "budget-above": turnLine(
    { money: of100(91.3), moneyAbove: "Parser tests", due: null },
    at("14:00"),
  ),
  stopped: turnLine({ money: of100(125.2), moneyAbove: null, due: null }, at("21:20")),
} as const;

export const BUDGET_MESSAGES = {
  "budget-90-percent": warningText({ money: of100(91.3), due: null }, at("14:00")),
  "budget-100-percent": warningText({ money: of100(101.6), due: null }, at("14:00")),
  "budget-late": warningText({ money: null, due: dueInNewYork("21:00", "5:00 PM") }, at("21:20")),
  "budget-changed-by-user": changedText({ usd: 300, dueTime: null, hard: false }, "The user"),
  "budget-pulled-forward": `${changedText(
    { usd: null, dueTime: "5:30 PM America/New_York", hard: false },
    "T3 Code",
  )} The thread above it is due then.`,
  "budget-agent-late": lateAgentText({ ...lateCsvAgent, now: at("21:20"), isSecond: false }),
  "budget-agent-late-again": lateAgentText({ ...lateCsvAgent, now: at("22:10"), isSecond: true }),
} as const;
