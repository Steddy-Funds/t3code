import { NodeHttpServer } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import {
  ComputeAdapterId,
  ComputeGrantId,
  ComputeJobId,
  ComputeProviderInstanceId,
  ComputeTargetId,
  ComputeWorkspaceId,
  ThreadId,
  type ComputeAdapter,
  type ComputeSandboxTarget,
  type ComputeWorkerRequest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as ComputeStore from "../compute/ComputeStore.ts";
import { failure, fingerprint, lentAdapterId, operationId } from "../compute/Core.ts";
import type { ComputeAuthority, ComputeLender, ComputeTransport } from "../compute/ComputePorts.ts";
import { rawTarget } from "../compute/Policy.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Relay from "./PeerComputeRelay.ts";
import { routes } from "./computeHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const box = descriptorOf("adapter-box", "Box", {
  computeAdapterV1: true,
  computeLendsV1: true,
});
const { environmentId } = box;
const targetId = ComputeTargetId.make("worker");
const adapter: ComputeAdapter = {
  adapterId: ComputeAdapterId.make(`boat:${environmentId}`),
  environmentId,
  name: "Boat",
  linkId: null,
  provider: "boat",
  instanceId: ComputeProviderInstanceId.make("boat"),
  enabled: true,
  revision: 1,
  capabilities: ["inventory", "create", "stop"],
};
const made: ComputeSandboxTarget = {
  kind: "sandbox",
  targetId: ComputeTargetId.make("made"),
  generation: 1,
  adapterId: adapter.adapterId,
  environmentId,
  provider: "boat",
  resourceId: "made",
  name: "Made",
  product: "small",
  status: "running",
  channelReady: true,
  lastPingAtMs: null,
  expiresAtMs: 60_000,
  sample: null,
  cost: { kind: "metered", rateRevision: 1, hourlyMicros: 1, validUntilMs: 60_000 },
};

const pair = Effect.fn(function* (peerBox = box) {
  const calls: string[] = [];
  const finished = yield* Deferred.make<void>();
  const hub = yield* Deferred.make<ComputeStore.ComputeStore["Service"]>();
  const drivers: ComputeTransport = {
    enrolled: () => Effect.succeed(adapter),
    inventory: () =>
      Effect.sync(() => {
        calls.push("list");
        return [];
      }),
    create: () =>
      Effect.sync(() => {
        calls.push("create");
        return made;
      }),
    recover: () => Effect.die("unexpected provisioning"),
    stop: (_, { targetId }) =>
      targetId === "refused"
        ? Effect.fail(failure("denied", "permission"))
        : Effect.sync(() => {
            calls.push("stop");
          }).pipe(Effect.andThen(Deferred.await(finished))),
    extend: (_, { targetId }, validUntilMs) =>
      Effect.sync(() => {
        calls.push(`extend ${targetId} ${validUntilMs}`);
        return Math.min(validUntilMs, 5);
      }),
    channel: () => Effect.die("unexpected worker access"),
  };
  const lender: ComputeLender = {
    transport: () => ({
      ...drivers,
      enrolled: () => Effect.succeed({ ...adapter, adapterId: lentAdapterId(environmentId) }),
    }),
    older: () => drivers,
    lent: (link) => Effect.succeed({ link, allowed: false, providers: [] }),
  };
  const peer = yield* servePeer(
    peerBox,
    Layer.empty,
    routes(
      Effect.gen(function* () {
        const store = yield* ComputeStore.ComputeStore;
        yield* Deferred.succeed(hub, store);
        return {
          environmentId,
          store,
          lender,
          raw: () =>
            Effect.succeed({
              request: ({ command }) => {
                calls.push(command.kind);
                return command.kind === "inspect"
                  ? Effect.succeed({
                      kind: "job",
                      jobId: command.jobId,
                      status: { state: "unknown" },
                    })
                  : Effect.fail(failure("unsupported_surface"));
              },
              events: () => Stream.fail(failure("unsupported_surface")),
              tunnel: () => Stream.fail(failure("unsupported_surface")),
            }),
        };
      }),
    ).pipe(Layer.provide(ComputeStore.layer.pipe(Layer.provide(Sqlite.layerMemory)))),
  );
  const ctx = yield* Layer.build(
    Relay.layer.pipe(
      Layer.provideMerge(layerLinkingEnvironment(descriptorOf("main", "Main"))),
      Layer.provide(FetchHttpClient.layer),
    ),
  );
  return {
    peer,
    calls,
    finished,
    store: Deferred.await(hub),
    links: Context.get(ctx, PeerLinks.PeerLinks),
    relay: Context.get(ctx, Relay.PeerComputeRelay),
  };
});

it.effect(
  "negotiates a separate adapter on a real loopback peer link and deduplicates a stop on that peer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { peer, calls, finished, store: peerStore, links, relay } = yield* pair();
        yield* linkTo(links, peer, "full-access");
        const enrolled = yield* relay.enrolled(environmentId, adapter.adapterId);
        assert.isString(enrolled.linkId);
        const route = {
          adapter: enrolled,
          operationId: operationId(),
          namespace: fingerprint(["agent"]),
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };
        assert.deepEqual(yield* relay.inventory(route), []);
        assert.deepEqual(calls, ["list"]);
        // An older server can't read this request, so it isn't sent there.
        const refused = yield* relay
          .extend(route, { targetId, generation: 1 }, 5)
          .pipe(Effect.flip);
        assert.equal(refused.code, "unsupported_surface");
        const stop = { ...route, operationId: operationId() };
        const target = { targetId, generation: 1 };
        // The peer answers at once and sends the result later, however long the provider takes.
        const { url, token } = yield* links.resolve(environmentId);
        const { adapter: _, ...rest } = stop;
        const early = yield* HttpClientRequest.post(url + Relay.PEER_COMPUTE_PATH).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
          HttpClientRequest.bodyJsonUnsafe({
            ...rest,
            version: 1,
            environmentId,
            adapterId: adapter.adapterId,
            command: { kind: "stop", target },
          }),
          HttpClient.execute,
          Effect.provide(FetchHttpClient.layer),
        );
        assert.equal(early.status, 200);
        yield* Deferred.succeed(finished, undefined);
        assert.deepInclude(yield* early.json, { kind: "result", result: { kind: "stopping" } });
        yield* relay.stop(stop, target);
        assert.deepEqual(calls, ["list", "stop"]);
        assert.equal(
          (yield* relay.stop(stop, { ...target, generation: 2 }).pipe(Effect.flip)).code,
          "request_conflict",
        );
        const auto = { ...stop, operationId: operationId(), runtimeMode: "auto" as const };
        yield* relay.stop(auto, target);
        assert.deepEqual(calls, ["list", "stop", "stop"]);
        // An older peer refuses Auto as a permission. Only its update helps.
        const old = { ...target, targetId: ComputeTargetId.make("refused") };
        for (const [runtimeMode, code] of [
          ["auto", "unsupported_surface"],
          ["full-access", "denied"],
        ] as const)
          assert.equal(
            (yield* relay
              .stop({ ...stop, operationId: operationId(), runtimeMode }, old)
              .pipe(Effect.flip)).code,
            code,
          );
        const store = yield* peerStore;
        const make = () => {
          const id = operationId();
          return relay.create(
            { ...route, operationId: id },
            {
              operationId: id,
              adapterId: adapter.adapterId,
              product: "small",
              resources: { cpuMillicores: 1, memoryBytes: 1, diskBytes: 1 },
              ttlSeconds: 60,
              maxCostMicros: 1,
              validUntilMs: 60_000,
              policyRevision: 1,
            },
          );
        };
        yield* store.adapters.insert(adapter);
        assert.deepEqual(yield* make(), made);
        const lent = yield* store.operations.lent(adapter.adapterId, 0);
        assert.deepEqual(
          lent.map(({ value }) => [value.createdTarget?.name, value.lentTo?.machine]),
          [["Made", "Main"]],
        );
        yield* store.adapters.replace({ ...adapter, off: true }, 1);
        assert.equal((yield* make().pipe(Effect.flip)).code, "unsupported_surface");
        assert.deepEqual(calls, ["list", "stop", "stop", "create"]);
        assert.lengthOf(yield* store.operations.lent(adapter.adapterId, 0), 1);
        yield* links.unlink(environmentId);
        // Nothing is there for this machine any more, which isn't the same as no answer.
        assert.isNull(yield* relay.linkId(environmentId));
        assert.deepEqual(yield* relay.inventory(route), []);
        yield* linkTo(links, peer, "full-access");
        assert.equal((yield* relay.inventory(route).pipe(Effect.flip)).code, "denied");
        assert.deepEqual(calls, ["list", "stop", "stop", "create"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("gives a sandbox on the peer more time, and only with full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const capabilities = { computeAdapterV1: true, computeExtendV1: true };
      const { peer, calls, links, relay } = yield* pair(
        descriptorOf("adapter-box", "Box", capabilities),
      );
      yield* linkTo(links, peer, "full-access");
      const route = {
        adapter: yield* relay.enrolled(environmentId, adapter.adapterId),
        operationId: operationId(),
        namespace: fingerprint(["agent"]),
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      const target = { targetId, generation: 1 };
      assert.equal(yield* relay.extend(route, target, 7), 5);
      const planning = { ...route, interactionMode: "plan" as const };
      assert.equal((yield* relay.extend(planning, target, 6).pipe(Effect.flip)).code, "denied");
      assert.deepEqual(calls, ["extend worker 7"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs a command on the peer itself until its grant ends, and never opens a tunnel", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer, calls, links, relay } = yield* pair();
      yield* linkTo(links, peer, "full-access");
      const { url, token, incarnation } = yield* links.resolve(environmentId);
      const target = rawTarget(environmentId, incarnation ?? "", "Box");
      const threadId = ThreadId.make("thread");
      const authority: ComputeAuthority = {
        threadId,
        namespace: fingerprint(["agent"]),
        runtimeMode: "full-access",
        interactionMode: "default",
        policyRevision: 1,
        grants: [
          {
            grantId: ComputeGrantId.make("grant"),
            threadId,
            issuer: "person",
            revision: 1,
            scope: { kind: "raw", target, roots: ["/work"], operations: ["exec"] },
            expiresAtMs: 1,
            revokedAtMs: null,
          },
        ],
      };
      const jobId = ComputeJobId.make("job");
      const request: ComputeWorkerRequest = {
        version: 1,
        operationId: operationId(),
        target: { targetId: target.targetId, generation: target.generation },
        context: {
          threadId,
          bindingRevision: 0,
          policyRevision: 1,
          workspaceId: ComputeWorkspaceId.make("workspace"),
          roots: ["/work"],
        },
        command: { kind: "inspect", jobId },
      };
      const channel = yield* relay.raw(authority, target);
      assert.deepEqual(yield* channel.request(request), {
        kind: "job",
        jobId,
        status: { state: "unknown" },
      });
      const message = JSON.stringify(yield* Relay.rawEnvelope(authority, target, request));
      const tunnel = yield* HttpClientRequest.post(url + Relay.PEER_COMPUTE_PATH).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        HttpClientRequest.setHeader(Relay.TUNNEL_HEADER, Base64Url.encode(message)),
        HttpClient.execute,
        Effect.provide(FetchHttpClient.layer),
      );
      assert.equal(tunnel.status, 400);
      yield* TestClock.adjust(1);
      assert.equal((yield* channel.request(request).pipe(Effect.flip)).reason, "grant");
      assert.deepEqual(calls, ["inspect"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lets an ordinary link use what the machine lends, and discover no other adapter", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer, calls, links, relay } = yield* pair();
      yield* linkTo(links, peer, "auto");
      assert.equal(
        (yield* relay.enrolled(environmentId, adapter.adapterId).pipe(Effect.flip)).reason,
        "link",
      );
      const lent = yield* relay.enrolled(environmentId, lentAdapterId(environmentId));
      assert.isFalse((yield* relay.lent(lent)).allowed);
      const route = {
        adapter: lent,
        operationId: operationId(),
        namespace: fingerprint(["agent"]),
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
      };
      assert.deepEqual(yield* relay.inventory(route), []);
      assert.deepEqual(calls, ["list"]);
      const { url, token } = yield* links.resolve(environmentId);
      const { adapter: _, ...rest } = route;
      const refused = yield* HttpClientRequest.post(url + Relay.PEER_COMPUTE_PATH).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        HttpClientRequest.bodyJsonUnsafe({
          ...rest,
          version: 1,
          environmentId,
          adapterId: adapter.adapterId,
          command: { kind: "inventory" },
        }),
        HttpClient.execute,
        Effect.provide(FetchHttpClient.layer),
      );
      assert.equal(refused.status, 403);
      assert.deepEqual(calls, ["list"]);
      const [session] = yield* peer.linkedSessions;
      yield* peer.auth.revokeSession(session!.sessionId);
      assert.deepEqual(yield* relay.inventory(route), []);
      assert.isNull(yield* relay.linkId(environmentId));
      assert.deepEqual(calls, ["list"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
