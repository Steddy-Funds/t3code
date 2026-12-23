import {
  COMPUTE_MACHINE,
  type ComputeAdapter,
  type ComputeAdapterId,
  type ComputeFailure,
  type ComputeLentProviders,
  type ComputeOperationId,
  type ComputeProvider,
  type ComputeRawTarget,
  type ComputeSandboxTarget,
  type ComputeTargetRef,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { reserveOverrun, settleEnded } from "./Accounting.ts";
import type {
  ComputeActor,
  ComputeAuthority,
  ComputePeerPort,
  ComputePolicyPort,
  ComputeRoute,
  ComputeTransport,
  ComputeWorkspacePort,
} from "./ComputePorts.ts";
import {
  failure,
  fingerprint,
  isOtherLink,
  operationId,
  publicResult,
  readBinding,
  required,
  sameTarget,
  STOP_FAILED_MS,
  written,
  type Store,
} from "./Core.ts";
import type { ComputeLocalProviders } from "./Drivers.ts";
import { GIVEN_UP_AFTER } from "./Limits.ts";
import { averageFree, connectionOf, isFresh } from "./Placement.ts";

export interface ControllerPorts {
  readonly environmentId: EnvironmentId;
  readonly store: Store;
  readonly policy: ComputePolicyPort;
  readonly peers: ComputePeerPort;
  /** The machine this server runs on, as `peers.raw` is a linked one. */
  readonly machine: ComputePeerPort["raw"];
  /** Whether this machine or a linked one has little to do. One that doesn't answer is not idle. */
  readonly isIdle: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
  /** What a linked machine lends, as it was a moment ago. Null where it doesn't answer. */
  readonly lent: (
    adapter: Pick<ComputeAdapter, "environmentId" | "linkId">,
  ) => Effect.Effect<ComputeLentProviders | null>;
  /** What a linked machine is called, or null once its link has ended. */
  readonly linkName: (link: string) => Effect.Effect<string | null, ComputeFailure>;
  /** The links of the machines that are linked to this one now. */
  readonly openLinks: Effect.Effect<ReadonlyArray<string>, ComputeFailure>;
  readonly drivers: ComputeTransport;
  readonly providers: ComputeLocalProviders;
  readonly workspaces: ComputeWorkspacePort;
  readonly verifyClient: (
    actor: Extract<ComputeActor, { kind: "client" }>,
  ) => Effect.Effect<void, ComputeFailure>;
}

export function transport(ports: ControllerPorts, environmentId: EnvironmentId): ComputeTransport {
  return environmentId === ports.environmentId ? ports.drivers : ports.peers;
}

export const rawChannel = (
  { environmentId, machine, peers }: ControllerPorts,
  authority: ComputeAuthority,
  target: ComputeRawTarget,
) => (target.environmentId === environmentId ? machine : peers.raw)(authority, target);

export const route = (
  adapter: ComputeAdapter,
  {
    namespace,
    runtimeMode,
    interactionMode,
  }: Pick<ComputeAuthority, "namespace" | "runtimeMode" | "interactionMode">,
  id: ComputeOperationId,
): ComputeRoute => ({ adapter, namespace, runtimeMode, interactionMode, operationId: id });

/** Whether new sandboxes may be made there. */
export const takesNew = ({ enabled, draining, off, capabilities }: ComputeAdapter) =>
  enabled && !draining && !off && capabilities.includes("create");

export const getAdapter = Effect.fn("ComputeController.getAdapter")(function* (
  store: Store,
  id: ComputeAdapterId,
  capability: ComputeAdapter["capabilities"][number],
) {
  const { value } = yield* required(yield* store.adapters.get(id), "provider");
  if (
    !(capability === "create"
      ? takesNew(value)
      : value.enabled && value.capabilities.includes(capability))
  )
    return yield* failure("unsupported_surface", "provider");
  return value;
});

export const getTarget = Effect.fn("ComputeController.getTarget")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  const { value } = yield* required(yield* store.targets.get(target.targetId), "provider");
  if (!sameTarget(value, target)) return yield* failure("stale_binding", "generation");
  return value;
});

export const liveTarget = Effect.fn("ComputeController.liveTarget")(function* (
  store: Store,
  target: ComputeTargetRef,
) {
  const value = yield* getTarget(store, target);
  const now = yield* Clock.currentTimeMillis;
  if (
    value.status !== "running" ||
    !value.channelReady ||
    (value.expiresAtMs !== null && value.expiresAtMs <= now)
  )
    return yield* failure("unavailable", "channel");
  if (!isFresh(value, now)) return yield* failure("unavailable", "stale_sample");
  const adapter = yield* getAdapter(store, value.adapterId, "channel");
  if (adapter.environmentId !== value.environmentId || adapter.provider !== value.provider)
    return yield* failure("unavailable", "generation");
  return { value, adapter };
});

export const channel = Effect.fn("ComputeController.channel")(function* (
  ports: ControllerPorts,
  authority: ComputeAuthority,
  target: ComputeTargetRef,
  id: ComputeOperationId,
) {
  const { adapter } = yield* liveTarget(ports.store, target);
  return yield* transport(ports, adapter.environmentId).channel(
    route(adapter, authority, id),
    target,
  );
}, publicResult);

export const recordTarget = Effect.fn("ComputeController.recordTarget")(function* (
  store: Store,
  adapter: ComputeAdapter,
  target: ComputeSandboxTarget,
  receivedAtMs: number,
) {
  if (
    target.environmentId !== adapter.environmentId ||
    target.provider !== adapter.provider ||
    target.adapterId !== adapter.adapterId
  )
    return yield* failure("unavailable", "protocol");
  const existing = yield* store.targets.get(target.targetId);
  if (
    existing &&
    (existing.value.adapterId !== target.adapterId ||
      existing.value.resourceId !== target.resourceId)
  )
    return yield* failure("unavailable", "generation");
  if (existing && existing.value.generation > target.generation) return;
  const previous = existing && sameTarget(existing.value, target) ? existing.value : null;
  const { sample, cost } = target;
  const last = previous?.sample ?? null;
  const older = sample && last && last.sampledAtMs > sample.sampledAtMs;
  // The clock of the machine that took a reading may differ from ours, so it only puts its own
  // readings in order. The same one again is as old as when it first came.
  const isNew = sample && (!last || sample.sampledAtMs > last.sampledAtMs);
  const recentlyFree =
    isNew && last ? averageFree({ ...previous, sample: last }, sample) : previous?.recentlyFree;
  const { recentlyFree: _, ...seen } = target;
  const next: ComputeSandboxTarget = {
    ...seen,
    ...(adapter.provider === COMPUTE_MACHINE &&
      cost.kind === "metered" && { cost: { ...cost, paidBy: adapter.name } }),
    ...(previous?.unshared && { unshared: true }),
    sample: isNew ? { ...sample, receivedAtMs } : last,
    ...(recentlyFree && { recentlyFree }),
    lastPingAtMs: isNew ? receivedAtMs : (previous?.lastPingAtMs ?? null),
    listedAtMs: receivedAtMs,
    channelReady: target.channelReady && sample !== null && target.lastPingAtMs !== null && !older,
  };
  yield* written(
    existing
      ? yield* store.targets.replace(next, existing.version)
      : yield* store.targets.insert(next),
  );
});

/** Whether the link to the machine that has these sandboxes is over, also if there is another now. */
export const isUnlinked = (ports: ControllerPorts, { linkId, environmentId }: ComputeAdapter) =>
  linkId === null
    ? Effect.succeed(false)
    : ports.peers.linkId(environmentId).pipe(
        Effect.map((now) => now === null || isOtherLink(now, linkId, ports.peers.renews)),
        Effect.orElseSucceed(() => false),
      );

/**
 * What a new link does to a sandbox made over the earlier one. A machine that lends stops those with
 * their link. At a provider linked one by one it runs on, and the machine lists it as before.
 */
export const afterLink = (provider: ComputeProvider, target: ComputeSandboxTarget) => ({
  ...target,
  channelReady: false,
  generation: target.generation + (provider === COMPUTE_MACHINE ? 1 : 0),
});

/** Puts a provider on the present link to its machine. */
export const takeLink = Effect.fn("ComputeController.takeLink")(function* (
  { store, peers }: ControllerPorts,
  { adapterId, environmentId, revision }: ComputeAdapter,
) {
  const enrolled = yield* peers.enrolled(environmentId, adapterId).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(failure("unavailable", "link")),
    }),
  );
  return yield* store.transaction(
    Effect.gen(function* () {
      const { value, version } = yield* required(yield* store.adapters.get(adapterId), "provider");
      if (value.revision !== revision) return value;
      const next = { ...value, linkId: enrolled.linkId, revision: revision + 1 };
      yield* written(yield* store.adapters.replace(next, version));
      for (const row of yield* store.targets.forAdapter(adapterId))
        yield* written(
          yield* store.targets.replace(afterLink(value.provider, row.value), row.version),
        );
      return next;
    }),
  );
});

/** The provider over the present link, where that renewed the one it was added over. */
export const relinked = Effect.fn("ComputeController.relinked")(
  function* (ports: ControllerPorts, adapter: ComputeAdapter) {
    const { environmentId, linkId } = adapter;
    if (linkId === null) return adapter;
    const now = yield* ports.peers.linkId(environmentId);
    return now === null || !ports.peers.renews(now, linkId)
      ? adapter
      : yield* takeLink(ports, adapter);
  },
  (effect, _, adapter) => Effect.orElseSucceed(effect, () => adapter),
);

/** When it was last asked to stop. */
const stopAskedAt = Effect.fnUntraced(function* (store: Store, target: ComputeSandboxTarget) {
  const receipts = yield* store.operations.ofTarget(target.targetId);
  return receipts.find(({ value }) => value.verb === "stop")?.value.updatedAtMs ?? 0;
});

/** Answers whether the provider said what it runs. */
export const refreshAdapter = Effect.fn("ComputeController.refreshAdapter")(function* (
  ports: ControllerPorts,
  known: ComputeAdapter,
  authority: Pick<ComputeAuthority, "namespace" | "runtimeMode" | "interactionMode">,
  saved?: ReadonlyArray<ComputeTargetRef>,
) {
  const { store } = ports;
  const adapter = yield* relinked(ports, known);
  const targets = yield* store.targets.forAdapter(adapter.adapterId);
  const incoming = yield* transport(ports, adapter.environmentId)
    .inventory(
      route(adapter, authority, operationId()),
      saved?.filter((ref) => targets.some(({ value }) => sameTarget(value, ref))),
    )
    .pipe(
      Effect.timeout("15 seconds"),
      Effect.orElseSucceed(() => null),
    );
  const receivedAtMs = yield* Clock.currentTimeMillis;
  return yield* store.transaction(
    Effect.gen(function* () {
      const current = (yield* store.adapters.get(adapter.adapterId))?.value;
      if (!current?.enabled || current.revision !== adapter.revision) return false;
      const found = new Set<string>();
      for (const target of incoming ?? []) {
        if (found.has(target.targetId)) return yield* failure("unavailable", "protocol");
        found.add(target.targetId);
        const before = targets.find((row) => row.value.targetId === target.targetId);
        const row = yield* store.targets.get(target.targetId);
        if (row?.version !== before?.version) continue;
        if (
          row?.value.status === "stopping" &&
          target.status === "running" &&
          receivedAtMs - (yield* stopAskedAt(store, row.value)) < STOP_FAILED_MS
        ) {
          const listed = { ...row.value, listedAtMs: receivedAtMs };
          yield* written(yield* store.targets.replace(listed, row.version));
          continue;
        }
        yield* recordTarget(store, adapter, target, receivedAtMs);
      }
      for (const { value, version } of targets) {
        if (found.has(value.targetId) || value.status === "deleted") continue;
        // A listing is complete or fails. One that failed says nothing about a sandbox or its jobs.
        const next: ComputeSandboxTarget = incoming
          ? { ...value, status: "deleted", channelReady: false }
          : {
              ...value,
              channelReady: false,
              ...(value.connection !== "lost" && {
                connection: isFresh(value, receivedAtMs) ? "connecting" : "unreachable",
              }),
            };
        if (fingerprint(next) !== fingerprint(value)) yield* store.targets.replace(next, version);
      }
      if (incoming) yield* reserveOverrun(store, adapter.adapterId, receivedAtMs);
      return incoming !== null;
    }),
  );
});

/** Asks every provider what it runs, or only that of `target`, so no other one holds it up. */
export const refresh = Effect.fn("ComputeController.refresh")(function* (
  ports: ControllerPorts,
  authority: Pick<ComputeAuthority, "namespace" | "runtimeMode" | "interactionMode">,
  target?: ComputeTargetRef,
  saved?: ReadonlyArray<ComputeTargetRef>,
) {
  const { store } = ports;
  const only = target && (yield* store.targets.get(target.targetId))?.value.adapterId;
  const adapters = (yield* store.adapters.all()).filter(
    ({ value }) =>
      value.enabled &&
      value.capabilities.includes("inventory") &&
      (!only || value.adapterId === only),
  );
  yield* Effect.forEach(adapters, ({ value }) => refreshAdapter(ports, value, authority, saved), {
    concurrency: 4,
    discard: true,
  });
  yield* settleEnded(store);
}, publicResult);

/** Longer than it takes to give a sandbox up, unless its provider can't say either what runs. */
const OUTWAIT_MS = GIVEN_UP_AFTER + 2 * 60_000;

/**
 * Waits while a thread's sandbox doesn't answer, until it does or is given up. Answers false if
 * neither came. `onWait` runs once, if there is something to wait for.
 */
export const waitOut = Effect.fn("ComputeController.waitOut")(function* (
  store: Store,
  threadId: ThreadId,
  onWait: Effect.Effect<void>,
) {
  let until: number | null = null;
  while (true) {
    const { binding } = (yield* readBinding(store, threadId)).status;
    const now = yield* Clock.currentTimeMillis;
    const target = binding ? (yield* store.targets.get(binding.target.targetId))?.value : undefined;
    const connection =
      binding?.state === "bound" ? connectionOf(target, binding.target, now) : null;
    // A person can move it out meanwhile.
    const waits =
      connection === "connecting" ||
      connection === "unreachable" ||
      (until !== null && binding?.state === "replacing");
    if (!waits) return true;
    if (until === null) {
      until = now + OUTWAIT_MS;
      yield* onWait;
    }
    if (now >= until) return false;
    yield* Effect.sleep("1 second");
  }
}, publicResult);

/** How long work waits for a sandbox that T3 is connecting to. */
export const CONNECTION_WAIT_MS = 30_000;

/** Gives a sandbox T3 is connecting to, after a start or a dropped line, a moment to answer. */
export const awaitConnection = Effect.fn("ComputeController.awaitConnection")(function* (
  ports: ControllerPorts,
  authority: Pick<ComputeAuthority, "namespace" | "runtimeMode" | "interactionMode">,
  target: ComputeTargetRef,
) {
  const until = (yield* Clock.currentTimeMillis) + CONNECTION_WAIT_MS;
  while (true) {
    const now = yield* Clock.currentTimeMillis;
    const row = yield* ports.store.targets.get(target.targetId);
    const connection = connectionOf(row?.value, target, now);
    if (connection === "stopped") return yield* failure("unavailable", "generation");
    if (connection !== "connecting" || now >= until) return;
    yield* Effect.sleep("1 second");
    yield* refresh(ports, authority, target);
  }
}, publicResult);
