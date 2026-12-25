import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2AppThread,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  FAKE_AGENTS_KEY,
  FAKE_CHILD_GATEWAY_URL,
  FAKE_SPARE_KEY,
  FAKE_USER_KEY,
  makeFakeChildKeyGateway,
} from "../../testkit/FakeChildKeyGateway.ts";
import {
  makeMessage,
  makePersistenceLayers,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GatewayKeys from "../gatewayBudget/GatewayKeys.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadUsageService from "../usage/ThreadUsageService.ts";
import * as AppKeys from "./AppKeys.ts";
import * as GatewayChildKeys from "./GatewayChildKeys.ts";
import * as KeyUse from "./KeyUse.ts";
import * as ThreadAppUsage from "./ThreadAppUsage.ts";

const atGateway = ProviderInstanceId.make("codex");
const atOtherAddress = ProviderInstanceId.make("codex-other-address");
const inProject = ProviderInstanceId.make("claude-in-project");
const PROJECT = "/demo/project";
const OTHER_ADDRESS = "https://other-address.example.test";
const NEXT_AGENTS_KEY = "fake-next-agents-key-0123456789";
const offGateway = ProviderInstanceId.make("claude-own-login");
const THREAD = ThreadId.make("thread:app");
const CALL = { usd: 1, tokens: { input: 100, output: 10 } };
const TICK = TestClock.adjust("30 seconds");

const decodeCap = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ cap_usd: Schema.NullOr(Schema.Number) })),
);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

type Gateway = ReturnType<typeof makeFakeChildKeyGateway>;

interface LinkedMachine {
  readonly name: string;
  readonly keyUse: KeyUse.KeyUse["Service"] | null;
}

interface ServerOptions {
  readonly environmentId?: string;
  readonly userKey?: string;
  readonly spareKey?: string;
  readonly turnsUsd?: Readonly<Record<string, number>>;
  readonly linked?: ReadonlyArray<LinkedMachine>;
  readonly agentsKey?: { current: string };
  readonly hasOtherAddress?: boolean;
  readonly isGatewayOnlyInProject?: boolean;
  readonly secretReads?: { failing: number };
}

const layerServer = (
  gateway: Gateway,
  {
    environmentId = "env-one",
    userKey = FAKE_USER_KEY,
    spareKey = FAKE_SPARE_KEY,
    turnsUsd = {},
    linked = [],
    agentsKey = { current: FAKE_AGENTS_KEY },
    hasOtherAddress = false,
    isGatewayOnlyInProject = false,
    secretReads = { failing: 0 },
  }: ServerOptions,
) => {
  const accessAt = (address: string) =>
    Effect.sync(() => ({ url: `${address}/v1`, key: Redacted.make(agentsKey.current) }));
  const layerElsewhere = Layer.mergeAll(
    Layer.succeed(ThreadUsageService.ThreadUsageService, {
      turnsUsd: ({ threadIds }: { readonly threadIds: ReadonlyArray<ThreadId> }) =>
        Effect.succeed(threadIds.reduce<number>((sum, id) => sum + (turnsUsd[id] ?? 0), 0)),
    } as unknown as ThreadUsageService.ThreadUsageService["Service"]),
    Layer.succeed(PeerLinks.PeerLinks, {
      names: Effect.succeed(
        linked.map(({ name }) => ({ environmentId: EnvironmentId.make(name), label: name })),
      ),
    } as unknown as PeerLinks.PeerLinks["Service"]),
    Layer.succeed(PeerMcpClient.PeerMcpClient, {
      call: ({ environmentId: name, arguments: input }) =>
        Effect.gen(function* () {
          const machine = linked.find((each) => each.name === name);
          if (machine?.keyUse == null) return yield* Effect.never;
          const { keyHash, since } = input as { readonly keyHash: string; readonly since: string };
          const onKeyUsd = yield* machine.keyUse.here({
            keyHash,
            since: DateTime.makeUnsafe(since),
          });
          return { threads: [], onKeyUsd } as never;
        }),
    } as PeerMcpClient.PeerMcpClient["Service"]),
  );
  const layerInstances = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => {
      const instances = [
        {
          instanceId: atGateway,
          apiAddress: () => Effect.succeed(FAKE_CHILD_GATEWAY_URL),
          gatewayAccess: accessAt(FAKE_CHILD_GATEWAY_URL),
        },
        ...(hasOtherAddress
          ? [
              {
                instanceId: atOtherAddress,
                apiAddress: () => Effect.succeed(OTHER_ADDRESS),
                gatewayAccess: accessAt(OTHER_ADDRESS),
              },
            ]
          : []),
        { instanceId: offGateway },
        {
          instanceId: inProject,
          apiAddress: (cwd?: string) =>
            Effect.succeed(cwd === PROJECT ? FAKE_CHILD_GATEWAY_URL : undefined),
        },
      ].filter(
        ({ instanceId }) => !isGatewayOnlyInProject || instanceId === inProject,
      ) as unknown as ReadonlyArray<ProviderInstance>;
      return {
        ...empty,
        listInstances: Effect.succeed(instances),
        getInstance: (id: ProviderInstanceId) =>
          Effect.succeed(instances.find(({ instanceId }) => instanceId === id)),
      };
    }),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
  const layerOutside = Layer.mergeAll(
    layerInstances,
    ServerSettings.layerTest({
      gatewayBudget: {
        url: FAKE_CHILD_GATEWAY_URL,
        userKey,
        spareKey,
      },
    }),
    Layer.succeed(
      SecretResolver.SecretResolver,
      SecretResolver.SecretResolver.of({
        read: (references) => Effect.succeed(references.map(() => undefined)),
        invalidate: () => Effect.void,
        label: (provider) => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(ServerSecretStore.ServerSecretStore, {
      getOrCreateRandom: () =>
        Effect.suspend(() => {
          if (secretReads.failing === 0)
            return Effect.succeed(new TextEncoder().encode(environmentId));
          secretReads.failing -= 1;
          return Effect.die("The store did not answer.");
        }),
    } as unknown as ServerSecretStore.ServerSecretStore["Service"]),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make(environmentId)),
      getDescriptor: Effect.die("No test reads the descriptor."),
    }),
    NodeCrypto.layerDigest,
    NodeCrypto.layerMac,
  );
  return AppKeys.layer.pipe(
    Layer.provideMerge(KeyUse.layer),
    Layer.provide(layerElsewhere),
    Layer.provide(GatewayChildKeys.layer),
    Layer.provide(gateway.layer),
    Layer.provideMerge(ThreadAppUsage.layer),
    Layer.provide(GatewayKeys.layer),
    Layer.provide(layerOutside),
  );
};

const startServer = Effect.fnUntraced(function* (gateway: Gateway, options: ServerOptions = {}) {
  const scope = yield* Scope.fork(yield* Effect.scope);
  const context = yield* Layer.buildWithMemoMap(
    layerServer(gateway, options),
    yield* Layer.makeMemoMap,
    scope,
  );
  return {
    appKeys: Context.get(context, AppKeys.AppKeys),
    usage: Context.get(context, ThreadAppUsage.ThreadAppUsage),
    keyUse: Context.get(context, KeyUse.KeyUse),
    stop: Scope.close(scope, Exit.void),
  };
});

const openThread = Effect.fnUntraced(function* (
  threadId: ThreadId,
  fields: Partial<OrchestrationV2AppThread> = {},
  isTypedIn = false,
) {
  const events = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const thread = makeThread(threadId, now, {
    createdBy: "agent",
    creationSource: "mcp",
    ...fields,
  });
  const message = makeMessage(threadId, "message:typed" as never, now, {
    role: "user",
    createdBy: "user",
    creationSource: "web",
  });
  yield* events.write({
    events: [
      threadCreatedEvent(`event:${threadId}`, thread),
      ...(isTypedIn ? [messageUpdatedEvent(`event:typed:${threadId}`, message)] : []),
    ],
  });
  return thread;
});

const changeThread = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
  fields: Partial<OrchestrationV2AppThread>,
) {
  const sql = yield* SqlClient.SqlClient;
  const changed = { ...thread, ...fields };
  const iso = (time: DateTime.Utc | null) => (time === null ? null : DateTime.formatIso(time));
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET archived_at = ${iso(changed.archivedAt)}, deleted_at = ${iso(changed.deletedAt)},
      payload_json = json_patch(payload_json, ${encodeJson({
        handoff: changed.handoff ?? null,
        settledOverride: changed.settledOverride,
      })})
    WHERE thread_id = ${thread.id}
  `;
});

const runTurn = Effect.fnUntraced(function* (threadId: ThreadId, completedAt: DateTime.Utc | null) {
  const sql = yield* SqlClient.SqlClient;
  const at = completedAt === null ? null : DateTime.formatIso(completedAt);
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, started_at, completed_at, payload_json)
    VALUES (${`turn:${threadId}`}, ${threadId}, ${`provider:${threadId}`}, ${`node:${threadId}`}, 1, 'completed', ${at}, ${at}, '{}')
  `;
});

const shellKeyOf = (server: { readonly appKeys: AppKeys.AppKeys["Service"] }, threadId = THREAD) =>
  Effect.gen(function* () {
    const given = yield* server.appKeys.forThread(threadId, atGateway);
    assert.isNotNull(given);
    yield* Effect.yieldNow;
    return Redacted.value(given!.key);
  });

const usdOf = (server: { readonly usage: ThreadAppUsage.ThreadAppUsage["Service"] }, id = THREAD) =>
  server.usage
    .forThreads([id])
    .pipe(Effect.map((sums) => (sums.get(id) ?? []).reduce((sum, { usd }) => sum + usd, 0)));

const running = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  test.pipe(Effect.scoped, Effect.provide(makePersistenceLayers().layerAll, { local: true }));

const linesOf = () => {
  const lines: Array<string> = [];
  const layer = Layer.merge(
    Logger.layer([
      Logger.make(({ message, cause }) => void lines.push(encodeJson([message, String(cause)]))),
    ]),
    Layer.succeed(References.MinimumLogLevel, "All"),
  );
  return { lines, layer };
};

const childrenOf = (gateway: Gateway, label = "shell") =>
  gateway.children().filter((child) => child.label.endsWith(`/${label}`));

describe("AppKeys", () => {
  it.effect("counts a call on the thread within one read, once", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const key = yield* shellKeyOf(server);
      assert.match(key, /^sk-t3c-[0-9a-f]{32}$/);
      assert.strictEqual(yield* shellKeyOf(server), key);
      assert.strictEqual((yield* gateway.call(key, CALL)).status, 200);
      yield* gateway.call(key, { usd: 0, unpricedModel: "made-up-model" });
      yield* TICK;
      yield* TICK;
      assert.deepEqual((yield* server.usage.forThreads([THREAD])).get(THREAD), [
        { label: "shell", usd: 1, calls: 2, unpricedModels: ["made-up-model"] },
      ]);
    }).pipe(running),
  );

  it.effect.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "counts every call once through lost reads, restarts, two servers at once and lost stores, seed %i",
    (seed) =>
      Effect.gen(function* () {
        const gateway = makeFakeChildKeyGateway();
        let server = yield* startServer(gateway);
        yield* TICK;
        yield* openThread(THREAD);
        const shell = yield* shellKeyOf(server);
        const run = yield* server.appKeys.make({ threadId: THREAD, label: "run" });
        const keys = [shell, Redacted.value(run.key)];
        const underWay: Array<() => void> = [];
        let finished = 0;
        const finishOne = () => {
          const finish = underWay.shift();
          if (finish === undefined) return;
          finish();
          finished += 1;
        };
        const settle = Effect.gen(function* () {
          gateway.fault = null;
          while (underWay.length > 0) finishOne();
          yield* TICK;
          yield* TICK;
          assert.strictEqual(yield* usdOf(server), finished);
        });
        const steps = [
          Effect.gen(function* () {
            const call = yield* gateway.startCall(keys[yield* Random.nextIntBetween(0, 1)]!, CALL);
            if (call.answer.status === 200) underWay.push(call.finish);
          }),
          Effect.sync(finishOne),
          Effect.sync(finishOne),
          TICK,
          Effect.sync(() => {
            gateway.fault = { _tag: "LosesAnswers" };
          }),
          Effect.sync(() => {
            gateway.fault = { _tag: "Down" };
          }),
          Effect.sync(() => {
            gateway.fault = null;
          }),
          Effect.gen(function* () {
            yield* server.stop;
            server = yield* startServer(gateway);
          }),
          Effect.gen(function* () {
            const other = yield* startServer(gateway);
            yield* TICK;
            yield* other.stop;
          }),
          Effect.gen(function* () {
            yield* settle;
            gateway.loseStore();
            yield* TestClock.adjust("11 minutes");
          }),
        ];
        for (let step = 0; step < 80; step += 1)
          yield* steps[yield* Random.nextIntBetween(0, steps.length - 1)]!;
        yield* settle;
        assert.isAbove(finished, 0);
      }).pipe(running, Random.withSeed(`seed ${seed}`)),
  );

  it.effect("adds nothing and says so when a total falls, and starts at 0 with a new count", () => {
    const { lines, layer } = linesOf();
    return Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const key = yield* shellKeyOf(server);
      yield* gateway.call(key, { usd: 5 });
      yield* TICK;
      const [child] = childrenOf(gateway);
      gateway.dropTotals(child!.id, 2);
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 5);
      assert.isTrue(lines.some((line) => line.includes("app-keys.total-fell")));
      yield* gateway.call(key, { usd: 4 });
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 6);
      gateway.loseStore();
      yield* TestClock.adjust("11 minutes");
      yield* gateway.call(key, { usd: 1 });
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 7);
    }).pipe(running, Effect.provide(layer));
  });

  it.effect("counts a call once when storing it broke off halfway", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      yield* gateway.call(yield* shellKeyOf(server), CALL);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TRIGGER breaks_off BEFORE INSERT ON thread_app_usage_read
        BEGIN SELECT RAISE(ABORT, 'broke off'); END
      `;
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 0);
      yield* sql`DROP TRIGGER breaks_off`;
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 1);
    }).pipe(running),
  );

  it.effect("holds a key's own amount, over a lost store too", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const run = yield* server.appKeys.make({ threadId: THREAD, label: "eval", usd: 3 });
      const key = Redacted.value(run.key);
      yield* gateway.call(key, { usd: 2 });
      yield* TICK;
      gateway.loseStore();
      yield* TestClock.adjust("11 minutes");
      assert.strictEqual((yield* gateway.call(key, { usd: 1 })).status, 200);
      assert.strictEqual((yield* gateway.call(key, { usd: 1 })).status, 429);
      const more = yield* server.appKeys.make({ threadId: THREAD, label: "eval", usd: 4 });
      assert.strictEqual(more.id, run.id);
      assert.strictEqual((yield* gateway.call(key, { usd: 1 })).status, 200);
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 4);
    }).pipe(running),
  );

  it.effect("holds a key's changed amount when the store was lost a moment before", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const run = yield* server.appKeys.make({ threadId: THREAD, label: "eval", usd: 3 });
      const key = Redacted.value(run.key);
      yield* gateway.call(key, { usd: 2 });
      yield* TICK;
      gateway.loseStore();
      yield* server.appKeys.make({ threadId: THREAD, label: "eval", usd: 4 });
      const answers = yield* Effect.forEach([1, 1, 1], (usd) => gateway.call(key, { usd }));
      assert.deepEqual(
        answers.map(({ status }) => status),
        [200, 200, 429],
      );
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 4);
    }).pipe(running),
  );

  it.effect("gives an open thread working keys after the agents' key changed", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const agentsKey = { current: FAKE_AGENTS_KEY };
      const server = yield* startServer(gateway, { agentsKey });
      yield* TICK;
      yield* openThread(THREAD);
      const before = yield* shellKeyOf(server);
      yield* server.appKeys.make({ threadId: THREAD, label: "run" });
      yield* gateway.call(before, { usd: 2 });
      gateway.addStranger(FAKE_AGENTS_KEY, "a script", 5, 0);
      yield* TICK;
      assert.deepInclude(yield* server.appKeys.unclaimedToday, { usd: 5 });
      gateway.parents = new Set([NEXT_AGENTS_KEY, FAKE_SPARE_KEY]);
      agentsKey.current = NEXT_AGENTS_KEY;
      yield* TICK;
      const after = yield* shellKeyOf(server);
      const run = yield* server.appKeys.make({ threadId: THREAD, label: "run" });
      assert.strictEqual((yield* gateway.call(before, CALL)).status, 401);
      assert.strictEqual((yield* gateway.call(after, CALL)).status, 200);
      assert.strictEqual((yield* gateway.call(Redacted.value(run.key), CALL)).status, 200);
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 4);
      assert.deepEqual(yield* server.appKeys.unclaimedToday, {
        usd: 0,
        partial: false,
        strangers: [],
      });
    }).pipe(running),
  );

  it.effect("gives keys once the server's secret can be read again", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway, { secretReads: { failing: 1 } });
      yield* TICK;
      yield* openThread(THREAD);
      assert.isNull(yield* server.appKeys.forThread(THREAD, atGateway));
      yield* gateway.call(yield* shellKeyOf(server), CALL);
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 1);
    }).pipe(running),
  );

  it.effect("stops a thread's keys at what is left and at its due date, and lets them go on", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const key = yield* shellKeyOf(server);
      yield* gateway.call(key, { usd: 10 });
      yield* TICK;
      const call = Effect.map(gateway.call(key, { usd: 1 }), ({ status }) => status);
      yield* server.appKeys.setLimits(THREAD, { stopUsd: 1, stopAt: null });
      yield* Effect.yieldNow;
      assert.strictEqual(yield* call, 200);
      assert.strictEqual(yield* call, 429);
      yield* TICK;
      const stopAt = DateTime.add(yield* DateTime.now, { minutes: 5 });
      yield* server.appKeys.setLimits(THREAD, { stopUsd: 5, stopAt });
      yield* Effect.yieldNow;
      assert.strictEqual(yield* call, 200);
      const late = yield* gateway.startCall(key, { usd: 1 });
      yield* TestClock.adjust("6 minutes");
      assert.strictEqual(yield* call, 429);
      late.finish();
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(yield* call, 429);
      assert.strictEqual(yield* usdOf(server), 13);
      assert.closeTo(childrenOf(gateway)[0]!.capUsd!, 13, 0.001);
      yield* server.appKeys.setLimits(THREAD, { stopUsd: null, stopAt: null });
      yield* Effect.yieldNow;
      assert.strictEqual(yield* call, 200);
    }).pipe(running),
  );

  it.effect("a gateway that forgot a key lets no call through after its thread's date", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const before = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const key = yield* shellKeyOf(before);
      yield* gateway.call(key, { usd: 10 });
      yield* TICK;
      const stopAt = DateTime.add(yield* DateTime.now, { minutes: 5 });
      yield* before.appKeys.setLimits(THREAD, { stopUsd: 5, stopAt });
      yield* TICK;
      yield* before.stop;
      yield* TestClock.adjust("10 minutes");
      const call = Effect.map(gateway.call(key, { usd: 1 }), ({ status }) => status);
      assert.strictEqual(yield* call, 401);
      const seen = gateway.requests.length;
      const capsSent = () =>
        gateway.requests
          .slice(seen)
          .flatMap(({ method, body }) => (method === "PUT" ? [decodeCap(body).cap_usd] : []));
      yield* startServer(gateway);
      yield* TICK;
      assert.deepEqual(capsSent(), [0]);
      assert.strictEqual(yield* call, 429);
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(yield* call, 429);
      assert.deepEqual(capsSent(), [0]);
    }).pipe(running),
  );

  it.effect("ends the key with its thread, opens it with its thread, and counts late calls", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      let server = yield* startServer(gateway);
      yield* TICK;
      const thread = yield* openThread(THREAD);
      const helperId = ThreadId.make("thread:helper");
      yield* openThread(helperId, {
        lineage: {
          parentThreadId: THREAD,
          relationshipToParent: "subagent",
          rootThreadId: THREAD,
        },
      });
      const now = yield* DateTime.now;
      const key = yield* shellKeyOf(server);
      const helperKey = yield* shellKeyOf(server, helperId);
      const statuses = Effect.gen(function* () {
        yield* TICK;
        const answers = yield* Effect.forEach([key, helperKey], (each) => gateway.call(each, CALL));
        return answers.map(({ status }) => status);
      });
      assert.deepEqual(yield* statuses, [200, 200]);
      yield* changeThread(thread, { settledOverride: "settled" });
      assert.deepEqual(yield* statuses, [200, 200]);
      const late = yield* gateway.startCall(key, CALL);
      yield* changeThread(thread, { archivedAt: now });
      assert.deepEqual(yield* statuses, [401, 401]);
      late.finish();
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 3);
      assert.isNull(yield* server.appKeys.forThread(THREAD, atGateway));
      const second = yield* Effect.flip(server.appKeys.make({ threadId: THREAD, label: "eval" }));
      assert.strictEqual(second.reason, "thread_ended");
      yield* server.stop;
      yield* TestClock.adjust("40 days");
      server = yield* startServer(gateway);
      yield* changeThread(thread, {});
      assert.strictEqual(yield* shellKeyOf(server), key);
      assert.deepEqual(yield* statuses, [200, 401]);
      yield* changeThread(thread, { deletedAt: now });
      assert.deepEqual(yield* statuses, [401, 401]);
      assert.strictEqual(yield* usdOf(server), 4);
    }).pipe(running),
  );

  it.effect("gives a moved thread a new key there, and a fork one of its own", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const here = yield* startServer(gateway, { environmentId: "env-here" });
      yield* TICK;
      const thread = yield* openThread(THREAD);
      const hereKey = yield* shellKeyOf(here);
      yield* gateway.call(hereKey, CALL);
      const forkId = ThreadId.make("thread:fork");
      yield* openThread(forkId, {
        lineage: { parentThreadId: THREAD, relationshipToParent: "fork", rootThreadId: THREAD },
      });
      const forkKey = yield* shellKeyOf(here, forkId);
      yield* gateway.call(forkKey, { usd: 20 });
      const thereId = ThreadId.make("thread:there");
      yield* changeThread(thread, {
        handoff: {
          state: "departed",
          handoffId: "handoff",
          environmentId: EnvironmentId.make("env-there"),
          label: "There",
          threadId: thereId,
        },
      });
      yield* TICK;
      yield* Effect.gen(function* () {
        const there = yield* startServer(gateway, { environmentId: "env-there" });
        yield* TICK;
        yield* openThread(thereId);
        const thereKey = yield* shellKeyOf(there, thereId);
        assert.strictEqual(new Set([hereKey, forkKey, thereKey]).size, 3);
        assert.strictEqual((yield* gateway.call(thereKey, { usd: 300 })).status, 200);
        assert.strictEqual((yield* gateway.call(hereKey, CALL)).status, 401);
        assert.strictEqual((yield* gateway.call(forkKey, { usd: 20 })).status, 200);
        yield* TICK;
        assert.strictEqual(yield* usdOf(there, thereId), 300);
        assert.strictEqual(yield* usdOf(there), 0);
      }).pipe(running);
      assert.strictEqual(yield* usdOf(here), 1);
      assert.strictEqual(yield* usdOf(here, forkId), 40);
    }).pipe(running),
  );

  it.effect("renews a key long before it runs out", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      let server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const key = yield* shellKeyOf(server);
      yield* TICK;
      const sent = () => gateway.requests.filter(({ method }) => method === "PUT").length;
      const daysLater = Effect.fnUntraced(function* (days: number) {
        yield* server.stop;
        yield* TestClock.adjust(`${days} days`);
        server = yield* startServer(gateway);
        yield* TICK;
        return sent();
      });
      assert.deepEqual([yield* daysLater(19), yield* daysLater(2)], [1, 2]);
      assert.deepEqual([yield* daysLater(19), yield* daysLater(2)], [2, 3]);
      assert.strictEqual((yield* gateway.call(key, CALL)).status, 200);
    }).pipe(running),
  );

  it.effect("makes a child of the agents' key, or of the spare one for a spare thread", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      const user = ThreadId.make("thread:user");
      const spare = ThreadId.make("thread:spare");
      yield* openThread(THREAD);
      yield* openThread(user, { createdBy: "user", creationSource: "web" }, true);
      yield* openThread(spare, { gatewayKey: "spare" });
      const parents = new Map<ThreadId, string | undefined>();
      for (const threadId of [THREAD, user, spare]) {
        const known = new Set(gateway.children().map(({ id }) => id));
        yield* shellKeyOf(server, threadId);
        yield* TICK;
        parents.set(threadId, gateway.children().find(({ id }) => !known.has(id))?.parent);
      }
      assert.deepEqual([...parents.values()], [FAKE_AGENTS_KEY, FAKE_AGENTS_KEY, FAKE_SPARE_KEY]);
      assert.isFalse(gateway.requests.some(({ key }) => key === FAKE_USER_KEY));
      assert.isNull(yield* server.appKeys.forThread(THREAD, offGateway));
    }).pipe(running),
  );

  it.effect("gives a spare thread a key where only its project names the gateway", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const before = yield* startServer(gateway, { isGatewayOnlyInProject: true });
      yield* TICK;
      yield* openThread(THREAD, {
        gatewayKey: "spare",
        worktreePath: PROJECT,
        modelSelection: { instanceId: inProject, model: "made-up-model" },
      });
      const shell = yield* before.appKeys.forThread(THREAD, inProject);
      const run = yield* before.appKeys.make({ threadId: THREAD, label: "run" });
      yield* before.stop;
      const server = yield* startServer(gateway, { isGatewayOnlyInProject: true });
      yield* gateway.call(Redacted.value(shell!.key), CALL);
      yield* gateway.call(Redacted.value(run.key), CALL);
      yield* TICK;
      assert.strictEqual(yield* usdOf(server), 2);
      assert.isTrue(gateway.children().every(({ parent }) => parent === FAKE_SPARE_KEY));
    }).pipe(running),
  );

  it.effect("gives a spare thread no key without a spare key, or while that key takes none", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      gateway.parents.delete(FAKE_SPARE_KEY);
      const spare = ThreadId.make("thread:spare");
      yield* openThread(THREAD);
      yield* openThread(spare, { gatewayKey: "spare" });
      const before = yield* startServer(gateway);
      yield* TICK;
      yield* shellKeyOf(before);
      yield* before.stop;
      for (const spareKey of [FAKE_SPARE_KEY, ""]) {
        const server = yield* startServer(gateway, { spareKey });
        assert.isNull(yield* server.appKeys.forThread(spare, atGateway));
        yield* TICK;
        assert.isNull(yield* server.appKeys.forThread(spare, atGateway));
        yield* server.stop;
      }
      assert.lengthOf(gateway.children(), 1);
    }).pipe(running),
  );

  it.effect("says what the agents' key used today on no thread of any machine", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const user = ThreadId.make("thread:user");
      const spare = ThreadId.make("thread:spare");
      const yesterday = ThreadId.make("thread:yesterday");
      const offline = ThreadId.make("thread:off-gateway");
      yield* TestClock.adjust("44 hours");
      const today = yield* DateTime.now;
      const thereId = ThreadId.make("thread:there");
      const spend = (usd: number) => gateway.call(FAKE_AGENTS_KEY, { usd });
      yield* Effect.gen(function* () {
        const there = yield* startServer(gateway, {
          environmentId: "env-there",
          turnsUsd: { [thereId]: 1000 },
        });
        yield* TICK;
        yield* openThread(thereId);
        yield* runTurn(thereId, today);
        yield* spend(1000);
        yield* gateway.call(yield* shellKeyOf(there, thereId), { usd: 2000 });
        yield* TICK;
        yield* Effect.gen(function* () {
          const turnsUsd = {
            [THREAD]: 10,
            [user]: 1_000_000,
            [spare]: 1_000_000,
            [yesterday]: 1_000_000,
            [offline]: 1_000_000,
          };
          const reachable = { name: "env-there", keyUse: there.keyUse };
          const here = yield* startServer(gateway, { turnsUsd, linked: [reachable] });
          assert.isNull(yield* here.appKeys.unclaimedToday);
          yield* TICK;
          yield* openThread(THREAD);
          yield* openThread(yesterday);
          yield* runTurn(yesterday, DateTime.subtract(today, { hours: 24 }));
          yield* openThread(user, { createdBy: "user", creationSource: "web" }, true);
          yield* openThread(spare, { gatewayKey: "spare" });
          yield* openThread(offline, {
            modelSelection: { instanceId: offGateway, model: "made-up-model" },
          });
          for (const threadId of [THREAD, user, spare, offline]) yield* runTurn(threadId, today);
          yield* spend(10);
          yield* gateway.call(yield* shellKeyOf(here), { usd: 20 });
          yield* gateway.call(yield* shellKeyOf(here, user), { usd: 40 });
          yield* gateway.call(yield* shellKeyOf(here, spare), { usd: 80 });
          yield* spend(7);
          gateway.addStranger(FAKE_AGENTS_KEY, "a script", 5, today.epochMilliseconds);
          yield* TICK;
          assert.deepEqual(yield* here.appKeys.unclaimedToday, {
            usd: 12,
            partial: false,
            strangers: [{ label: "a script", usd: 5 }],
          });
          yield* here.stop;
          const silent = { name: "env-silent", keyUse: null };
          const alone = yield* startServer(gateway, { turnsUsd, linked: [reachable, silent] });
          yield* TICK;
          const asking = yield* alone.appKeys.unclaimedToday.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("5 seconds");
          const said = yield* Fiber.join(asking);
          assert.deepInclude(said, { usd: 12, partial: true });
          yield* alone.stop;
          const withoutUserKey = yield* startServer(gateway, { turnsUsd, userKey: "" });
          yield* TICK;
          assert.deepInclude(yield* withoutUserKey.appKeys.unclaimedToday, { usd: 0 });
        }).pipe(running);
      }).pipe(running);
    }).pipe(running),
  );

  it.effect("says a key's unclaimed use once for two addresses, and never yesterday's", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway, { hasOtherAddress: true });
      yield* TICK;
      gateway.addStranger(FAKE_AGENTS_KEY, "a script", 5, 0);
      yield* TICK;
      const strangers = [{ label: "a script", usd: 5 }];
      assert.deepEqual(yield* server.appKeys.unclaimedToday, { usd: 5, partial: false, strangers });
      gateway.fault = { _tag: "Down" };
      yield* TestClock.adjust("6 hours");
      assert.deepInclude(yield* server.appKeys.unclaimedToday, { usd: 0, partial: true });
    }).pipe(running),
  );

  it.effect.each([
    ["an older gateway", { _tag: "Answers", status: 404, body: "404 page not found" }],
    ["a refusal", { _tag: "Answers", status: 403, body: "{}" }],
    ["a page that is no gateway's", { _tag: "Answers", status: 200, body: "<html></html>" }],
    ["no answer", { _tag: "Down" }],
    ["a gateway that hangs", { _tag: "Hangs" }],
  ] as const)("gives no key with %s, until the gateway takes them", ([, fault]) =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      gateway.fault = fault;
      const server = yield* startServer(gateway);
      yield* openThread(THREAD);
      assert.isNull(yield* server.appKeys.forThread(THREAD, atGateway));
      yield* TICK;
      assert.isNull(yield* server.appKeys.forThread(THREAD, atGateway));
      const making = yield* server.appKeys
        .make({ threadId: THREAD, label: "run" })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      const refused = yield* Fiber.join(making);
      assert.include(["no_child_keys", "unreachable"], refused.reason);
      gateway.fault = null;
      yield* TestClock.adjust("40 seconds");
      const next = ThreadId.make("thread:next");
      yield* openThread(next);
      yield* gateway.call(yield* shellKeyOf(server, next), CALL);
      yield* TICK;
      assert.strictEqual(yield* usdOf(server, next), 1);
    }).pipe(running),
  );

  it.effect("starts a thread at once with a gateway that took keys and now hangs", () =>
    Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const before = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const key = yield* shellKeyOf(before);
      yield* before.stop;
      gateway.fault = { _tag: "Hangs" };
      const server = yield* startServer(gateway);
      const next = ThreadId.make("thread:next");
      yield* openThread(next);
      assert.strictEqual(yield* shellKeyOf(server), key);
      const nextKey = yield* shellKeyOf(server, next);
      gateway.fault = null;
      yield* TestClock.adjust("40 seconds");
      yield* TICK;
      gateway.fault = { _tag: "Hangs" };
      const last = ThreadId.make("thread:last");
      yield* openThread(last);
      const starting = yield* server.appKeys
        .forThread(last, atGateway)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("500 millis");
      assert.isNotNull(yield* Fiber.join(starting));
      assert.strictEqual((yield* gateway.call(nextKey, CALL)).status, 200);
    }).pipe(running),
  );

  it.effect("writes no key to the database, a log or an error", () => {
    const { lines, layer } = linesOf();
    return Effect.gen(function* () {
      const gateway = makeFakeChildKeyGateway();
      const server = yield* startServer(gateway);
      yield* TICK;
      yield* openThread(THREAD);
      const shell = yield* shellKeyOf(server);
      const run = yield* server.appKeys.make({ threadId: THREAD, label: "run" });
      yield* gateway.call(shell, CALL);
      yield* TICK;
      gateway.fault = { _tag: "Answers", status: 409, body: encodeJson({ said: shell }) };
      const error = yield* Effect.flip(
        server.appKeys.make({ threadId: THREAD, label: "again", usd: 1 }),
      );
      yield* server.appKeys.setLimits(THREAD, { stopUsd: 1, stopAt: null });
      yield* TICK;
      const sql = yield* SqlClient.SqlClient;
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `;
      const stored = yield* Effect.forEach(tables, ({ name }) => sql`SELECT * FROM ${sql(name)}`);
      const written = encodeJson([stored, lines, String(error), { ...error }, run]);
      assert.isTrue(lines.some((line) => line.includes("app-keys.not-sent")));
      assert.notInclude(written, "sk-t3c-");
      for (const key of [FAKE_AGENTS_KEY, FAKE_SPARE_KEY]) assert.notInclude(written, key);
    }).pipe(running, Effect.provide(layer));
  });
});
