import type { EnvironmentId, ThreadBudgetLinkedMachine, ThreadId } from "@t3tools/contracts";

export interface MachineCost {
  readonly environmentId: EnvironmentId;
  readonly costUsd: number;
}

export interface LinkedCount {
  readonly roots: ReadonlyArray<MachineCost & { readonly threadId: ThreadId }>;
  readonly uncounted: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
}

export const jointCount = (counts: ReadonlyArray<LinkedCount>): LinkedCount => ({
  roots: counts.flatMap(({ roots }) => roots),
  uncounted: counts.flatMap(({ uncounted }) => uncounted),
});

export type MachineCosts = ReadonlyMap<EnvironmentId, number>;

export const highestCosts = (...reads: ReadonlyArray<Iterable<MachineCost>>): MachineCosts => {
  const highest = new Map<EnvironmentId, number>();
  for (const { environmentId, costUsd } of reads.flatMap((read) => [...read]))
    highest.set(environmentId, Math.max(costUsd, highest.get(environmentId) ?? 0));
  return highest;
};

export const costsStoredIn = (
  linked: ReadonlyArray<ThreadBudgetLinkedMachine>,
): ReadonlyArray<MachineCost> =>
  linked.map(({ environmentId, usedUsd }) => ({ environmentId, costUsd: usedUsd }));

export const costsOf = (costs: MachineCosts): ReadonlyArray<MachineCost> =>
  [...costs].map(([environmentId, costUsd]) => ({ environmentId, costUsd }));

export const linkedOf = (costs: MachineCosts): ReadonlyArray<ThreadBudgetLinkedMachine> =>
  [...costs].flatMap(([environmentId, usedUsd]) =>
    usedUsd === 0 ? [] : [{ environmentId, usedUsd }],
  );

export const linkedWithCosts = (
  linked: ReadonlyArray<ThreadBudgetLinkedMachine>,
  costs: MachineCosts,
): ReadonlyArray<ThreadBudgetLinkedMachine> =>
  linkedOf(highestCosts(costsStoredIn(linked), costsOf(costs)));

export const mergedLinked = (
  current: ReadonlyArray<ThreadBudgetLinkedMachine>,
  next: ReadonlyArray<ThreadBudgetLinkedMachine>,
) => linkedWithCosts(current, highestCosts(costsStoredIn(next)));

export const summedCosts = (reads: Iterable<MachineCost>): MachineCosts => {
  const sums = new Map<EnvironmentId, number>();
  for (const { environmentId, costUsd } of reads)
    sums.set(environmentId, costUsd + (sums.get(environmentId) ?? 0));
  return sums;
};

export const silentUsdOf = (held: MachineCosts, answered: MachineCosts) =>
  costsOf(held).reduce(
    (sum, { environmentId, costUsd }) =>
      sum + Math.max(0, costUsd - (answered.get(environmentId) ?? 0)),
    0,
  );
