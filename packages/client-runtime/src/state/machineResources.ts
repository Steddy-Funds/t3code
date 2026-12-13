import {
  type EnvironmentId,
  type LinkedMachineInput,
  type MachineStatusSnapshot,
  type WorkerNode,
  type NodePowerStatus,
  type NodePowerResult,
  type SubscribeMachineInput,
  type SubscribeMachineProcessesInput,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createMachineProcessFrameApplier,
  type MachineProcessTable,
} from "./machineProcessFrames.ts";
import { markMachineHistoryArrival } from "./machineHistory.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const MACHINE_STATUS_LABEL = "machine:status";
const MACHINE_PROCESSES_LABEL = "machine:processes";
const LINKED_MACHINE_LABEL = "machine:linked";

export function createMachineResourcesAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // The verdict alone is cheap and reused across views; live samples stop as soon as a view closes.
  const status = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: MACHINE_STATUS_LABEL,
    tag: WS_METHODS.subscribeMachine,
    idleTtlMs: 60_000,
  });
  // Views with the same input share one stream, but the server sends history on the first
  // snapshot only, so every later snapshot keeps that same history object for a view that joins
  // late. Readers seed when the object changes, not on every snapshot.
  const live = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: MACHINE_STATUS_LABEL,
    tag: WS_METHODS.subscribeMachine,
    idleTtlMs: 0,
    transform: (snapshots) =>
      Stream.suspend(() => {
        let history: MachineStatusSnapshot["history"];
        return snapshots.pipe(
          Stream.mapEffect((snapshot) => {
            if (snapshot.history === undefined) {
              return Effect.succeed(history === undefined ? snapshot : { ...snapshot, history });
            }
            const first = snapshot.history;
            history = first;
            return Clock.currentTimeMillis.pipe(
              Effect.map((now) => {
                markMachineHistoryArrival(first, now);
                return snapshot;
              }),
            );
          }),
        );
      }),
  });
  const machine = (environmentId: EnvironmentId, input: SubscribeMachineInput = {}) =>
    input.intervalMs === undefined && input.historyMs === undefined
      ? status({ environmentId, input: {} })
      : live({ environmentId, input });

  // Frames are diffs against this subscription's own keys, so each stream folds through its own applier.
  const processes = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: MACHINE_PROCESSES_LABEL,
    tag: WS_METHODS.subscribeMachineProcesses,
    idleTtlMs: 0,
    transform: (frames) =>
      Stream.suspend(() => {
        const applier = createMachineProcessFrameApplier();
        return frames.pipe(
          Stream.map(applier.apply),
          Stream.filter((table): table is MachineProcessTable => table !== null),
        );
      }),
  });
  const machineProcesses = (environmentId: EnvironmentId, input: SubscribeMachineProcessesInput) =>
    processes({ environmentId, input });

  // Guarded by `machine.claims.release`; read `releaseClaim.permissionAtom` for availability.
  const releaseClaim = createEnvironmentRpcCommand(runtime, {
    label: "machine:claims:release",
    tag: WS_METHODS.machineClaimsRelease,
  });

  // The server samples at most every 30 s; an idle thread's `current` is read when asked.
  const threadResourcesQuery = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "machine:thread-resources",
    tag: WS_METHODS.serverGetThreadResources,
    staleTimeMs: 30_000,
  });
  const threadResources = (environmentId: EnvironmentId, threadId: ThreadId) =>
    threadResourcesQuery({ environmentId, input: { threadId } });

  // Each read runs a tool on the linked machine, so the stream stops with its last view.
  const linked = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: LINKED_MACHINE_LABEL,
    tag: WS_METHODS.peerLinksSubscribeMachine,
    idleTtlMs: 0,
  });
  /** A machine `viaEnvironmentId` links to, read over that link. */
  const linkedMachine = (viaEnvironmentId: EnvironmentId, input: LinkedMachineInput) =>
    linked({ environmentId: viaEnvironmentId, input });

  const nodePower = createEnvironmentRpcCommand(runtime, {
    label: "machine:node-power",
    tag: WS_METHODS.machineNodePower,
  });

  return { machine, machineProcesses, nodePower, releaseClaim, threadResources, linkedMachine };
}

export function nodePowerCopy(
  status: Extract<NodePowerStatus, { nodes: unknown }>,
  resolve: MFunctionType,
) {
  const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
  return {
    title: resolve(msg("AWS workers")),
    budget: resolve(
      msg("{spent} of {cap} this month", {
        spent: usd.format(status.spentUsd),
        cap: usd.format(status.capUsd),
      }),
    ),
    cap: resolve(msg("Monthly cap reached")),
    hold: resolve(msg("Wake blocked by guard")),
    states: {
      asleep: resolve(msg("Asleep", { $context: "worker node" })),
      awake: resolve(msg("Awake", { $context: "worker node" })),
      waking: resolve(msg("Waking", { $context: "worker node" })),
      draining: resolve(msg("Draining", { $context: "worker node stopping work before shutdown" })),
    },
    wake: resolve(msg("Wake", { $context: "start a worker node" })),
    sleep: resolve(msg("Sleep", { $context: "stop a worker node" })),
    cancel: resolve(msg("Cancel")),
    warning: resolve(msg("Sleeping stops these threads.")),
    unavailable: resolve(msg("Couldn’t list threads. Sleeping stops any running threads.")),
    note: (note: string) => {
      const hold = /^held \(by (.+), (.+)\)$/.exec(note);
      if (hold)
        return resolve(msg("Held by {actor} since {time}", { actor: hold[1]!, time: hold[2]! }));
      if (note.startsWith("drain failed: "))
        return resolve(
          msg("Drain failed: {reason}", { reason: note.slice("drain failed: ".length) }),
        );
      if (note.startsWith("bringup failed: "))
        return resolve(
          msg("Wake failed: {reason}", { reason: note.slice("bringup failed: ".length) }),
        );
      return resolve(msg("Worker notice: {note}", { note }));
    },
    none: resolve(msg("No running threads")),
    failure: resolve(msg("Could not contact the hub.")),
    confirm: (slot: string) => resolve(msg("Sleep {slot}?", { slot })),
  };
}

export function nodePowerAction(node: WorkerNode, capped: boolean) {
  if (node.state === "awake" || node.state === "waking") return "preview";
  if (node.state === "asleep" && !node.held && !capped) return "wake";
  return null;
}

export function nodePowerPreview(reply: NodePowerResult | null) {
  if (reply && "threads" in reply) return reply.threads;
  if (reply && "threadsUnavailable" in reply) return "unavailable";
  return null;
}
