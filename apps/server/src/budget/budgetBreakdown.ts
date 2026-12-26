import type { ThreadBudgetAgent, ThreadBudgetRead } from "@t3tools/contracts";

import type { BudgetCount } from "./BudgetCounting.ts";

const DEAREST_LISTED = 50;

export const breakdownOf = (
  usedUsd: number,
  count: Pick<BudgetCount, "ownUsd" | "unnamedAgents" | "apps">,
  agents: ReadonlyArray<ThreadBudgetAgent>,
): Pick<ThreadBudgetRead, "ownUsd" | "agents" | "apps" | "rest"> => {
  let leftUsd = usedUsd;
  const take = (wantedUsd: number) => {
    const shareUsd = Math.min(wantedUsd, leftUsd);
    leftUsd -= shareUsd;
    return shareUsd;
  };
  const ownUsd = take(count.ownUsd);
  const listed = agents
    .toSorted((a, b) => b.usedUsd - a.usedUsd)
    .filter(({ usd, dueAt }, index) => index < DEAREST_LISTED || usd !== null || dueAt !== null);
  return {
    ownUsd,
    agents: listed.map((agent) => ({ ...agent, usedUsd: take(agent.usedUsd) })),
    apps: count.apps.map((app) => ({ ...app, usedUsd: take(app.usedUsd) })),
    rest: { agents: count.unnamedAgents + agents.length - listed.length, usedUsd: leftUsd },
  };
};
