import {
  EnvironmentHttpApi,
  type EnvironmentId,
  type PeerLinkIdentitySyncPayload,
  type PeerLinkIdentitySyncResponse,
  type OverrideRecord,
  type Sha256Hex,
  type SignedRosterEntry,
} from "@t3tools/contracts";
import { rosterEntryContentHash } from "@t3tools/shared/signatureVerify";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { sha256Hex } from "@t3tools/shared/signedText";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { API_MAX_BODY_BYTES } from "../http.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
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
      readonly peerOverridesRejected: number;
    }
  | {
      readonly environmentId: EnvironmentId;
      readonly status:
        | "unsupported"
        | "unreachable"
        | "disabled"
        | "refused"
        | "invalid_response"
        | "storage_error";
    };

export class PeerIdentitySync extends Context.Service<
  PeerIdentitySync,
  {
    readonly syncPeer: (environmentId: EnvironmentId) => Effect.Effect<PeerIdentitySyncOutcome>;
    readonly syncAll: Effect.Effect<ReadonlyArray<PeerIdentitySyncOutcome>>;
    readonly start: Effect.Effect<void, never, never>;
  }
>()("t3/peer/PeerIdentitySync") {}

const rosterRecords = Effect.fn("PeerIdentitySync.rosterRecords")(function* (
  roster: IdentityRoster.IdentityRoster["Service"],
) {
  const current = yield* roster.current;
  const records = new Map<Sha256Hex, SignedRosterEntry>();
  for (const entry of current.log)
    if (!entry.pinned) records.set(rosterEntryContentHash(entry), entry);
  return records;
});
const overrideRecords = Effect.fn("PeerIdentitySync.overrideRecords")(function* (
  overrides: Overrides.Overrides["Service"],
) {
  const current = yield* Stream.runHead(overrides.changes);
  const records = new Map<Sha256Hex, OverrideRecord>();
  if (Option.isSome(current))
    for (const record of current.value.overrides)
      records.set(sha256Hex(stableStringify(record)), record);
  return records;
});
const receiveOverrides = (
  overrides: Overrides.Overrides["Service"],
  items: ReadonlyArray<OverrideRecord>,
) =>
  overrides.sync(items).pipe(
    Effect.catchIf(
      (error) => error.code === "not_available",
      () => Effect.succeed({ added: 0, rejected: items.length }),
    ),
  );
function selectPage<A>(records: ReadonlyMap<Sha256Hex, A>, hashes: readonly Sha256Hex[]) {
  const items: A[] = [];
  let bytes = 0;
  for (const [index, hash] of hashes.entries()) {
    const record = records.get(hash);
    if (record === undefined) continue;
    bytes += Buffer.byteLength(stableStringify(record)) + 1;
    if (items.length && bytes > API_MAX_BODY_BYTES / 2) return { items, processedHashes: index };
    items.push(record);
  }
  return { items, processedHashes: hashes.length };
}
export const answerExchange = Effect.fn("PeerIdentitySync.answerExchange")(function* (
  roster: IdentityRoster.IdentityRoster["Service"],
  overrides: Overrides.Overrides["Service"],
  input: PeerLinkIdentitySyncPayload,
) {
  const requested = input.requestedHashes;
  if (input.section === "overrides") {
    const rejectedOverrides = input.overrides.length
      ? (yield* receiveOverrides(overrides, input.overrides)).rejected
      : 0;
    if (requested?.length === 0) return { rosterEntries: [], overrides: [], rejectedOverrides };
    const records = yield* overrideRecords(overrides);
    const page = selectPage(records, requested ?? []);
    return {
      rosterEntries: [],
      overrides: page.items,
      rejectedOverrides,
      ...(page.processedHashes ? { processedHashes: page.processedHashes } : {}),
      ...(requested ? {} : { hashes: [...records.keys()] }),
    };
  }
  if (input.rosterEntries.length) yield* roster.sync(input.rosterEntries);
  const records = yield* rosterRecords(roster);
  const rejectedRosterHashes = input.rosterEntries
    .map(rosterEntryContentHash)
    .filter((hash) => !records.has(hash));
  const page = selectPage(records, requested ?? []);
  return {
    rosterEntries: page.items,
    ...(page.processedHashes ? { processedHashes: page.processedHashes } : {}),
    overrides: [],
    rejectedRosterHashes,
    ...(requested ? {} : { hashes: [...records.keys()] }),
  };
});

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const roster = yield* IdentityRoster.IdentityRoster;
  const overrides = yield* Overrides.Overrides;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const locks = new Map<EnvironmentId, Semaphore.Semaphore>();
  const exchange = Effect.fn("PeerIdentitySync.exchange")(function* (environmentId: EnvironmentId) {
    const peer = yield* links.resolve(environmentId);
    if (!peer.capabilities.linkIdentitySync)
      return { environmentId, status: "unsupported" as const };
    const api = yield* HttpApiClient.make(PeerLinkIdentitySyncApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
    );
    const send = Effect.fn("PeerIdentitySync.send")(function* (
      payload: PeerLinkIdentitySyncPayload,
    ) {
      const [data, response] = yield* api.peerLink
        .identitySync({
          headers: { authorization: `Bearer ${peer.token}` },
          payload,
          responseMode: "decoded-and-response",
        })
        .pipe(Effect.timeout("30 seconds"));
      const renewed = Option.flatMap(
        Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
        DateTime.make,
      );
      if (Option.isSome(renewed)) yield* links.recordExpiry(environmentId, renewed.value);
      return data;
    });
    let rosterAdded = 0,
      rosterRejected = 0,
      overridesAdded = 0,
      overridesRejected = 0,
      peerOverridesRejected = 0;
    const peerRejectedHashes: Sha256Hex[] = [];
    for (const section of ["roster", "overrides"] as const) {
      const inventory = yield* send({ section, rosterEntries: [], overrides: [] });
      const remote = new Set(inventory.hashes);
      const entries =
        section === "roster"
          ? yield* rosterRecords(roster)
          : new Map<Sha256Hex, SignedRosterEntry>();
      const notices =
        section === "overrides"
          ? yield* overrideRecords(overrides)
          : new Map<Sha256Hex, OverrideRecord>();
      const local = section === "roster" ? entries : notices;
      const outgoing = [...local.keys()].filter((hash) => !remote.has(hash));
      const incoming = [...remote].filter((hash) => !local.has(hash));
      const size = section === "roster" ? 500 : 100;
      let sent = 0;
      let received = 0;
      while (sent < outgoing.length || received < incoming.length) {
        const hashes = outgoing.slice(sent, sent + size);
        const requestedHashes = incoming.slice(received, received + size);
        const rosterPage = selectPage(entries, section === "roster" ? hashes : []);
        const overridePage = selectPage(notices, section === "overrides" ? hashes : []);
        const response: PeerLinkIdentitySyncResponse = yield* send({
          section,
          requestedHashes,
          rosterEntries: rosterPage.items,
          overrides: overridePage.items,
        });
        sent += rosterPage.processedHashes + overridePage.processedHashes;
        received += Math.min(
          response.processedHashes ?? requestedHashes.length,
          requestedHashes.length,
        );
        peerOverridesRejected += response.rejectedOverrides ?? 0;
        if (section === "roster") {
          peerRejectedHashes.push(...(response.rejectedRosterHashes ?? []));
          if (response.rosterEntries.length) {
            const result = yield* roster.sync(response.rosterEntries);
            rosterAdded += result.added;
            rosterRejected += result.rejected;
          }
        } else if (response.overrides.length) {
          const result = yield* receiveOverrides(overrides, response.overrides);
          overridesAdded += result.added;
          overridesRejected += result.rejected;
        }
      }
    }
    return {
      environmentId,
      status: "synced" as const,
      rosterAdded,
      rosterRejected,
      overridesAdded,
      overridesRejected,
      peerOverridesRejected,
      peerRejectedHashes,
    };
  });
  const syncPeer: PeerIdentitySync["Service"]["syncPeer"] = Effect.fn("PeerIdentitySync.syncPeer")(
    function* (environmentId) {
      if (links.disabled !== undefined) return { environmentId, status: "disabled" as const };
      let lock = locks.get(environmentId);
      if (!lock) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(environmentId, lock);
      }
      return yield* exchange(environmentId).pipe(
        lock.withPermits(1),
        Effect.catch((error) => {
          const status =
            error._tag === "TimeoutError" ||
            error._tag === "PeerLinkError" ||
            (error._tag === "HttpClientError" && error.reason._tag === "TransportError")
              ? ("unreachable" as const)
              : error._tag === "IdentityError"
                ? ("storage_error" as const)
                : error._tag === "EnvironmentHttpForbiddenError" ||
                    error._tag === "EnvironmentHttpUnauthorizedError" ||
                    error._tag === "EnvironmentHttpInternalServerError"
                  ? ("refused" as const)
                  : ("invalid_response" as const);
          const report =
            status === "unreachable"
              ? Effect.void
              : Effect.logWarning("Identity exchange failed.", {
                  environmentId,
                  status,
                  error: error._tag,
                });
          return report.pipe(Effect.as({ environmentId, status }));
        }),
      );
    },
  );
  const syncAll: PeerIdentitySync["Service"]["syncAll"] = Effect.gen(function* () {
    if (links.disabled !== undefined) return [];
    const peers = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    return yield* Effect.forEach(peers, (peer) => syncPeer(peer.environmentId), { concurrency: 4 });
  });
  const start = Effect.gen(function* () {
    if (links.disabled !== undefined) return;
    if (links.linkedChanges)
      yield* links.linkedChanges.pipe(Stream.runForEach(syncPeer), Effect.forkIn(scope));
    yield* roster.changes.pipe(
      Stream.drop(1),
      Stream.runForEach(() => syncAll),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* overrides.changes.pipe(
      Stream.drop(1),
      Stream.runForEach(() => syncAll),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    yield* syncAll.pipe(Effect.repeat(Schedule.spaced("5 minutes")), Effect.forkIn(scope));
  });
  return PeerIdentitySync.of({ syncPeer, syncAll, start });
});
export const layer = Layer.effect(PeerIdentitySync, make);
