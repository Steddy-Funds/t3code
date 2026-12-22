import { NodeHttpServer } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import {
  ComputeAdapterId,
  ComputeProviderInstanceId,
  ComputeTargetId,
  type ComputeAdapter,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ComputeStore from "../compute/ComputeStore.ts";
import { failure, fingerprint, operationId } from "../compute/Core.ts";
import type { ComputeTransport } from "../compute/ComputePorts.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Relay from "./PeerComputeRelay.ts";
import { routes } from "./computeHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const box = descriptorOf("adapter-box", "Box", { computeAdapterV1: true });
const { environmentId } = box;
const adapter: ComputeAdapter = {
  adapterId: ComputeAdapterId.make(`boat:${environmentId}`),
  environmentId,
  name: "Boat",
  linkId: null,
  provider: "boat",
  instanceId: ComputeProviderInstanceId.make("boat"),
  enabled: true,
  revision: 1,
  capabilities: ["inventory", "stop"],
};

const pair = Effect.gen(function* () {
  const calls: string[] = [];
  const finished = yield* Deferred.make<void>();
  const drivers: ComputeTransport = {
    enrolled: () => Effect.succeed(adapter),
    inventory: () =>
      Effect.sync(() => {
        calls.push("list");
        return [];
      }),
    create: () => Effect.die("unexpected provisioning"),
    recover: () => Effect.die("unexpected provisioning"),
    stop: () =>
      Effect.sync(() => {
        calls.push("stop");
      }).pipe(Effect.andThen(Deferred.await(finished))),
    channel: () => Effect.die("unexpected worker access"),
  };
  const peer = yield* servePeer(
    box,
    Layer.empty,
    routes(
      Effect.gen(function* () {
        return {
          environmentId,
          store: yield* ComputeStore.ComputeStore,
          drivers,
          raw: () => Effect.fail(failure("unsupported_surface")),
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
    links: Context.get(ctx, PeerLinks.PeerLinks),
    relay: Context.get(ctx, Relay.PeerComputeRelay),
  };
});

it.effect(
  "negotiates a separate adapter on a real loopback peer link and deduplicates a stop on that peer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { peer, calls, finished, links, relay } = yield* pair;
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
        const stop = { ...route, operationId: operationId() };
        const target = { targetId: ComputeTargetId.make("worker"), generation: 1 };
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
        yield* links.unlink(environmentId);
        yield* linkTo(links, peer, "full-access");
        assert.equal((yield* relay.inventory(route).pipe(Effect.flip)).code, "denied");
        assert.deepEqual(calls, ["list", "stop"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("rejects an ordinary link before adapter discovery", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { peer, calls, links, relay } = yield* pair;
      yield* linkTo(links, peer, "auto");
      assert.equal(
        (yield* relay.enrolled(environmentId, adapter.adapterId).pipe(Effect.flip)).reason,
        "link",
      );
      assert.deepEqual(calls, []);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
