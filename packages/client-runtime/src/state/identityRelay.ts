import {
  type EnvironmentId,
  IDENTITY_WS_METHODS,
  type IdentityOverridesSnapshot,
  type IdentityRosterSnapshot,
  type OverrideRecord,
  type RosterEntry,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { getInitialServerConfig, subscribe } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runEnvironmentRpcCommand } from "./runtime.ts";

export function extractSignedRosterEntries(
  entries: ReadonlyArray<RosterEntry>,
): ReadonlyArray<SignedRosterEntry> {
  return entries.filter(
    (entry): entry is SignedRosterEntry =>
      entry.pinned !== true && entry.signedBy !== null && entry.armored !== null,
  );
}

function signedRosterEntryKey(entry: SignedRosterEntry): string {
  return JSON.stringify([
    entry.kind,
    entry.person,
    entry.github,
    entry.role,
    entry.publicKey.replace(/\r\n/g, "\n").trim(),
    entry.createdAt,
    entry.signedBy,
    entry.armored,
  ]);
}

function overrideRecordKey(record: OverrideRecord): string {
  return JSON.stringify([
    record.target.environmentId,
    record.target.threadId,
    record.target.messageId,
    record.by.environmentId,
    record.by.threadId,
    record.by.messageId,
    record.how,
    record.at,
    record.text,
    record.armored,
  ]);
}

function rosterKeysDigest(snapshot: IdentityRosterSnapshot): string {
  return [...snapshot.keys]
    .map((key) => `${key.fingerprint.toUpperCase()}:${key.removedAt ?? ""}`)
    .sort()
    .join("|");
}

interface ActiveEnvironmentRelayState {
  readonly session: RpcSession;
  readonly rosterKeys: Set<string>;
  readonly overrideKeys: Set<string>;
  readonly sentRosterKeys: Set<string>;
  readonly sentOverrideKeys: Set<string>;
  rosterKeySetDigest: string | null;
  rosterInitialized: boolean;
  overridesInitialized: boolean;
}

const MAX_SYNC_BATCH_SIZE = 500;

function chunkItems<T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> {
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function compareIsoTimestamps(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    if (leftMs !== rightMs) return leftMs < rightMs ? -1 : 1;
    const leftSubMs = (/(?:\.\d{3})(\d+)/.exec(left)?.[1] ?? "").padEnd(6, "0");
    const rightSubMs = (/(?:\.\d{3})(\d+)/.exec(right)?.[1] ?? "").padEnd(6, "0");
    if (leftSubMs !== rightSubMs) return leftSubMs < rightSubMs ? -1 : 1;
    return 0;
  }
  return left.localeCompare(right);
}

function compareSignedRosterEntries(left: SignedRosterEntry, right: SignedRosterEntry): number {
  const byTime = compareIsoTimestamps(left.createdAt, right.createdAt);
  if (byTime !== 0) return byTime;
  if (left.kind === right.kind) return 0;
  return left.kind === "key-add" ? -1 : 1;
}

export interface IdentityRelayOptions {
  readonly isActive: Effect.Effect<boolean>;
  readonly localRosterChanges?: Stream.Stream<unknown>;
  readonly getLocalRoster?: Effect.Effect<IdentityRosterSnapshot, string>;
  readonly syncLocalRoster?: (
    entries: ReadonlyArray<SignedRosterEntry>,
  ) => Effect.Effect<IdentityRosterSnapshot, string>;
}

export class IdentityRelay extends Context.Service<
  IdentityRelay,
  {
    readonly active: boolean;
  }
>()("@t3tools/client-runtime/state/identityRelay") {}

const make = Effect.fn("IdentityRelay.make")(function* (options: IdentityRelayOptions) {
  const active = yield* options.isActive;
  if (!active) {
    return IdentityRelay.of({ active: false });
  }

  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const scope = yield* Scope.Scope;
  const stateLock = yield* Semaphore.make(1);

  const activeEnvs = new Map<EnvironmentId, ActiveEnvironmentRelayState>();
  const knownRosterEntries = new Map<string, SignedRosterEntry>();
  const knownOverrides = new Map<string, OverrideRecord>();
  const syncedLocalRosterKeys = new Set<string>();
  const envWatchers = new Map<
    EnvironmentId,
    { readonly entry: unknown; readonly fiber: Fiber.Fiber<void, never> }
  >();

  const localSyncLock = yield* Semaphore.make(1);
  const loadLocalRoster = localSyncLock.withPermits(1)(
    Effect.gen(function* () {
      const readLocal = options.getLocalRoster;
      if (!readLocal) return;
      const snapshot = yield* readLocal.pipe(Effect.option);
      if (Option.isNone(snapshot)) return;
      const localEntries = extractSignedRosterEntries(snapshot.value.log);
      yield* stateLock.withPermits(1)(
        Effect.sync(() => {
          for (const entry of localEntries) {
            const key = signedRosterEntryKey(entry);
            syncedLocalRosterKeys.add(key);
            if (!knownRosterEntries.has(key)) {
              knownRosterEntries.set(key, entry);
            }
          }
        }),
      );
    }),
  );

  const syncLocalRosterIfNeeded = localSyncLock.withPermits(1)(
    Effect.gen(function* () {
      const syncLocal = options.syncLocalRoster;
      if (!syncLocal) return;
      const missing = Array.from(knownRosterEntries)
        .filter(([key]) => !syncedLocalRosterKeys.has(key))
        .map(([, entry]) => entry)
        .sort(compareSignedRosterEntries);
      if (missing.length === 0) return;
      const snapshot = yield* syncLocal(missing).pipe(Effect.retry({ times: 1 }), Effect.option);
      if (Option.isNone(snapshot)) return;
      syncedLocalRosterKeys.clear();
      for (const entry of extractSignedRosterEntries(snapshot.value.log))
        syncedLocalRosterKeys.add(signedRosterEntryKey(entry));
    }),
  );

  const dispatchPendingSyncs = Effect.fn("IdentityRelay.dispatchPendingSyncs")(function* () {
    const plan = yield* stateLock.withPermits(1)(
      Effect.sync(() => {
        const rosterJobs: Array<{
          readonly environmentId: EnvironmentId;
          readonly session: RpcSession;
          readonly items: ReadonlyArray<{
            readonly key: string;
            readonly entry: SignedRosterEntry;
          }>;
        }> = [];
        const overrideJobs: Array<{
          readonly environmentId: EnvironmentId;
          readonly session: RpcSession;
          readonly items: ReadonlyArray<{ readonly key: string; readonly record: OverrideRecord }>;
        }> = [];

        for (const [environmentId, envState] of activeEnvs) {
          if (envState.rosterInitialized) {
            const missingRoster: Array<{
              readonly key: string;
              readonly entry: SignedRosterEntry;
            }> = [];
            for (const [key, entry] of knownRosterEntries) {
              if (!envState.rosterKeys.has(key) && !envState.sentRosterKeys.has(key)) {
                envState.sentRosterKeys.add(key);
                missingRoster.push({ key, entry });
              }
            }
            if (missingRoster.length > 0) {
              missingRoster.sort((left, right) =>
                compareSignedRosterEntries(left.entry, right.entry),
              );
              rosterJobs.push({ environmentId, session: envState.session, items: missingRoster });
            }
          }

          if (envState.overridesInitialized) {
            const missingOverrides: Array<{
              readonly key: string;
              readonly record: OverrideRecord;
            }> = [];
            for (const [key, record] of knownOverrides) {
              if (!envState.overrideKeys.has(key) && !envState.sentOverrideKeys.has(key)) {
                envState.sentOverrideKeys.add(key);
                missingOverrides.push({ key, record });
              }
            }
            if (missingOverrides.length > 0) {
              overrideJobs.push({
                environmentId,
                session: envState.session,
                items: missingOverrides,
              });
            }
          }
        }
        return { rosterJobs, overrideJobs };
      }),
    );

    yield* Effect.forEach(
      plan.rosterJobs,
      (job) =>
        Effect.gen(function* () {
          const chunks = chunkItems(job.items, MAX_SYNC_BATCH_SIZE);
          for (let index = 0; index < chunks.length; index += 1) {
            const chunk = chunks[index]!;
            const failed = yield* runEnvironmentRpcCommand(
              job.environmentId,
              IDENTITY_WS_METHODS.identitySyncRoster,
              {
                entries: chunk.map((item) => item.entry),
              },
            ).pipe(
              Effect.as(false),
              Effect.orElseSucceed(() => true),
            );
            if (failed) {
              const unsent = chunks.slice(index).flat();
              yield* stateLock.withPermits(1)(
                Effect.sync(() => {
                  const current = activeEnvs.get(job.environmentId);
                  if (current?.session === job.session) {
                    for (const item of unsent) {
                      current.sentRosterKeys.delete(item.key);
                    }
                  }
                }),
              );
              break;
            }
          }
        }),
      { concurrency: "unbounded", discard: true },
    );

    yield* Effect.forEach(
      plan.overrideJobs,
      (job) =>
        Effect.gen(function* () {
          const chunks = chunkItems(job.items, MAX_SYNC_BATCH_SIZE);
          for (let index = 0; index < chunks.length; index += 1) {
            const chunk = chunks[index]!;
            const failed = yield* runEnvironmentRpcCommand(
              job.environmentId,
              IDENTITY_WS_METHODS.identitySyncOverrides,
              {
                overrides: chunk.map((item) => item.record),
              },
            ).pipe(
              Effect.as(false),
              Effect.orElseSucceed(() => true),
            );
            if (failed) {
              const unsent = chunks.slice(index).flat();
              yield* stateLock.withPermits(1)(
                Effect.sync(() => {
                  const current = activeEnvs.get(job.environmentId);
                  if (current?.session === job.session) {
                    for (const item of unsent) {
                      current.sentOverrideKeys.delete(item.key);
                    }
                  }
                }),
              );
              break;
            }
          }
        }),
      { concurrency: "unbounded", discard: true },
    );
  });

  if (options.localRosterChanges) {
    yield* options.localRosterChanges.pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          yield* loadLocalRoster;
          yield* syncLocalRosterIfNeeded;
          yield* dispatchPendingSyncs();
        }),
      ),
      Effect.forkIn(scope),
    );
  }

  const handleRosterSnapshot = Effect.fn("IdentityRelay.handleRosterSnapshot")(function* (
    environmentId: EnvironmentId,
    session: RpcSession,
    snapshot: IdentityRosterSnapshot,
  ) {
    const signedEntries = extractSignedRosterEntries(snapshot.log);
    const keyDigest = rosterKeysDigest(snapshot);
    yield* stateLock.withPermits(1)(
      Effect.sync(() => {
        const envState = activeEnvs.get(environmentId);
        if (envState?.session !== session) return;
        if (envState.rosterKeySetDigest !== null && envState.rosterKeySetDigest !== keyDigest) {
          envState.sentRosterKeys.clear();
          envState.sentOverrideKeys.clear();
        }
        envState.rosterKeySetDigest = keyDigest;
        envState.rosterInitialized = true;
        envState.rosterKeys.clear();
        for (const entry of signedEntries) {
          const key = signedRosterEntryKey(entry);
          envState.rosterKeys.add(key);
          if (!knownRosterEntries.has(key)) {
            knownRosterEntries.set(key, entry);
          }
        }
      }),
    );
    yield* syncLocalRosterIfNeeded;
    yield* dispatchPendingSyncs();
  });

  const handleOverridesSnapshot = Effect.fn("IdentityRelay.handleOverridesSnapshot")(function* (
    environmentId: EnvironmentId,
    session: RpcSession,
    snapshot: IdentityOverridesSnapshot,
  ) {
    yield* stateLock.withPermits(1)(
      Effect.sync(() => {
        const envState = activeEnvs.get(environmentId);
        if (envState?.session !== session) return;
        envState.overridesInitialized = true;
        envState.overrideKeys.clear();
        for (const record of snapshot.overrides) {
          const key = overrideRecordKey(record);
          envState.overrideKeys.add(key);
          if (!knownOverrides.has(key)) {
            knownOverrides.set(key, record);
          }
        }
      }),
    );
    yield* dispatchPendingSyncs();
  });

  const watchEnvironmentSession = Effect.fn("IdentityRelay.watchEnvironmentSession")(function* (
    environmentId: EnvironmentId,
    session: RpcSession,
  ) {
    const configOption = yield* registry
      .run(environmentId, getInitialServerConfig())
      .pipe(Effect.option);
    if (
      Option.isNone(configOption) ||
      configOption.value.environment.capabilities.signedMessages !== true
    ) {
      return;
    }

    const envState: ActiveEnvironmentRelayState = {
      session,
      rosterKeys: new Set(),
      overrideKeys: new Set(),
      sentRosterKeys: new Set(),
      sentOverrideKeys: new Set(),
      rosterKeySetDigest: null,
      rosterInitialized: false,
      overridesInitialized: false,
    };
    yield* stateLock.withPermits(1)(
      Effect.sync(() => {
        activeEnvs.set(environmentId, envState);
      }),
    );

    const rosterStream = registry
      .runStream(environmentId, subscribe(IDENTITY_WS_METHODS.identitySubscribeRoster, {}))
      .pipe(
        Stream.runForEach((snapshot) => handleRosterSnapshot(environmentId, session, snapshot)),
        Effect.ignore,
      );

    const overridesStream = registry
      .runStream(environmentId, subscribe(IDENTITY_WS_METHODS.identitySubscribeOverrides, {}))
      .pipe(
        Stream.runForEach((snapshot) => handleOverridesSnapshot(environmentId, session, snapshot)),
        Effect.ignore,
      );

    yield* Effect.all([rosterStream, overridesStream], {
      concurrency: "unbounded",
      discard: true,
    }).pipe(
      Effect.ensuring(
        stateLock.withPermits(1)(
          Effect.sync(() => {
            if (activeEnvs.get(environmentId)?.session === session) {
              activeEnvs.delete(environmentId);
            }
          }),
        ),
      ),
    );
  });

  const watchEnvironment = (environmentId: EnvironmentId) =>
    Effect.scoped(
      Effect.gen(function* () {
        let sessionFiber: Fiber.Fiber<void, never> | null = null;
        let activeSession: RpcSession | null = null;

        const onSession = Effect.fn("IdentityRelay.onSession")(function* (
          next: Option.Option<RpcSession>,
        ) {
          const nextSession = Option.isSome(next) ? next.value : null;
          if (nextSession === activeSession) return;
          activeSession = nextSession;
          if (sessionFiber !== null) {
            yield* Fiber.interrupt(sessionFiber);
            sessionFiber = null;
          }
          if (nextSession !== null) {
            sessionFiber = yield* watchEnvironmentSession(environmentId, nextSession).pipe(
              Effect.ignore,
              Effect.forkScoped,
            );
          }
        });

        const initialSession = yield* registry
          .run(
            environmentId,
            EnvironmentSupervisor.EnvironmentSupervisor.pipe(
              Effect.flatMap((supervisor) => SubscriptionRef.get(supervisor.session)),
            ),
          )
          .pipe(Effect.orElseSucceed(() => Option.none<RpcSession>()));
        yield* onSession(initialSession);

        yield* registry
          .runStream(
            environmentId,
            Stream.unwrap(
              EnvironmentSupervisor.EnvironmentSupervisor.pipe(
                Effect.map((supervisor) => SubscriptionRef.changes(supervisor.session)),
              ),
            ),
          )
          .pipe(Stream.runForEach(onSession), Effect.ignore);
      }),
    ).pipe(
      Effect.ensuring(
        stateLock.withPermits(1)(
          Effect.sync(() => {
            activeEnvs.delete(environmentId);
          }),
        ),
      ),
      Effect.ignore,
    );

  const reconcileEnvironments = Effect.fn("IdentityRelay.reconcileEnvironments")(function* (
    entries: ReadonlyMap<EnvironmentId, unknown>,
  ) {
    for (const [environmentId, watcher] of envWatchers) {
      if (!entries.has(environmentId) || entries.get(environmentId) !== watcher.entry) {
        envWatchers.delete(environmentId);
        yield* Fiber.interrupt(watcher.fiber);
      }
    }
    for (const [environmentId, entry] of entries) {
      if (!envWatchers.has(environmentId)) {
        const fiber = yield* watchEnvironment(environmentId).pipe(Effect.forkIn(scope));
        envWatchers.set(environmentId, { entry, fiber });
      }
    }
  });

  yield* loadLocalRoster;
  const initialEntries = yield* SubscriptionRef.get(registry.entries);
  yield* reconcileEnvironments(initialEntries);

  yield* SubscriptionRef.changes(registry.entries).pipe(
    Stream.runForEach((entries) => reconcileEnvironments(entries)),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  return IdentityRelay.of({ active: true });
});

export const layer = (options: IdentityRelayOptions) => Layer.effect(IdentityRelay, make(options));
