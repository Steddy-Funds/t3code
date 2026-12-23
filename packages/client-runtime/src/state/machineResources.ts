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
import { type M as MFunctionType, msg } from "gt-i18n";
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
      msg`${{ spent: usd.format(status.spentUsd) }} of ${{ cap: usd.format(status.capUsd) }} this month`,
    ),
    cap: resolve(msg("Monthly cap reached")),
    hold: resolve(msg("Wake blocked by guard")),
    states: {
      asleep: resolve(msg({ context: "worker node" })`Asleep`),
      awake: resolve(msg({ context: "worker node" })`Awake`),
      waking: resolve(msg({ context: "worker node" })`Waking`),
      draining: resolve(msg({ context: "worker node stopping work before shutdown" })`Draining`),
    },
    wake: resolve(msg({ context: "start a worker node" })`Wake`),
    sleep: resolve(msg({ context: "stop a worker node" })`Sleep`),
    cancel: resolve(msg("Cancel")),
    warning: resolve(msg("Sleeping stops these threads.")),
    unavailable: resolve(msg("Couldn’t list threads. Sleeping stops any running threads.")),
    note: (note: string) => {
      const hold = /^held \(by (.+), (.+)\)$/.exec(note);
      if (hold) return resolve(msg`Held by ${{ actor: hold[1]! }} since ${{ time: hold[2]! }}`);
      if (note.startsWith("drain failed: "))
        return resolve(msg`Drain failed: ${{ reason: note.slice("drain failed: ".length) }}`);
      if (note.startsWith("bringup failed: "))
        return resolve(msg`Wake failed: ${{ reason: note.slice("bringup failed: ".length) }}`);
      return resolve(msg`Worker notice: ${{ note }}`);
    },
    none: resolve(msg("No running threads")),
    failure: resolve(msg("Could not contact the hub.")),
    confirm: (slot: string) => resolve(msg`Sleep ${{ slot }}?`),
  };
}

/** A drain or a wake the hub gave up on; it stays in the worker's note after the client left. */
export const workerFailed = (node: WorkerNode) => /^(drain|bringup) failed: /.test(node.note ?? "");

export interface WorkerReply {
  readonly pending: boolean;
  readonly result: NodePowerResult | null;
  /** The worker as it was when asked, by `workerCondition`. */
  readonly about: string;
}

/** What an answer depends on: once this changes, a refusal or a list of threads is out of date. */
export const workerCondition = (node: WorkerNode, capped: boolean) =>
  JSON.stringify([node.state, node.held, node.note ?? null, capped]);

export const workerKey = (environmentId: EnvironmentId, slot: string) => `${environmentId}:${slot}`;

/**
 * Each worker's last answer, by `workerKey`. Kept outside the rows, so an open confirm survives
 * closing the workers and a refused action still shows on their button. The button drops answers
 * with `currentReplies` as the hubs report.
 */
export const workerRepliesAtom = Atom.make<Readonly<Record<string, WorkerReply>>>({}).pipe(
  Atom.withLabel("machine:worker-replies"),
);

export interface WorkerHub {
  readonly environmentId: EnvironmentId;
  readonly status: NodePowerStatus;
}

/**
 * The replies without those about a worker that has changed since. A hub that is away for a moment
 * keeps its own; a worker that is still being asked keeps its place.
 */
export function currentReplies(
  replies: Readonly<Record<string, WorkerReply>>,
  hubs: ReadonlyArray<WorkerHub>,
): Readonly<Record<string, WorkerReply>> {
  const outdated = new Set(
    hubs.flatMap(({ environmentId, status }) =>
      "nodes" in status
        ? status.nodes.flatMap((node) => {
            const key = workerKey(environmentId, node.slot);
            const reply = replies[key];
            return reply === undefined ||
              reply.pending ||
              reply.about === workerCondition(node, status.capped)
              ? []
              : [key];
          })
        : [],
    ),
  );
  return outdated.size === 0
    ? replies
    : Object.fromEntries(Object.entries(replies).filter(([key]) => !outdated.has(key)));
}

/** What the workers' button says while they are closed. `trouble` is empty while all is well. */
export function workersSummary(
  hubs: ReadonlyArray<WorkerHub>,
  replies: Readonly<Record<string, WorkerReply>>,
  resolve: MFunctionType,
) {
  // Every T3 server on a hub reports the same workers and the same budget, so these count once.
  const awake = new Set<string>();
  const failed = new Set<string>();
  const spentUsd = new Map<string, number>();
  let capped = false;
  let hubError = false;
  const details = new Set<string>();
  for (const { environmentId, status } of hubs) {
    if ("error" in status) {
      hubError = true;
      details.add(status.error);
    }
    if (!("nodes" in status)) continue;
    const copy = nodePowerCopy(status, resolve);
    const fleet = status.nodes
      .map(({ slot }) => slot)
      .sort()
      .join(" ");
    spentUsd.set(fleet, status.spentUsd);
    if (status.capped) {
      capped = true;
      details.add(copy.cap);
    }
    for (const node of status.nodes) {
      const worker = `${fleet}:${node.slot}`;
      if (node.state === "awake") awake.add(worker);
      const result = replies[workerKey(environmentId, node.slot)]?.result;
      const refused = result && "error" in result ? result.error : null;
      if (workerFailed(node)) details.add(`${node.slot}: ${copy.note(node.note!)}`);
      if (refused !== null) details.add(`${node.slot}: ${refused}`);
      if (workerFailed(node) || refused !== null) failed.add(worker);
    }
  }
  const usd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
  return {
    awake: awake.size,
    spent: usd.format([...spentUsd.values()].reduce((sum, each) => sum + each, 0)),
    trouble: [
      ...(hubError ? [resolve(msg({ context: "AWS workers" })`Hub error`)] : []),
      ...(failed.size > 0
        ? [resolve(msg({ context: "AWS workers" })`${{ failed: failed.size }} failed`)]
        : []),
      ...(capped ? [resolve(msg({ context: "AWS workers, monthly budget" })`Cap reached`)] : []),
    ],
    /** The same in full sentences, for a screen reader. */
    details: [...details],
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
