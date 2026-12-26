import { NodeHttpServer } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type ManagedPolicySummary,
  type OverrideRecord,
  type IdentityOverridesSnapshot,
} from "@t3tools/contracts";
import { signRosterEntry } from "@t3tools/shared/signatureVerify.testkit";
import * as Effect from "effect/Effect";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpBody from "effect/http/HttpBody";
import { Toolkit } from "effect/ai";
import * as Roster from "../identity/IdentityRoster.ts";
import * as Overrides from "../identity/Overrides.ts";
import { at, clock, key, entry, signed, text } from "../identity/signing.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as Sync from "./PeerIdentitySync.ts";
import { servePeer, linkTo, descriptorOf, layerLinkingEnvironment } from "./PeerLinks.testkit.ts";

const box = descriptorOf("environment:box", "Box", { linkIdentitySync: true });
const tools = Toolkit.make();
const makeIdentity = Effect.gen(function* () {
  const ctx = yield* Layer.build(Roster.layer.pipe(Layer.provide(Sqlite.layerMemory), Layer.fresh));
  const roster = Context.get(ctx, Roster.IdentityRoster);
  const snapshot = yield* SubscriptionRef.make<IdentityOverridesSnapshot>({ overrides: [] });
  const sizes: number[] = [];
  const received = yield* Queue.unbounded<number>();
  const base = yield* Layer.build(Overrides.layerStub);
  const overrides = Overrides.Overrides.of({
    ...Context.get(base, Overrides.Overrides),
    changes: SubscriptionRef.changes(snapshot),
    sync: Effect.fn("Test.sync")(function* (items) {
      const known = (yield* SubscriptionRef.get(snapshot)).overrides;
      const ids = new Set(known.map((o) => o.by.messageId));
      const added = items.filter((i) => !ids.has(i.by.messageId));
      if (items.length) sizes.push(items.length);
      if (added.length) {
        yield* SubscriptionRef.set(snapshot, { overrides: [...known, ...added] });
        yield* Queue.offer(received, added.length);
      }
      return { added: added.length, rejected: 0 };
    }),
  });
  return { roster, overrides, snapshot, sizes, received };
});
const makePair = Effect.fn("Test.makePair")(function* (
  client: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
  policy?: ManagedPolicySummary,
) {
  const left = yield* makeIdentity;
  const right = yield* makeIdentity;
  const peer = yield* servePeer(
    box,
    McpHttpServer.toolkitRegistration(tools, McpToolAccess.toLayer(tools, {})),
    Layer.empty,
    right,
    policy,
  );
  const context = yield* Layer.build(
    Sync.layer.pipe(
      Layer.provide(Layer.succeed(Roster.IdentityRoster, left.roster)),
      Layer.provide(Layer.succeed(Overrides.Overrides, left.overrides)),
      Layer.provide(client),
      Layer.provideMerge(layerLinkingEnvironment(descriptorOf("environment:here", "Here"))),
    ),
  );
  const links = Context.get(context, PeerLinks.PeerLinks);
  const sync = Context.get(context, Sync.PeerIdentitySync);
  return { left, right, links, sync, peer };
});
const pair = makePair();
const records = Effect.fn("Test.records")(function* (count: number, tag: string) {
  const sig = yield* signed(yield* key("lake"));
  const to = sig.statement.to;
  return Array.from({ length: count }, (_, i): OverrideRecord => {
    const id = MessageId.make(`notice:${tag}:${i}`);
    const target = { ...to, messageId: MessageId.make(`target:${tag}:${i}`) };
    return {
      target,
      by: { ...to, messageId: id },
      how: "withdrawn",
      at: at(13),
      text,
      statement: { ...sig.statement, id, kind: "retract", overrides: target },
      armored: sig.armored,
    };
  });
});

it.effect("only link sessions can exchange signed records, and older peers get no requests", () =>
  Effect.gen(function* () {
    const { links, sync, peer } = yield* pair;
    yield* Ref.set(peer.descriptor, descriptorOf(box.environmentId, "Box"));
    yield* linkTo(links, peer);
    expect((yield* sync.syncPeer(box.environmentId)).status).toBe("unsupported");
    expect(yield* Ref.get(peer.bearers)).toEqual([]);
    const ask = (bearer?: string, origin?: string) =>
      HttpClient.execute(
        HttpClientRequest.post(`${peer.url}/api/peer-link/identity-sync`).pipe(
          HttpClientRequest.setHeaders({
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
            ...(origin ? { origin } : {}),
          }),
          HttpClientRequest.setBody(
            HttpBody.text(JSON.stringify({ rosterEntries: [], overrides: [] }), "application/json"),
          ),
        ),
      ).pipe(
        Effect.map((r) => r.status),
        Effect.provide(FetchHttpClient.layer),
      );
    const agent = yield* peer.auth.issueMcpClientSession({
      label: "Test agent",
      access: "full-access",
      peerLink: false,
      client: { deviceType: "bot" },
    });
    const { token } = yield* links.resolve(box.environmentId);
    expect(yield* ask()).toBe(401);
    expect(yield* ask("invalid")).toBe(401);
    expect(yield* ask(agent.token)).toBe(403);
    expect(yield* ask(token, "https://example.test")).toBe(403);
    expect(yield* ask(token)).toBe(200);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "syncs removals before 1200 overrides, in both directions, without sending known overrides again",
  () =>
    Effect.gen(function* () {
      yield* clock(10);
      const { links, sync, peer, left, right } = yield* pair;
      yield* linkTo(links, peer);
      const a = yield* key("ash");
      const b = yield* key("brook");
      const c = yield* key("clay");
      yield* left.roster.pinFirst(a);
      yield* right.roster.pinFirst(a);
      yield* clock(15);
      yield* left.roster.append(yield* entry(a, b, 11));
      yield* left.roster.append(yield* entry(a, b, 14, "key-remove"));
      yield* right.roster.append(yield* entry(a, c, 12));
      yield* SubscriptionRef.set(left.snapshot, { overrides: yield* records(1200, "left") });
      yield* SubscriptionRef.set(right.snapshot, { overrides: yield* records(2, "right") });
      const result = yield* sync.syncPeer(box.environmentId);
      expect(result.status).toBe("synced");
      expect((yield* right.roster.current).keys.find((k) => k.person === "brook")?.removedAt).toBe(
        at(14),
      );
      expect((yield* left.roster.current).keys.some((k) => k.person === "clay")).toBe(true);
      for (const side of [left, right]) {
        expect((yield* SubscriptionRef.get(side.snapshot)).overrides).toHaveLength(1202);
        expect(Math.max(...side.sizes)).toBeLessThanOrEqual(500);
        side.sizes.length = 0;
      }
      yield* sync.syncPeer(box.environmentId);
      expect([...left.sizes, ...right.sizes]).toEqual([]);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a late pin rejects earlier entries, then accepts newly signed entries", () =>
  Effect.gen(function* () {
    yield* clock(10);
    const { links, sync, peer, left, right } = yield* pair;
    yield* linkTo(links, peer);
    const a = yield* key("ash");
    const b = yield* key("brook");
    yield* left.roster.pinFirst(a);
    yield* clock(12);
    yield* left.roster.append(yield* entry(a, b, 11));
    expect(yield* sync.syncPeer(box.environmentId)).toMatchObject({
      status: "synced",
      peerRejectedHashes: [expect.any(String)],
    });
    expect((yield* right.roster.current).log).toHaveLength(0);
    yield* clock(13);
    yield* right.roster.pinFirst(a);
    expect(yield* sync.syncPeer(box.environmentId)).toMatchObject({
      peerRejectedHashes: [expect.any(String)],
    });
    expect((yield* right.roster.current).keys).toHaveLength(1);
    yield* clock(15);
    yield* left.roster.append(yield* entry(a, b, 14));
    yield* sync.syncPeer(box.environmentId);
    expect((yield* right.roster.current).keys).toHaveLength(2);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a one-way link catches up after downtime and pulls later changes without another local write",
  () =>
    Effect.gen(function* () {
      const { links, sync, peer, left, right } = yield* pair;
      yield* linkTo(links, peer);
      yield* Ref.set(peer.descriptor, descriptorOf("environment:moved", "Moved"));
      yield* SubscriptionRef.set(right.snapshot, { overrides: yield* records(1, "offline") });
      yield* sync.start;
      expect((yield* sync.syncPeer(box.environmentId)).status).toBe("unreachable");
      yield* Ref.set(peer.descriptor, box);
      yield* links.list;
      expect(yield* Queue.take(left.received)).toBe(1);
      yield* sync.syncPeer(box.environmentId);
      yield* SubscriptionRef.set(right.snapshot, { overrides: yield* records(2, "offline") });
      yield* TestClock.adjust("5 minutes");
      expect(yield* Queue.take(left.received)).toBe(1);
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("distinguishes refused and undecodable replies from an offline link", () =>
  Effect.gen(function* () {
    let refusal = true;
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          refusal
            ? Response.json(
                { _tag: "EnvironmentHttpForbiddenError", message: "refused" },
                { status: 403 },
              )
            : Response.json({ broken: true }),
        ),
      ),
    );
    const { links, peer, sync } = yield* makePair(Layer.succeed(HttpClient.HttpClient, client));
    yield* linkTo(links, peer);
    expect((yield* sync.syncPeer(box.environmentId)).status).toBe("refused");
    refusal = false;
    expect((yield* sync.syncPeer(box.environmentId)).status).toBe("invalid_response");
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a new link exchanges the roster and local changes send both kinds of record", () =>
  Effect.gen(function* () {
    yield* clock(10);
    const { left, right, links, sync, peer } = yield* pair;
    const a = yield* key("ash");
    const b = yield* key("brook");
    yield* left.roster.pinFirst(a);
    yield* right.roster.pinFirst(a);
    yield* clock(15);
    yield* left.roster.append(yield* entry(a, b, 11));
    yield* sync.start;
    yield* linkTo(links, peer);
    const waitFor = (removed: boolean) =>
      right.roster.changes.pipe(
        Stream.filter((r) =>
          r.keys.some((k) => k.fingerprint === b.fingerprint && Boolean(k.removedAt) === removed),
        ),
        Stream.runHead,
      );
    yield* waitFor(false);
    yield* left.roster.append(yield* entry(a, b, 14, "key-remove"));
    yield* waitFor(true);
    yield* SubscriptionRef.set(left.snapshot, { overrides: yield* records(1, "push") });
    expect(yield* Queue.take(right.received)).toBe(1);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the receiver's managed policy refuses identity sync even with a link session", () =>
  Effect.gen(function* () {
    const { peer } = yield* makePair(FetchHttpClient.layer, {
      organization: "Test",
      lockedSettings: [],
      limits: { linkedEnvironments: false },
    });
    const session = yield* peer.auth.issueMcpClientSession({
      label: "Test link",
      access: "full-access",
      peerLink: true,
      client: { deviceType: "bot" },
    });
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(`${peer.url}/api/peer-link/identity-sync`).pipe(
        HttpClientRequest.bearerToken(session.token),
        HttpClientRequest.setBody(
          HttpBody.text(JSON.stringify({ rosterEntries: [], overrides: [] }), "application/json"),
        ),
      ),
    ).pipe(Effect.provide(FetchHttpClient.layer));
    expect(response.status).toBe(403);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("identity exchange alone keeps a renewed link usable past the original expiry", () =>
  Effect.gen(function* () {
    const { links, sync, peer } = yield* pair;
    yield* linkTo(links, peer);
    yield* TestClock.adjust("20 days");
    expect((yield* sync.syncPeer(box.environmentId)).status).toBe("synced");
    yield* TestClock.adjust("11 days");
    expect((yield* sync.syncPeer(box.environmentId)).status).toBe("synced");
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("splits large multi-byte overrides below the server body limit in both directions", () =>
  Effect.gen(function* () {
    const { links, sync, peer, left, right } = yield* pair;
    yield* linkTo(links, peer);
    const big = "🍁".repeat(3000);
    for (const [side, tag] of [
      [left, "left"],
      [right, "right"],
    ] as const) {
      const rows = yield* records(100, tag);
      yield* SubscriptionRef.set(side.snapshot, {
        overrides: rows.map((item) => ({ ...item, text: big })),
      });
    }
    expect((yield* sync.syncPeer(box.environmentId)).status).toBe("synced");
    for (const side of [left, right]) {
      expect((yield* SubscriptionRef.get(side.snapshot)).overrides).toHaveLength(200);
      expect(side.sizes.length).toBeGreaterThan(1);
    }
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("retries the same refused entry after its signer is linked to a local root", () =>
  Effect.gen(function* () {
    yield* clock(10);
    const { links, sync, peer, left, right } = yield* pair;
    yield* linkTo(links, peer);
    const a = yield* key("ash");
    const b = yield* key("brook");
    const c = yield* key("clay");
    yield* left.roster.pinFirst(b);
    yield* right.roster.pinFirst(a);
    yield* clock(14);
    yield* left.roster.append(yield* entry(b, c, 13));
    expect(yield* sync.syncPeer(box.environmentId)).toMatchObject({
      peerRejectedHashes: [expect.any(String)],
    });
    yield* clock(15);
    yield* right.roster.append(yield* entry(a, b, 11));
    expect(yield* sync.syncPeer(box.environmentId)).toMatchObject({ peerRejectedHashes: [] });
    expect((yield* right.roster.current).keys).toHaveLength(3);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("syncs a 1 ms self-replacement to a linked server with only the old key pinned", () =>
  Effect.gen(function* () {
    yield* clock(10);
    const { links, sync, peer, left, right } = yield* pair;
    yield* linkTo(links, peer);
    const oldKey = yield* key("ash");
    const newKey = yield* key("ash");
    yield* left.roster.pinFirst(oldKey);
    yield* right.roster.pinFirst(oldKey);
    yield* clock(12);
    const addAt = "2026-01-05T12:00:00.000Z";
    const removeAt = "2026-01-05T12:00:00.001Z";
    const addNew = yield* Effect.promise(() =>
      signRosterEntry(
        {
          kind: "key-add",
          person: newKey.person,
          github: newKey.github,
          role: "person",
          publicKey: newKey.publicKey,
          createdAt: addAt,
          signedBy: oldKey.fingerprint,
        },
        oldKey.privateKey,
        addAt,
      ),
    );
    const removeOld = yield* Effect.promise(() =>
      signRosterEntry(
        {
          kind: "key-remove",
          person: oldKey.person,
          github: oldKey.github,
          role: "person",
          publicKey: oldKey.publicKey,
          createdAt: removeAt,
          signedBy: oldKey.fingerprint,
        },
        oldKey.privateKey,
        removeAt,
      ),
    );
    expect(yield* left.roster.sync([removeOld, addNew])).toMatchObject({ added: 2, rejected: 0 });
    expect(yield* sync.syncPeer(box.environmentId)).toMatchObject({
      status: "synced",
      peerRejectedHashes: [],
    });
    const remote = yield* right.roster.current;
    expect(remote.log).toHaveLength(3);
    expect(
      remote.keys.find((k) => k.fingerprint === newKey.fingerprint)?.removedAt,
    ).toBeUndefined();
    expect(remote.keys.find((k) => k.fingerprint === oldKey.fingerprint)?.removedAt).toBe(removeAt);
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
