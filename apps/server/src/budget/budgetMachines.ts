import type { EnvironmentId, ThreadBudgetLinkedMachine } from "@t3tools/contracts";

export interface MachineCost {
  readonly environmentId: EnvironmentId;
  readonly costUsd: number;
}

export type MachineCosts = ReadonlyMap<EnvironmentId, number>;

const NOT_SENT = { sentRevision: 0, confirmedRevision: null } as const;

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

export const linkedWithCosts = (
  linked: ReadonlyArray<ThreadBudgetLinkedMachine>,
  costs: MachineCosts,
): ReadonlyArray<ThreadBudgetLinkedMachine> => {
  const stored = new Map(linked.map((machine) => [machine.environmentId, machine]));
  return [
    ...linked.map((machine) => ({
      ...machine,
      usedUsd: Math.max(machine.usedUsd, costs.get(machine.environmentId) ?? 0),
    })),
    ...[...costs].flatMap(([environmentId, usedUsd]) =>
      stored.has(environmentId) || usedUsd === 0 ? [] : [{ environmentId, usedUsd, ...NOT_SENT }],
    ),
  ];
};

const later = (a: number | null, b: number | null) =>
  a === null ? b : b === null ? a : Math.max(a, b);

export const mergedLinked = (
  current: ReadonlyArray<ThreadBudgetLinkedMachine>,
  next: ReadonlyArray<ThreadBudgetLinkedMachine>,
): ReadonlyArray<ThreadBudgetLinkedMachine> => {
  const merged = new Map(current.map((machine) => [machine.environmentId, machine]));
  for (const machine of next) {
    const known = merged.get(machine.environmentId);
    merged.set(
      machine.environmentId,
      known === undefined
        ? machine
        : {
            environmentId: machine.environmentId,
            usedUsd: Math.max(known.usedUsd, machine.usedUsd),
            sentRevision: Math.max(known.sentRevision, machine.sentRevision),
            confirmedRevision: later(known.confirmedRevision, machine.confirmedRevision),
          },
    );
  }
  return [...merged.values()];
};
