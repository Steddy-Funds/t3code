import {
  EMPTY_IDENTITY_ROSTER_SNAPSHOT,
  EnvironmentId,
  IDENTITY_WS_METHODS,
  MessageId,
  ThreadId,
  type IdentityOverridesSnapshot,
  type IdentityRosterSnapshot,
  type OverrideRecord,
  type PinnedRosterEntry,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as IdentityRelay from "./identityRelay.ts";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const ENV_LEGACY = EnvironmentId.make("env-legacy");

const PINNED_ENTRY: PinnedRosterEntry = {
  kind: "key-add",
  pinned: true,
  person: "Mira",
  github: ["mira-example"],
  role: "person",
  publicKey: "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub-pinned\n-----END PGP PUBLIC KEY BLOCK-----",
  signedBy: null,
  armored: null,
  createdAt: "2026-12-25T10:00:00.000Z",
};

const SIGNED_ENTRY_1: SignedRosterEntry = {
  kind: "key-add",
  pinned: false,
  person: "Teammate",
  github: ["teammate"],
  role: "person",
  publicKey:
    "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub-signed-1\n-----END PGP PUBLIC KEY BLOCK-----",
  signedBy: "A".repeat(40),
  armored: "-----BEGIN PGP SIGNATURE-----\nSIG1\n=AAAA\n-----END PGP SIGNATURE-----",
  createdAt: "2026-12-25T11:00:00.000Z",
};

const SIGNED_ENTRY_2: SignedRosterEntry = {
  kind: "key-add",
  pinned: false,
  person: "Teammate Two",
  github: ["teammate-2"],
  role: "person",
  publicKey:
    "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub-signed-2\n-----END PGP PUBLIC KEY BLOCK-----",
  signedBy: "A".repeat(40),
  armored: "-----BEGIN PGP SIGNATURE-----\nSIG2\n=BBBB\n-----END PGP SIGNATURE-----",
  createdAt: "2026-12-25T12:00:00.000Z",
};

const OVERRIDE_1: OverrideRecord = {
  target: {
    environmentId: ENV_A,
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("msg-1"),
  },
  by: {
    environmentId: ENV_A,
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("msg-2"),
  },
  how: "withdrawn",
  at: "2026-12-25T13:00:00.000Z",
  statement: {
    version: 1,
    signers: ["github:mira-example"],
    to: { environmentId: ENV_A, threadId: ThreadId.make("thread-1") },
    id: MessageId.make("msg-2"),
    date: "2026-12-25T13:00:00.000Z",
    kind: "retract",
    overrides: {
      environmentId: ENV_A,
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-1"),
    },
    files: [],
  },
  text: "withdrawing",
  armored: "-----BEGIN PGP SIGNATURE-----\nOVR1\n=CCCC\n-----END PGP SIGNATURE-----",
};

const CONNECTED_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "connected",
};

const makeFakeEnv = Effect.fn("IdentityRelayTest.makeFakeEnv")(function* (input: {
  readonly environmentId: EnvironmentId;
  readonly signedMessages: boolean;
  readonly initialRoster: IdentityRosterSnapshot;
  readonly initialOverrides: IdentityOverridesSnapshot;
}) {
  const rosterHub = yield* PubSub.unbounded<IdentityRosterSnapshot>();
  const overridesHub = yield* PubSub.unbounded<IdentityOverridesSnapshot>();
  const receivedRosterSyncs: Array<ReadonlyArray<SignedRosterEntry>> = [];
  const receivedOverrideSyncs: Array<ReadonlyArray<OverrideRecord>> = [];
  const rosterSyncQueue = yield* Queue.unbounded<ReadonlyArray<SignedRosterEntry>>();
  const overrideSyncQueue = yield* Queue.unbounded<ReadonlyArray<OverrideRecord>>();

  const client = {
    [IDENTITY_WS_METHODS.identitySubscribeRoster]: () =>
      Stream.concat(Stream.make(input.initialRoster), Stream.fromPubSub(rosterHub)),
    [IDENTITY_WS_METHODS.identitySubscribeOverrides]: () =>
      Stream.concat(Stream.make(input.initialOverrides), Stream.fromPubSub(overridesHub)),
    [IDENTITY_WS_METHODS.identitySyncRoster]: (payload: {
      readonly entries: ReadonlyArray<SignedRosterEntry>;
    }) =>
      Effect.gen(function* () {
        receivedRosterSyncs.push(payload.entries);
        yield* Queue.offer(rosterSyncQueue, payload.entries);
        return { added: payload.entries.length, duplicates: 0, rejected: [] };
      }),
    [IDENTITY_WS_METHODS.identitySyncOverrides]: (payload: {
      readonly overrides: ReadonlyArray<OverrideRecord>;
    }) =>
      Effect.gen(function* () {
        receivedOverrideSyncs.push(payload.overrides);
        yield* Queue.offer(overrideSyncQueue, payload.overrides);
        return { added: payload.overrides.length, duplicates: 0, rejected: [] };
      }),
  } as unknown as WsRpcProtocolClient;

  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          signedMessages: input.signedMessages,
        },
      },
    } as never),
    subscribeServerConfig: () => Stream.empty,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };

  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: input.environmentId,
      label: input.environmentId,
      httpBaseUrl: `https://${input.environmentId}.test`,
      wsBaseUrl: `wss://${input.environmentId}.test`,
    }),
    state: yield* SubscriptionRef.make(CONNECTED_STATE),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });

  return {
    environmentId: input.environmentId,
    supervisor,
    publishRoster: (snapshot: IdentityRosterSnapshot) => PubSub.publish(rosterHub, snapshot),
    publishOverrides: (snapshot: IdentityOverridesSnapshot) =>
      PubSub.publish(overridesHub, snapshot),
    receivedRosterSyncs,
    receivedOverrideSyncs,
    takeRosterSync: Queue.take(rosterSyncQueue),
    takeOverrideSync: Queue.take(overrideSyncQueue),
  };
});

const makeRegistryLayer = (
  envs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  }>,
) =>
  Layer.mergeAll(
    Layer.succeed(EnvironmentSessions.EnvironmentSessions, {
      authorize: () => Effect.void,
    } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
    Layer.effect(
      EnvironmentRegistry.EnvironmentRegistry,
      Effect.gen(function* () {
        const byId = new Map(envs.map((item) => [item.environmentId, item.supervisor]));
        const entries = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(byId);
        return EnvironmentRegistry.EnvironmentRegistry.of({
          entries,

          run: (id, effect) => {
            const supervisor = byId.get(id);
            if (supervisor === undefined) {
              return Effect.die(`Unknown environment ${id}`);
            }
            return Effect.provideService(
              effect,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            );
          },
          runStream: (id, stream) => {
            const supervisor = byId.get(id);
            if (supervisor === undefined) {
              return Stream.die(`Unknown environment ${id}`);
            }
            return Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            );
          },
        } satisfies Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "run" | "runStream"
        > & {
          entries: typeof entries;
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      }),
    ),
  );

describe("IdentityRelay (A8)", () => {
  it("extractSignedRosterEntries excludes PinnedRosterEntry", () => {
    const filtered = IdentityRelay.extractSignedRosterEntries([PINNED_ENTRY, SIGNED_ENTRY_1]);
    expect(filtered).toEqual([SIGNED_ENTRY_1]);
  });

  it.effect("does nothing when isActive is false", () =>
    Effect.gen(function* () {
      const envA = yield* makeFakeEnv({
        environmentId: ENV_A,
        signedMessages: true,
        initialRoster: {
          keys: [],
          log: [PINNED_ENTRY, SIGNED_ENTRY_1],
          hasRecoveryBreak: false,
          updatedAt: null,
        },
        initialOverrides: { overrides: [OVERRIDE_1] },
      });
      const envB = yield* makeFakeEnv({
        environmentId: ENV_B,
        signedMessages: true,
        initialRoster: { keys: [], log: [], hasRecoveryBreak: false, updatedAt: null },
        initialOverrides: { overrides: [] },
      });

      const localSynced: Array<ReadonlyArray<SignedRosterEntry>> = [];
      const relayLayer = IdentityRelay.layer({
        isActive: Effect.succeed(false),
        syncLocalRoster: (entries) =>
          Effect.sync(() => {
            localSynced.push(entries);
            return EMPTY_IDENTITY_ROSTER_SNAPSHOT;
          }),
      }).pipe(Layer.provide(makeRegistryLayer([envA, envB])));

      yield* Effect.gen(function* () {
        const relay = yield* IdentityRelay.IdentityRelay;
        expect(relay.active).toBe(false);
      }).pipe(Effect.provide(relayLayer));

      expect(envA.receivedRosterSyncs).toEqual([]);
      expect(envB.receivedRosterSyncs).toEqual([]);
      expect(envB.receivedOverrideSyncs).toEqual([]);
      expect(localSynced).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("offers rejected entries again after a local pin without another remote update", () =>
    Effect.gen(function* () {
      const env = yield* makeFakeEnv({
        environmentId: ENV_A,
        signedMessages: true,
        initialRoster: { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log: [PINNED_ENTRY, SIGNED_ENTRY_1] },
        initialOverrides: { overrides: [] },
      });
      const changes = yield* Queue.unbounded<void>();
      const offers = yield* Queue.unbounded<ReadonlyArray<SignedRosterEntry>>();
      let pinned = false;
      const layer = IdentityRelay.layer({
        isActive: Effect.succeed(true),
        localRosterChanges: Stream.fromQueue(changes),
        syncLocalRoster: (entries) =>
          Effect.gen(function* () {
            const log = pinned ? [PINNED_ENTRY, ...entries] : [];
            yield* Queue.offer(offers, entries);
            return { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log };
          }),
      }).pipe(Layer.provide(makeRegistryLayer([env])));
      yield* Effect.gen(function* () {
        yield* IdentityRelay.IdentityRelay;
        expect(yield* Queue.take(offers)).toEqual([SIGNED_ENTRY_1]);
        pinned = true;
        yield* Queue.offer(changes, undefined);
        expect(yield* Queue.take(offers)).toEqual([SIGNED_ENTRY_1]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("fits backlog syncs into the roster and override RPC limits", () =>
    Effect.gen(function* () {
      const log = Array.from({ length: 501 }, (_, index) => ({
        ...SIGNED_ENTRY_1,
        person: `Person ${index}`,
      }));
      const overrides = log.map(({ person }) => ({ ...OVERRIDE_1, text: person }));
      const source = yield* makeFakeEnv({
        environmentId: ENV_A,
        signedMessages: true,
        initialRoster: { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log },
        initialOverrides: { overrides },
      });
      const target = yield* makeFakeEnv({
        environmentId: ENV_B,
        signedMessages: true,
        initialRoster: EMPTY_IDENTITY_ROSTER_SNAPSHOT,
        initialOverrides: { overrides: [] },
      });
      const layer = IdentityRelay.layer({ isActive: Effect.succeed(true) }).pipe(
        Layer.provide(makeRegistryLayer([source, target])),
      );
      yield* Effect.gen(function* () {
        yield* IdentityRelay.IdentityRelay;
        const firstEntries = yield* target.takeRosterSync;
        expect(firstEntries).toHaveLength(500);
        expect([...firstEntries, ...(yield* target.takeRosterSync)]).toEqual(log);
        const firstOverrides = yield* target.takeOverrideSync;
        expect(firstOverrides).toHaveLength(500);
        expect([...firstOverrides, ...(yield* target.takeOverrideSync)]).toEqual(overrides);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "relays signed roster entries and overrides across signedMessages environments on connect and change, never sends manual pins, and skips legacy servers",
    () =>
      Effect.gen(function* () {
        const envA = yield* makeFakeEnv({
          environmentId: ENV_A,
          signedMessages: true,
          initialRoster: {
            keys: [],
            log: [PINNED_ENTRY, SIGNED_ENTRY_1],
            hasRecoveryBreak: false,
            updatedAt: null,
          },
          initialOverrides: { overrides: [OVERRIDE_1] },
        });
        const envB = yield* makeFakeEnv({
          environmentId: ENV_B,
          signedMessages: true,
          initialRoster: { keys: [], log: [], hasRecoveryBreak: false, updatedAt: null },
          initialOverrides: { overrides: [] },
        });
        const envLegacy = yield* makeFakeEnv({
          environmentId: ENV_LEGACY,
          signedMessages: false,
          initialRoster: { keys: [], log: [], hasRecoveryBreak: false, updatedAt: null },
          initialOverrides: { overrides: [] },
        });

        const localSynced: Array<ReadonlyArray<SignedRosterEntry>> = [];
        const localSyncQueue = yield* Queue.unbounded<ReadonlyArray<SignedRosterEntry>>();
        const relayLayer = IdentityRelay.layer({
          isActive: Effect.succeed(true),
          syncLocalRoster: (entries) =>
            Effect.gen(function* () {
              localSynced.push(entries);
              yield* Queue.offer(localSyncQueue, entries);
              return { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log: localSynced.flat() };
            }),
        }).pipe(Layer.provide(makeRegistryLayer([envA, envB, envLegacy])));

        yield* Effect.gen(function* () {
          const relay = yield* IdentityRelay.IdentityRelay;
          expect(relay.active).toBe(true);

          expect(yield* envB.takeRosterSync).toEqual([SIGNED_ENTRY_1]);
          expect(yield* envB.takeOverrideSync).toEqual([OVERRIDE_1]);
          expect(yield* Queue.take(localSyncQueue)).toEqual([SIGNED_ENTRY_1]);
          expect(envA.receivedRosterSyncs).toEqual([]);
          expect(envA.receivedOverrideSyncs).toEqual([]);
          expect(envLegacy.receivedRosterSyncs).toEqual([]);
          expect(envLegacy.receivedOverrideSyncs).toEqual([]);

          const allSentToB = envB.receivedRosterSyncs.flat();
          expect(allSentToB.every((entry) => entry.pinned === false)).toBe(true);
          const allSentLocal = localSynced.flat();
          expect(allSentLocal.every((entry) => entry.pinned === false)).toBe(true);

          yield* envA.publishRoster({
            keys: [],
            log: [PINNED_ENTRY, SIGNED_ENTRY_1, SIGNED_ENTRY_2],
            hasRecoveryBreak: false,
            updatedAt: null,
          });

          expect(yield* envB.takeRosterSync).toEqual([SIGNED_ENTRY_2]);
          expect(yield* Queue.take(localSyncQueue)).toEqual([SIGNED_ENTRY_2]);

          yield* envB.publishRoster({
            keys: [
              {
                fingerprint: "A".repeat(40),
                person: "Mira",
                github: ["mira-example"],
                role: "person",
                publicKey: PINNED_ENTRY.publicKey,
                pinnedAt: PINNED_ENTRY.createdAt,
                manuallyPinned: true,
              },
            ],
            log: [PINNED_ENTRY],
            hasRecoveryBreak: false,
            updatedAt: null,
          });

          expect(yield* envB.takeRosterSync).toEqual([SIGNED_ENTRY_1, SIGNED_ENTRY_2]);
        }).pipe(Effect.provide(relayLayer));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "seeds outgoing relay from the Mac local roster on startup and local changes (A8)",
    () =>
      Effect.gen(function* () {
        const envB = yield* makeFakeEnv({
          environmentId: ENV_B,
          signedMessages: true,
          initialRoster: EMPTY_IDENTITY_ROSTER_SNAPSHOT,
          initialOverrides: { overrides: [] },
        });
        const localChanges = yield* Queue.unbounded<void>();
        let localLog: ReadonlyArray<SignedRosterEntry> = [SIGNED_ENTRY_1];
        const relayLayer = IdentityRelay.layer({
          isActive: Effect.succeed(true),
          localRosterChanges: Stream.fromQueue(localChanges),
          getLocalRoster: Effect.sync(() => ({
            ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
            log: [PINNED_ENTRY, ...localLog],
          })),
        }).pipe(Layer.provide(makeRegistryLayer([envB])));

        yield* Effect.gen(function* () {
          yield* IdentityRelay.IdentityRelay;
          expect(yield* envB.takeRosterSync).toEqual([SIGNED_ENTRY_1]);

          localLog = [SIGNED_ENTRY_1, SIGNED_ENTRY_2];
          yield* Queue.offer(localChanges, undefined);
          expect(yield* envB.takeRosterSync).toEqual([SIGNED_ENTRY_2]);
        }).pipe(Effect.provide(relayLayer));
      }).pipe(Effect.scoped),
  );

  it.effect("follows a replacement supervisor registered under the same environmentId (A8)", () =>
    Effect.gen(function* () {
      const envA = yield* makeFakeEnv({
        environmentId: ENV_A,
        signedMessages: true,
        initialRoster: { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log: [PINNED_ENTRY, SIGNED_ENTRY_1] },
        initialOverrides: { overrides: [] },
      });
      const envB1 = yield* makeFakeEnv({
        environmentId: ENV_B,
        signedMessages: true,
        initialRoster: EMPTY_IDENTITY_ROSTER_SNAPSHOT,
        initialOverrides: { overrides: [] },
      });
      const envB2 = yield* makeFakeEnv({
        environmentId: ENV_B,
        signedMessages: true,
        initialRoster: EMPTY_IDENTITY_ROSTER_SNAPSHOT,
        initialOverrides: { overrides: [] },
      });

      const byId = new Map<EnvironmentId, EnvironmentSupervisor.EnvironmentSupervisor["Service"]>([
        [ENV_A, envA.supervisor],
        [ENV_B, envB1.supervisor],
      ]);
      const entriesRef = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
        new Map(byId),
      );
      const registryLayer = Layer.mergeAll(
        Layer.succeed(EnvironmentSessions.EnvironmentSessions, {
          authorize: () => Effect.void,
        } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            entries: entriesRef,
            run: (id, effect) => {
              const supervisor = byId.get(id);
              if (supervisor === undefined) return Effect.die(`Unknown ${id}`);
              return Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              );
            },
            runStream: (id, stream) => {
              const supervisor = byId.get(id);
              if (supervisor === undefined) return Stream.die(`Unknown ${id}`);
              return Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              );
            },
          } satisfies Pick<
            EnvironmentRegistry.EnvironmentRegistry["Service"],
            "run" | "runStream"
          > & {
            entries: typeof entriesRef;
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
      );

      const relayLayer = IdentityRelay.layer({
        isActive: Effect.succeed(true),
      }).pipe(Layer.provide(registryLayer));

      yield* Effect.gen(function* () {
        yield* IdentityRelay.IdentityRelay;
        expect(yield* envB1.takeRosterSync).toEqual([SIGNED_ENTRY_1]);

        byId.set(ENV_B, envB2.supervisor);
        yield* SubscriptionRef.set(entriesRef, new Map(byId));
        expect(yield* envB2.takeRosterSync).toEqual([SIGNED_ENTRY_1]);
      }).pipe(Effect.provide(relayLayer));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "delivers replace key-add before key-remove in one batch to a machine that connects later and after an app restart (v6 Replace)",
    () =>
      Effect.gen(function* () {
        const replaceAdd: SignedRosterEntry = {
          kind: "key-add",
          pinned: false,
          person: "Mira",
          github: ["mira-example"],
          role: "person",
          publicKey:
            "-----BEGIN PGP PUBLIC KEY BLOCK-----\npub-new\n-----END PGP PUBLIC KEY BLOCK-----",
          signedBy: "A".repeat(40),
          armored: "-----BEGIN PGP SIGNATURE-----\nADD\n=AAAA\n-----END PGP SIGNATURE-----",
          createdAt: "2026-12-25T14:00:00.000Z",
        };
        const replaceRemove: SignedRosterEntry = {
          kind: "key-remove",
          pinned: false,
          person: "Mira",
          github: ["mira-example"],
          role: "person",
          publicKey: PINNED_ENTRY.publicKey,
          signedBy: "A".repeat(40),
          armored: "-----BEGIN PGP SIGNATURE-----\nREM\n=BBBB\n-----END PGP SIGNATURE-----",
          createdAt: "2026-12-25T14:00:00.001Z",
        };

        const persistedLocalRoster: IdentityRosterSnapshot = {
          ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
          log: [PINNED_ENTRY, replaceRemove, replaceAdd],
        };

        const envOffline = yield* makeFakeEnv({
          environmentId: ENV_A,
          signedMessages: true,
          initialRoster: { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log: [PINNED_ENTRY] },
          initialOverrides: { overrides: [] },
        });
        const envAfterRestart = yield* makeFakeEnv({
          environmentId: ENV_B,
          signedMessages: true,
          initialRoster: { ...EMPTY_IDENTITY_ROSTER_SNAPSHOT, log: [PINNED_ENTRY] },
          initialOverrides: { overrides: [] },
        });

        const byId = new Map<
          EnvironmentId,
          EnvironmentSupervisor.EnvironmentSupervisor["Service"]
        >();
        const entriesRef = yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, unknown>>(
          new Map(byId),
        );
        const makeDynamicRegistry = () =>
          Layer.mergeAll(
            Layer.succeed(EnvironmentSessions.EnvironmentSessions, {
              authorize: () => Effect.void,
            } as unknown as EnvironmentSessions.EnvironmentSessions["Service"]),
            Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              EnvironmentRegistry.EnvironmentRegistry.of({
                entries: entriesRef,
                run: (id, effect) => {
                  const supervisor = byId.get(id);
                  if (supervisor === undefined) return Effect.die(`Unknown ${id}`);
                  return Effect.provideService(
                    effect,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  );
                },
                runStream: (id, stream) => {
                  const supervisor = byId.get(id);
                  if (supervisor === undefined) return Stream.die(`Unknown ${id}`);
                  return Stream.provideService(
                    stream,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  );
                },
              } satisfies Pick<
                EnvironmentRegistry.EnvironmentRegistry["Service"],
                "run" | "runStream"
              > & {
                entries: typeof entriesRef;
              } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            ),
          );

        const localChanges = yield* Queue.unbounded<void>();
        let localSnapshot: IdentityRosterSnapshot = {
          ...EMPTY_IDENTITY_ROSTER_SNAPSHOT,
          log: [PINNED_ENTRY],
        };
        const firstRunLayer = IdentityRelay.layer({
          isActive: Effect.succeed(true),
          localRosterChanges: Stream.fromQueue(localChanges),
          getLocalRoster: Effect.sync(() => localSnapshot),
        }).pipe(Layer.provide(makeDynamicRegistry()));

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* IdentityRelay.IdentityRelay;
            localSnapshot = persistedLocalRoster;
            yield* Queue.offer(localChanges, undefined);

            byId.set(ENV_A, envOffline.supervisor);
            yield* SubscriptionRef.set(entriesRef, new Map(byId));
            const batchForOffline = yield* envOffline.takeRosterSync;
            expect(batchForOffline).toEqual([replaceAdd, replaceRemove]);
            expect(envOffline.receivedRosterSyncs).toHaveLength(1);
          }).pipe(Effect.provide(firstRunLayer)),
        );

        const restartLayer = IdentityRelay.layer({
          isActive: Effect.succeed(true),
          getLocalRoster: Effect.succeed(persistedLocalRoster),
        }).pipe(Layer.provide(makeRegistryLayer([envAfterRestart])));

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* IdentityRelay.IdentityRelay;
            const batchAfterRestart = yield* envAfterRestart.takeRosterSync;
            expect(batchAfterRestart).toEqual([replaceAdd, replaceRemove]);
            expect(envAfterRestart.receivedRosterSyncs).toHaveLength(1);
          }).pipe(Effect.provide(restartLayer)),
        );
      }).pipe(Effect.scoped),
  );
});
