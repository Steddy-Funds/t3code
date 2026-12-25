import {
  EnvironmentHttpApi,
  type EnvironmentId,
  type IdentityRosterSnapshot,
  type OverrideRecord,
  type Sha256Hex,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { rosterEntryContentHash } from "@t3tools/shared/signatureVerify";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as IdentityRoster from "../identity/IdentityRoster.ts";
import * as Overrides from "../identity/Overrides.ts";
import * as PeerLinks from "./PeerLinks.ts";

const PeerLinkIdentitySyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

export type PeerIdentitySyncOutcome =
  | {
      readonly environmentId: EnvironmentId;
      readonly status: "synced";
      readonly rosterAdded: number;
      readonly rosterRejected: number;
      readonly peerRejectedHashes: ReadonlyArray<Sha256Hex>;
      readonly overridesAdded: number;
      readonly overridesRejected: number;
    }
  | {
      readonly environmentId: EnvironmentId;
      readonly status: "unsupported" | "unreachable" | "disabled";
    };

export class PeerIdentitySync extends Context.Service<
  PeerIdentitySync,
  {
    readonly syncPeer: (environmentId: EnvironmentId) => Effect.Effect<PeerIdentitySyncOutcome>;
    readonly syncAll: Effect.Effect<ReadonlyArray<PeerIdentitySyncOutcome>>;
    readonly start: Effect.Effect<void, never, never>;
  }
>()("t3/peer/PeerIdentitySync") {}

function readLocalOverrides(
  overrides: Overrides.Overrides["Service"],
): Effect.Effect<ReadonlyArray<OverrideRecord>> {
  return Stream.runHead(overrides.changes).pipe(
    Effect.map(
      Option.match({
        onNone: (): ReadonlyArray<OverrideRecord> => [],
        onSome: (snapshot) => snapshot.overrides,
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<OverrideRecord> => []),
  );
}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const identityRoster = yield* IdentityRoster.IdentityRoster;
  const overrides = yield* Overrides.Overrides;
  const httpClient = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const refusedByPeer = new Map<EnvironmentId, Set<string>>();
  const peerLocks = new Map<EnvironmentId, Semaphore.Semaphore>();

  const lockForPeer = (environmentId: EnvironmentId) =>
    Effect.suspend(() => {
      const existing = peerLocks.get(environmentId);
      if (existing !== undefined) return Effect.succeed(existing);
      return Semaphore.make(1).pipe(
        Effect.tap((sem) =>
          Effect.sync(() => {
            peerLocks.set(environmentId, sem);
          }),
        ),
      );
    });

  const syncPeerUnlocked = Effect.fn("PeerIdentitySync.syncPeer")(function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<PeerIdentitySyncOutcome> {
    if (links.disabled !== undefined) {
      return { environmentId, status: "disabled" };
    }

    const resolved = yield* links.resolve(environmentId).pipe(Effect.option);
    if (Option.isNone(resolved)) {
      return { environmentId, status: "unreachable" };
    }
    const peer = resolved.value;
    if (peer.capabilities.linkIdentitySync !== true) {
      return { environmentId, status: "unsupported" };
    }

    const localRoster = yield* identityRoster.current.pipe(
      Effect.orElseSucceed((): IdentityRosterSnapshot => ({
        keys: [],
        log: [],
        hasRecoveryBreak: false,
        updatedAt: null,
      })),
    );
    const refused = refusedByPeer.get(environmentId);
    const outgoingRosterEntries = localRoster.log.filter(
      (entry): entry is SignedRosterEntry =>
        entry.pinned !== true && !(refused?.has(rosterEntryContentHash(entry)) ?? false),
    );
    const outgoingOverrides = yield* readLocalOverrides(overrides);

    const api = yield* HttpApiClient.make(PeerLinkIdentitySyncApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

    const response = yield* api.peerLink
      .identitySync({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: {
          rosterEntries: outgoingRosterEntries,
          overrides: [...outgoingOverrides],
        },
      })
      .pipe(Effect.timeout(PeerLinks.probeTimeout(peer.url)), Effect.option);

    if (Option.isNone(response)) {
      return { environmentId, status: "unreachable" };
    }

    const peerRejectedHashes = response.value.rejectedRosterHashes ?? [];
    if (peerRejectedHashes.length > 0) {
      let set = refusedByPeer.get(environmentId);
      if (set === undefined) {
        set = new Set<string>();
        refusedByPeer.set(environmentId, set);
      }
      for (const hash of peerRejectedHashes) {
        set.add(hash);
      }
    }

    const rosterSync = yield* identityRoster.sync(response.value.rosterEntries).pipe(
      Effect.orElseSucceed(() => ({
        added: 0,
        rejected: 0,
        roster: localRoster,
      })),
    );

    const overridesSync = yield* overrides.sync(response.value.overrides).pipe(
      Effect.catchIf(
        (error) => error._tag === "IdentityError" && error.code === "not_available",
        () => Effect.succeed({ added: 0, rejected: 0 }),
      ),
      Effect.orElseSucceed(() => ({ added: 0, rejected: 0 })),
    );

    return {
      environmentId,
      status: "synced",
      rosterAdded: rosterSync.added,
      rosterRejected: rosterSync.rejected,
      peerRejectedHashes,
      overridesAdded: overridesSync.added,
      overridesRejected: overridesSync.rejected,
    };
  });

  const syncPeer: PeerIdentitySync["Service"]["syncPeer"] = (environmentId) =>
    lockForPeer(environmentId).pipe(
      Effect.flatMap((sem) => sem.withPermits(1)(syncPeerUnlocked(environmentId))),
    );

  const syncAll: PeerIdentitySync["Service"]["syncAll"] = Effect.gen(function* () {
    if (links.disabled !== undefined) return [];
    const peers = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    return yield* Effect.forEach(peers, (peer) => syncPeer(peer.environmentId), {
      concurrency: 4,
    });
  });

  const start: PeerIdentitySync["Service"]["start"] = Effect.gen(function* () {
    yield* syncAll.pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(scope));

    if (links.linkedChanges !== undefined) {
      yield* links.linkedChanges.pipe(
        Stream.runForEach((environmentId) =>
          Effect.sync(() => {
            refusedByPeer.delete(environmentId);
          }).pipe(Effect.andThen(syncPeer(environmentId)), Effect.ignoreCause({ log: true })),
        ),
        Effect.forkIn(scope),
      );
    }

    yield* identityRoster.changes.pipe(
      Stream.drop(1),
      Stream.runForEach(() => syncAll.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }))),
      Effect.forkIn(scope),
    );

    yield* overrides.changes.pipe(
      Stream.drop(1),
      Stream.runForEach(() => syncAll.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }))),
      Effect.forkIn(scope),
    );
  });

  return PeerIdentitySync.of({
    syncPeer,
    syncAll,
    start,
  });
});

export const layer = Layer.effect(PeerIdentitySync, make);
