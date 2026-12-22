import {
  type LinkedMachineFrame,
  type LinkedMachineStatus,
  type MachineStatusSnapshot,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { machineIndicator, machineResources } from "~/state/machineResources";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { environmentSummaries } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";
import { environmentSession, sessionHasScope } from "~/state/session";

import { capableMachinesAtom } from "../capableMachines";
import { type LinkedMachine, linkedMachinesThrough } from "./crossMachineModel";
import { FLEET_TICK_MS } from "./fleetTick";

const sameMachines = (a: ReadonlyArray<LinkedMachine>, b: ReadonlyArray<LinkedMachine>) =>
  a.length === b.length &&
  a.every(
    (machine, index) =>
      machine.environmentId === b[index]?.environmentId &&
      machine.label === b[index]?.label &&
      machine.viaEnvironmentId === b[index]?.viaEnvironmentId &&
      machine.viaLabel === b[index]?.viaLabel,
  );

/**
 * Relays are connected environments that relay their links' status, offer links, and let this
 * client read threads (the scope a linked machine's status is read with). Their link names probe
 * nothing, so listing them costs one query per relay.
 */
export const linkedMachinesAtom = Atom.make((get): ReadonlyArray<LinkedMachine> => {
  const identities = get(environmentSummaries.identitiesAtom);
  const relays = identities.flatMap((identity) => {
    const config = get(serverEnvironment.configValueAtom(identity.environmentId));
    if (config?.environment.capabilities.linkedMachines !== true) return [];
    if (!offersLinkedEnvironments(config)) return [];
    const session = get(environmentSession.sessionStateAtom(identity.environmentId));
    if (!sessionHasScope(session, AuthOrchestrationReadScope)) return [];
    const names = get(
      peerLinkEnvironment.names({ environmentId: identity.environmentId, input: {} }),
    );
    if (!AsyncResult.isSuccess(names)) return [];
    const { connection } = get(machineIndicator.machineAvailabilityAtom(identity.environmentId));
    return [{ ...identity, connected: connection === "connected", links: names.value.links }];
  });
  // Only machines that get a row of their own: a disabled saved connection hides nothing.
  return linkedMachinesThrough({
    relays,
    direct: new Set(get(capableMachinesAtom).map((machine) => machine.environmentId)),
  });
}).pipe(Atom.withEquality(sameMachines), Atom.withLabel("web-linked-machines"));

type FrameResult = AsyncResult.AsyncResult<LinkedMachineFrame, unknown>;
const NO_FRAME: Atom.Atom<FrameResult> = Atom.make(AsyncResult.initial());

/** Shared by the row and the view's ordering, so both read one stream per linked machine. */
export function linkedMachineFrameAtom(
  machine: LinkedMachine,
  visible: boolean,
): Atom.Atom<FrameResult> {
  return visible
    ? machineResources.linkedMachine(machine.viaEnvironmentId, {
        environmentId: machine.environmentId,
        intervalMs: FLEET_TICK_MS,
      })
    : NO_FRAME;
}

/** The newest status, or null while there is none or the last read did not answer. */
export function linkedMachineStatus(result: FrameResult): LinkedMachineStatus | null {
  const frame = Option.getOrNull(AsyncResult.value(result));
  return frame?.type === "status" ? frame.status : null;
}

/** The link itself failed, or the machine behind it did not answer. */
export const linkedMachineUnreachable = (result: FrameResult): boolean =>
  AsyncResult.isFailure(result) ||
  Option.getOrNull(AsyncResult.value(result))?.type === "unavailable";

const NO_SAMPLE: MachineStatusSnapshot = {
  sequence: 0,
  verdict: "unknown",
  verdictAgeMs: 0,
  reason: null,
  sampleAgeMs: 0,
  totals: null,
};

/**
 * A status in the snapshot shape the core grid and pools draw. Only their fields are real: a link
 * read carries no sequence or verdict age, and nothing here reads them.
 */
export const linkedSnapshotAtom = Atom.family((source: Atom.Atom<FrameResult>) =>
  Atom.map(source, (result) =>
    AsyncResult.map(result, (frame): MachineStatusSnapshot => {
      if (frame.type !== "status") return NO_SAMPLE;
      const { status } = frame;
      return {
        ...NO_SAMPLE,
        verdict: status.verdict,
        reason: status.reason,
        sampleAgeMs: status.sampleAgeMs,
        totals: status.totals,
        sample: {
          perCore: status.perCore,
          ...(status.gpus === undefined ? {} : { gpus: status.gpus }),
        },
      };
    }),
  ),
);
