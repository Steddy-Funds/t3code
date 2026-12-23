import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { tokenBurnRates, useEnvironmentBurnRate } from "~/state/tokenBurnRates";

import { capableMachinesAtom } from "../capableMachines";
import { ActivitySummary } from "../primitives/ActivitySummary";
import { runningThreadCountAtom } from "../runningThreads";

// Sums of what the rows already read, so the page header opens no stream of its own.
const fleetBurnRateAtom = Atom.make((get) =>
  get(capableMachinesAtom).reduce(
    (total, machine) => total + get(tokenBurnRates.environmentRateAtom(machine.environmentId)),
    0,
  ),
).pipe(Atom.withLabel("web-fleet-burn-rate"));
const fleetAgentCountAtom = Atom.make((get) =>
  get(capableMachinesAtom).reduce(
    (total, machine) => total + get(runningThreadCountAtom(machine.environmentId)),
    0,
  ),
).pipe(Atom.withLabel("web-fleet-agent-count"));

/** Tokens per minute and running agents over every listed machine; nothing while all are idle. */
export function FleetActivity() {
  return (
    <ActivitySummary
      tokensPerMinute={useAtomValue(fleetBurnRateAtom)}
      agents={useAtomValue(fleetAgentCountAtom)}
    />
  );
}

/** The same two numbers for one machine. */
export function MachineActivity({ environmentId }: { readonly environmentId: EnvironmentId }) {
  return (
    <ActivitySummary
      tokensPerMinute={useEnvironmentBurnRate(environmentId)}
      agents={useAtomValue(runningThreadCountAtom(environmentId))}
    />
  );
}
