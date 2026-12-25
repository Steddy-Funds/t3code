import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  ProviderInstanceId,
  ScheduledTaskId,
  SecretProviderId,
  type ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makePersistenceLayers,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GatewayKeys from "./GatewayKeys.ts";

const GATEWAY = "https://gateway.example";
const USER_KEY = "made-up-user-key";
const SPARE_KEY = "made-up-spare-key";
const budgetThread = ThreadId.make("thread:budget");
const financeThread = ThreadId.make("thread:finance");
const atGateway = ProviderInstanceId.make("codex");
const elsewhere = ProviderInstanceId.make("codex-elsewhere");
const withoutAddress = ProviderInstanceId.make("claude-own-login");
const saved = {
  url: GATEWAY,
  managingThreadId: budgetThread,
  userKey: USER_KEY,
  spareKey: SPARE_KEY,
  standingThreadIds: [financeThread],
};

type Message = Partial<OrchestrationV2ConversationMessage>;
const typed: Message = { createdBy: "user", creationSource: "web" };
const onPhone: Message = { ...typed, creationSource: "mobile" };
const byAgent: Message = { createdBy: "agent", creationSource: "mcp" };
const bySchedule: Message = { ...typed, scheduledTaskId: ScheduledTaskId.make("task:nightly") };
const notice: Message = {
  createdBy: "agent",
  creationSource: "server",
  notification: { source: { kind: "system" }, outcome: "updated", summary: "Something happened" },
};
const answer: Message = { ...typed, id: MessageId.make("async-answer:request:1") };
const feedback: Message = { ...typed, creationSource: "server" };

const makeMessageFields = (message: Message) => ({
  createdBy: "user" as const,
  creationSource: "web" as const,
  ...message,
});

const agents = { createdBy: "agent", creationSource: "mcp" } as const;
const lineage = (fields: Partial<OrchestrationV2AppThread["lineage"]>) => ({
  lineage: {
    parentThreadId: ThreadId.make("thread:parent"),
    relationshipToParent: null,
    rootThreadId: ThreadId.make("thread:parent"),
    ...fields,
  },
});
const child = { ...agents, ...lineage({ relationshipToParent: "subagent" }) } as const;
const agentsSideChat = {
  ...agents,
  ...lineage({ relationshipToParent: "fork", sideChat: true }),
} as const;
const promotedAt = DateTime.makeUnsafe(0);
const sentOverALink = {
  ...agents,
  delegatedFrom: {
    environmentId: EnvironmentId.make("environment:other"),
    threadId: ThreadId.make("thread:remote-parent"),
    title: "Parent",
  },
} as const;

const makeServer = (options: {
  readonly gatewayBudget?: ServerSettingsPatch["gatewayBudget"];
  readonly addressReads?: Array<ProviderInstanceId>;
  readonly instanceChanges?: PubSub.PubSub<void>;
  readonly lines?: Array<unknown>;
  readonly vaultHolds?: string;
}) => {
  const { layerAll } = makePersistenceLayers();
  const addressOf = (instanceId: ProviderInstanceId) =>
    ({ [atGateway]: `${GATEWAY}/v1`, [elsewhere]: "https://other.example/v1" })[instanceId];
  const layerInstances = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
      ...empty,
      getInstance: (instanceId: ProviderInstanceId) =>
        Effect.succeed({
          apiAddress: (cwd?: string) =>
            Effect.sync(() => {
              options.addressReads?.push(instanceId);
              return cwd === "/goes-elsewhere" ? "https://other.example" : addressOf(instanceId);
            }),
        } as unknown as ProviderInstance),
      subscribeChanges: options.instanceChanges
        ? PubSub.subscribe(options.instanceChanges)
        : empty.subscribeChanges,
    })),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
  const layerSecrets = Layer.succeed(
    SecretResolver.SecretResolver,
    SecretResolver.SecretResolver.of({
      read: (references) => Effect.succeed(references.map(() => options.vaultHolds)),
      invalidate: () => Effect.void,
      label: (provider) => Effect.succeed(provider),
    }),
  );
  return GatewayKeys.layer.pipe(
    Layer.provide(layerInstances),
    Layer.provide(layerSecrets),
    Layer.provideMerge(ServerSettings.layerTest({ gatewayBudget: options.gatewayBudget ?? saved })),
    Layer.provideMerge(layerAll),
    Layer.provide(Logger.layer([Logger.make(({ message }) => void options.lines?.push(message))])),
  );
};

const openThread = Effect.fnUntraced(function* (
  thread: Partial<OrchestrationV2AppThread>,
  messages: ReadonlyArray<Message>,
) {
  const events = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = thread.id ?? ThreadId.make("thread:tested");
  yield* events.write({
    events: [
      threadCreatedEvent(`event:${threadId}`, makeThread(threadId, now, thread)),
      ...messages.map((message, index) => {
        const createdAt = DateTime.add(now, { seconds: index });
        const id = message.id ?? MessageId.make(`message:${threadId}:${index}`);
        return messageUpdatedEvent(
          `event:${id}`,
          makeMessage(threadId, id, createdAt, { role: "user", ...message }),
        );
      }),
    ],
  });
  return threadId;
});

describe("GatewayKeys", () => {
  it.effect.each([
    ["the user started", {}, [typed], "user"],
    ["the user started and has not written in yet", {}, [], "user"],
    ["the user's own side chat", lineage({ sideChat: true }), [typed], "user"],
    ["an agent started, never typed in", agents, [byAgent, notice], "own"],
    ["an agent started and the user typed in", agents, [byAgent, typed], "user"],
    ["an agent started and the user typed in on the phone", agents, [byAgent, onPhone], "user"],
    ["an agent started and the user only answered a question in", agents, [byAgent, answer], "own"],
    ["an agent started and the user only gave an approval in", agents, [byAgent, feedback], "own"],
    ["a schedule opened", {}, [bySchedule], "own"],
    ["a schedule opened and the user typed in", {}, [bySchedule, typed], "user"],
    ["a workflow runs", { createdBy: "system" }, [byAgent], "own"],
    ["a child", child, [byAgent], "own"],
    ["a child the user typed in", child, [byAgent, typed], "own"],
    ["a promoted child", { ...child, promotedAt }, [byAgent], "own"],
    ["a promoted child the user typed in", { ...child, promotedAt }, [byAgent, typed], "user"],
    ["an agent's side chat the user typed in", agentsSideChat, [byAgent, typed], "own"],
    ["a child of a linked machine the user typed in", sentOverALink, [byAgent, typed], "own"],
    ["the managing thread", { ...agents, id: budgetThread }, [byAgent], "user"],
    ["the user's, moved here from another machine", { ...agents, gatewayKey: "user" }, [], "user"],
    ["a standing thread", { ...agents, id: financeThread }, [byAgent], "user"],
    ["a project on spare tokens", { ...agents, gatewayKey: "spare" }, [byAgent], "spare"],
    [
      "a project on spare tokens the user typed in",
      { ...agents, gatewayKey: "spare" },
      [byAgent, typed],
      "spare",
    ],
    ["a child of a project on spare tokens", { ...child, gatewayKey: "spare" }, [byAgent], "spare"],
  ] as const)("%s", ([, thread, messages, name]) =>
    Effect.gen(function* () {
      const threadId = yield* openThread(thread, messages);
      const { nameFor } = yield* GatewayKeys.GatewayKeys;
      assert.equal(yield* nameFor(threadId), name);
    }).pipe(Effect.provide(makeServer({}))),
  );

  it.effect.each([
    ["the user's first line in an agent's thread", agents, [byAgent], typed, "user"],
    ["an agent's line in an agent's thread", agents, [byAgent], byAgent, "own"],
    ["an answer to a question in an agent's thread", agents, [byAgent], answer, "own"],
    ["the user's line in a child", child, [byAgent], typed, "own"],
    ["the first message of the user's new thread", {}, undefined, typed, "user"],
    ["the first prompt of a schedule's new thread", {}, undefined, bySchedule, "own"],
    ["a schedule's prompt in the user's thread", {}, [typed], bySchedule, "user"],
    ["the first message of an agent's new thread", agents, undefined, byAgent, "own"],
  ] as const)("counts the message a turn starts with: %s", ([, thread, before, message, name]) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:next");
      if (before !== undefined) yield* openThread({ ...thread, id: threadId }, before);
      const next = {
        thread: makeThread(threadId, yield* DateTime.now, thread),
        message: { id: "message:next", ...makeMessageFields(message) },
      };
      const { nameFor } = yield* GatewayKeys.GatewayKeys;
      assert.equal(yield* nameFor(threadId, next), name);
    }).pipe(Effect.provide(makeServer({}))),
  );

  it.effect("names the key of a start by who starts it", () =>
    Effect.gen(function* () {
      const { nameForStart } = yield* GatewayKeys.GatewayKeys;
      const agent = yield* openThread(agents, [byAgent]);
      const usersThread = yield* openThread({ id: ThreadId.make("thread:users") }, [typed]);
      const spareProject = yield* openThread(
        { ...agents, id: ThreadId.make("thread:long"), gatewayKey: "spare" },
        [byAgent],
      );
      yield* openThread({ ...agents, id: budgetThread }, [byAgent]);
      yield* openThread({ ...agents, id: financeThread }, [byAgent]);
      const names = yield* Effect.forEach(
        [
          "user",
          "server",
          { threadId: agent },
          { threadId: usersThread },
          { threadId: financeThread },
          { threadId: spareProject },
          { threadId: budgetThread },
          { spendsSpareTokens: true },
          { spendsSpareTokens: false },
        ] as const,
        nameForStart,
      );
      assert.deepEqual(names, [
        "user",
        "own",
        "own",
        "own",
        "own",
        "spare",
        "spare",
        "spare",
        "own",
      ]);
    }).pipe(Effect.provide(makeServer({}))),
  );

  it.effect("gives another key only at the gateway it belongs to", () =>
    Effect.gen(function* () {
      const { choiceOf } = yield* GatewayKeys.GatewayKeys;
      const user = yield* choiceOf(atGateway, "user");
      const spare = yield* choiceOf(atGateway, "spare");
      assert.isTrue(user.name === "user" && Redacted.value(user.key) === USER_KEY);
      assert.isTrue(spare.name === "spare" && Redacted.value(spare.key) === SPARE_KEY);
      assert.isTrue(user.name === "user" && user.url === GATEWAY);
      for (const instanceId of [elsewhere, withoutAddress])
        assert.deepEqual(yield* choiceOf(instanceId, "user"), { name: "own" });
      assert.deepEqual(yield* choiceOf(atGateway, "user", "/goes-elsewhere"), { name: "own" });
      assert.equal((yield* choiceOf(atGateway, "user", "/a-project")).name, "user");
      assert.deepEqual(yield* choiceOf(atGateway, "own"), { name: "own" });
    }).pipe(Effect.provide(makeServer({}))),
  );

  it.effect.each([
    ["no setting", { url: "", userKey: "", spareKey: "", managingThreadId: "" }],
    ["no key", { ...saved, userKey: "" }],
    ["no address", { ...saved, url: "" }],
    ["a key that can't be sent", { ...saved, userKey: "two\r\nlines" }],
    [
      "a key its vault doesn't hold",
      {
        ...saved,
        userKey: { provider: SecretProviderId.make("vault"), reference: "op://Private/User/key" },
      },
    ],
  ] as const)("uses the instance's own key with %s, and never logs one", ([, gatewayBudget]) => {
    const lines: Array<unknown> = [];
    return Effect.gen(function* () {
      const { choiceOf } = yield* GatewayKeys.GatewayKeys;
      assert.deepEqual(yield* choiceOf(atGateway, "user"), { name: "own" });
      for (const secret of [USER_KEY, SPARE_KEY, "two"])
        assert.notInclude(JSON.stringify(lines), secret);
    }).pipe(Effect.provide(makeServer({ gatewayBudget, lines })));
  });

  it.effect.each([
    ["nothing is saved", { ...saved, url: "", userKey: "", spareKey: "" }, false],
    ["only an address is saved", { ...saved, userKey: "", spareKey: "" }, false],
    ["one key is saved", { ...saved, userKey: "" }, true],
  ] as const)("says whether other keys are set when %s", ([, gatewayBudget, expected]) =>
    Effect.gen(function* () {
      const { areSet } = yield* GatewayKeys.GatewayKeys;
      assert.strictEqual(yield* areSet, expected);
    }).pipe(Effect.provide(makeServer({ gatewayBudget }))),
  );

  it.effect("keeps a choice for five seconds, or until the setting changes", () => {
    const addressReads: Array<ProviderInstanceId> = [];
    return Effect.gen(function* () {
      const { choiceOf, changes } = yield* GatewayKeys.GatewayKeys;
      const settings = yield* ServerSettings.ServerSettingsService;
      const heard = yield* Queue.unbounded<void>();
      yield* changes.pipe(
        Stream.runForEach(() => Queue.offer(heard, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* choiceOf(atGateway, "user");
      yield* choiceOf(atGateway, "user");
      assert.lengthOf(addressReads, 1);
      yield* TestClock.adjust("6 seconds");
      yield* choiceOf(atGateway, "user");
      assert.lengthOf(addressReads, 2);

      yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      yield* settings.updateSettings({ gatewayBudget: { userKey: "another-made-up-key" } });
      yield* Queue.take(heard);
      assert.equal(yield* Queue.size(heard), 0);
      const user = yield* choiceOf(atGateway, "user");
      assert.isTrue(user.name === "user" && Redacted.value(user.key) === "another-made-up-key");
    }).pipe(Effect.provide(makeServer({ addressReads })));
  });

  it.effect("reads an instance's address again once the instances change", () => {
    const addressReads: Array<ProviderInstanceId> = [];
    return Effect.gen(function* () {
      const instanceChanges = yield* PubSub.unbounded<void>();
      yield* Effect.gen(function* () {
        const { choiceOf } = yield* GatewayKeys.GatewayKeys;
        yield* choiceOf(atGateway, "user");
        yield* PubSub.publish(instanceChanges, undefined);
        yield* Effect.yieldNow;
        yield* choiceOf(atGateway, "user");
        assert.lengthOf(addressReads, 2);
      }).pipe(Effect.provide(makeServer({ addressReads, instanceChanges })));
    });
  });

  it("puts another key in Claude's environment in place of the instance's own", () => {
    const environment = { ANTHROPIC_BASE_URL: GATEWAY, ANTHROPIC_API_KEY: "own", PATH: "/bin" };
    assert.strictEqual(GatewayKeys.withClaudeKey(environment, { name: "own" }), environment);
    assert.deepEqual(
      GatewayKeys.withClaudeKey(environment, {
        name: "user",
        url: GATEWAY,
        key: Redacted.make(USER_KEY),
      }),
      {
        ANTHROPIC_BASE_URL: GATEWAY,
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_AUTH_TOKEN: USER_KEY,
        PATH: "/bin",
      },
    );
    const settings = { model: "x", env: { ANTHROPIC_API_KEY: "own", OTHER: "1" } };
    assert.deepEqual(GatewayKeys.withoutOwnClaudeKey(settings), {
      ...settings,
      apiKeyHelper: "",
      env: { ANTHROPIC_API_KEY: "", OTHER: "1" },
    });
  });
});
