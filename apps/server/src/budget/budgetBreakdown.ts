import type { ThreadBudgetAgent, ThreadBudgetRead } from "@t3tools/contracts";

import type { BudgetCount } from "./BudgetCounting.ts";

export const breakdownOf = (
  usedUsd: number,
  count: Pick<BudgetCount, "ownUsd" | "threads">,
  agents: ReadonlyArray<ThreadBudgetAgent>,
): Pick<ThreadBudgetRead, "ownUsd" | "agents" | "rest"> => {
  const ownUsd = Math.min(count.ownUsd, usedUsd);
  let leftUsd = usedUsd - ownUsd;
  const listed = agents.map((agent) => {
    const shareUsd = Math.min(agent.usedUsd, leftUsd);
    leftUsd -= shareUsd;
    return { ...agent, usedUsd: shareUsd };
  });
  return {
    ownUsd,
    agents: listed,
    rest: { agents: Math.max(0, count.threads - 1 - listed.length), usedUsd: Math.max(0, leftUsd) },
  };
};
