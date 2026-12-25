import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2LinkOrigin,
  ProviderInstanceId,
  RunId,
  SecretProviderId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { Tool } from "effect/ai";
import { describe } from "vite-plus/test";

import {
  FAKE_GATEWAY_URL,
  FAKE_MANAGER_KEY,
  FAKE_READER_KEY,
  fakeBudgets,
  fakeClaudeBudget,
  makeFakeBudgetGateway,
} from "../../../../testkit/FakeBudgetGateway.ts";
import * as AppKeys from "../../../appKeys/AppKeys.ts";
import * as GatewayBudgetClient from "../../../gatewayBudget/GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "../../../gatewayBudget/GatewayBudgetConnection.ts";
import { OrchestratorProjectionError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ServerSettingsModule from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreads, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as GatewayBudgetHandlers from "./handlers.ts";
import { type GatewayBudgetInput, GatewayBudgetToolkit } from "./tools.ts";

const managing = ThreadId.make("thread-budget");
const worker = ThreadId.make("thread-worker");
const gone = ThreadId.make("thread-gone");
const unread = ThreadId.make("thread-unread");
const wrongThreadText =
  'Only the thread "Budget" may change the gateway budget. Send it what you need.';
const nobodyText =
  "Nobody may change the gateway budget here until the user picks the thread for it in Settings → Providers.";

const isAnswer = Schema.is(Schema.Struct({ answer: Schema.String }));
const isFailure = Schema.is(Schema.Struct({ code: Schema.String, message: Schema.String }));

const byThread = (
  threadId: ThreadId,
  {
    compute,
    ...options
  }: {
    readonly subagent?: boolean;
    readonly compute?: McpInvocationContext.McpComputeAccess;
  } = {},
): McpInvocationContext.McpInvocationScope => ({
  ...(compute === undefined ? {} : { compute }),
  environmentId: EnvironmentId.make("environment:budget"),
  requestNamespace: `provider:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    ...options,
  },
  client: undefined,
  capabilities: new Set(["orchestration" as const]),
  issuedAt: 0,
});

const byClient = (
  client: Omit<McpInvocationContext.McpClientCaller, "sessionId" | "label">,
): McpInvocationContext.McpInvocationScope => ({
  ...byThread(managing),
  thread: undefined,
  client: { sessionId: "session", label: "Elsewhere", ...client },
});

const connected = (settings: Partial<ServerSettings["gatewayBudget"]> = {}) => {
  const gateway = makeFakeBudgetGateway();
  const threads: {
    activeRunId: RunId | null;
    linkOrigin?: OrchestrationV2LinkOrigin;
  } = { activeRunId: RunId.make("run-1") };
  const counted: { unclaimed: AppKeys.UnclaimedAppCalls | null } = { unclaimed: null };
  const dependencies = Layer.mergeAll(
    NodeCrypto.layer,
    Layer.effect(
      AppKeys.AppKeys,
      Effect.map(AppKeys.AppKeys, (none) =>
        AppKeys.AppKeys.of({ ...none, unclaimedToday: Effect.sync(() => counted.unclaimed) }),
      ),
    ).pipe(Layer.provide(AppKeys.layerNone)),
    GatewayBudgetConnection.layer.pipe(
      Layer.provideMerge(GatewayBudgetClient.layer.pipe(Layer.provide(gateway.layer))),
      Layer.provide(
        Layer.succeed(
          SecretResolver.SecretResolver,
          SecretResolver.SecretResolver.of({
            read: (references) => Effect.succeed(references.map(() => undefined)),
            invalidate: () => Effect.void,
            label: (provider) => Effect.succeed(provider),
          }),
        ),
      ),
      Layer.provideMerge(
        ServerSettingsModule.layerTest({
          gatewayBudget: {
            url: FAKE_GATEWAY_URL,
            key: FAKE_MANAGER_KEY,
            managingThreadId: managing,
            ...settings,
          },
        }),
      ),
    ),
    liveThreads({
      getThreadShell: (id) =>
        id === unread
          ? Effect.fail(new OrchestratorProjectionError({ threadId: id }))
          : Effect.sync(() =>
              id === gone
                ? null
                : {
                    ...liveThreadShell(id, { activeRunId: threads.activeRunId }),
                    ...(threads.linkOrigin === undefined ? {} : { linkOrigin: threads.linkOrigin }),
                    title: id === managing ? "Budget" : id,
                  },
            ),
    }),
  );
  const layerHandlers = McpToolAccess.HandlersLayer.layer(GatewayBudgetHandlers.layer).pipe(
    Layer.provideMerge(dependencies),
  );
  const call = (input: GatewayBudgetInput, scope = byThread(managing)) =>
    GatewayBudgetToolkit.pipe(
      Effect.flatMap((kit) =>
        kit.handle("t3_gateway_budget", input as Schema.Json).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((results) => results.at(-1)?.result),
        ),
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    );
  const answer = (input: GatewayBudgetInput, scope?: McpInvocationContext.McpInvocationScope) =>
    call(input, scope).pipe(
      Effect.map((result) => {
        if (!isAnswer(result)) return assert.fail(JSON.stringify(result));
        return result.answer;
      }),
    );
  const failure = (input: GatewayBudgetInput, scope?: McpInvocationContext.McpInvocationScope) =>
    call(input, scope).pipe(
      Effect.map((result) => {
        if (!isFailure(result)) return assert.fail(JSON.stringify(result));
        return { code: result.code, message: result.message };
      }),
    );
  const changes = () => gateway.requests.filter(({ method }) => method === "POST");
  const keepsChanges = (inForce: (id: string) => boolean = () => true) =>
    Object.defineProperty(gateway, "budgets", {
      get: () => ({
        ...fakeBudgets,
        changes: changes().flatMap(({ body }) =>
          body !== null && inForce(String(body.id))
            ? [{ id: String(body.id), op: "mode", until: "2030-01-01T18:00:00Z" }]
            : [],
        ),
      }),
    });
  return {
    gateway,
    threads,
    counted,
    layerHandlers,
    call,
    answer,
    failure,
    changes,
    keepsChanges,
  };
};

const nitro: GatewayBudgetInput = {
  action: "set_mode",
  key: "swarm",
  mode: "nitro",
  minutes: 180,
  reason: "approved work waits",
};
const { minutes: _minutes, ...withoutMinutes } = nitro;
const { key: _key, ...withoutKeyName } = nitro;
const { mode: _mode, ...withoutMode } = nitro;
const changing: ReadonlyArray<GatewayBudgetInput> = [
  nitro,
  { ...nitro, mode: "default" },
  { action: "limits", state: "off", minutes: 60, reason: "a release" },
  { action: "limits", state: "on", reason: "done" },
  { action: "extra", dollars: 20, minutes: 60, reason: "a release" },
  { action: "extra" },
];

describe("who may change the gateway budget", () => {
  it.effect("refuses every caller but the managing thread before the gateway is asked", () => {
    const { failure, gateway, layerHandlers } = connected();
    return Effect.gen(function* () {
      for (const scope of [
        byThread(worker),
        byThread(ThreadId.make(`thread:delegated-task:${managing}`), { subagent: true }),
        byThread(ThreadId.make(`${managing}-fork`)),
        ...(["bound", "bound_root", "bound_ask", "granted"] as const).map((compute) =>
          byThread(worker, { compute }),
        ),
        byClient({ access: "full-access" }),
        byClient({ access: "read-only" }),
        byClient({ access: "approval-required", linked: true }),
        byClient({
          access: "full-access",
          linked: true,
          senderThread: {
            environmentId: EnvironmentId.make("environment:budget"),
            threadId: managing,
            title: "Budget",
          },
        }),
      ]) {
        for (const input of changing) {
          assert.deepEqual(yield* failure(input, scope), {
            code: "capability_denied",
            message: wrongThreadText,
          });
        }
      }
      assert.deepEqual(gateway.requests, []);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("lets nobody change anything while no thread is picked or no gateway is set", () =>
    Effect.gen(function* () {
      for (const settings of [{ managingThreadId: "" }, { url: "" }, { key: "" }]) {
        const { failure, gateway, layerHandlers } = connected(settings);
        for (const scope of [byThread(managing), byThread(worker)]) {
          assert.deepEqual(yield* failure(nitro, scope).pipe(Effect.provide(layerHandlers)), {
            code: "capability_denied",
            message: nobodyText,
          });
        }
        assert.deepEqual(gateway.requests, []);
      }
    }),
  );

  it.effect("says so when the picked thread is gone", () => {
    const { failure, layerHandlers } = connected({ managingThreadId: gone });
    return Effect.gen(function* () {
      const refused = yield* failure(nitro, byThread(worker));
      assert.equal(refused.code, "capability_denied");
      assert.include(refused.message, "it is no longer here");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("does not call the picked thread gone when it can't be looked up", () => {
    const { failure, gateway, layerHandlers } = connected({ managingThreadId: unread });
    return Effect.gen(function* () {
      const refused = yield* failure(nitro, byThread(worker));
      assert.equal(refused.code, "capability_denied");
      assert.include(refused.message, "Its name can't be read right now");
      assert.deepEqual(gateway.requests, []);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("a server whose key may only read sends nobody to pick a thread there", () =>
    Effect.gen(function* () {
      for (const managingThreadId of ["", managing]) {
        const { answer, layerHandlers } = connected({ key: FAKE_READER_KEY, managingThreadId });
        const text = yield* answer({ action: "status" }).pipe(Effect.provide(layerHandlers));
        assert.include(text, "The key on this server may only read.");
        assert.notInclude(text, "This thread may change the budget.");
        assert.notInclude(text, "Nobody may change");
      }
    }),
  );

  it.effect("refuses the managing thread once its turn is over", () => {
    const { failure, gateway, layerHandlers, threads } = connected();
    threads.activeRunId = null;
    return Effect.gen(function* () {
      assert.equal((yield* failure(nitro)).code, "parent_not_active");
      assert.deepEqual(gateway.requests, []);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("refuses the picked thread when a link paired below full access started it", () => {
    const { failure, gateway, layerHandlers, threads } = connected();
    threads.linkOrigin = {
      sessionId: "session-link",
      label: "Elsewhere",
      access: "approval-required",
    };
    return Effect.gen(function* () {
      assert.equal((yield* failure(nitro)).code, "capability_denied");
      assert.deepEqual(gateway.requests, []);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("tells only the picked thread that the address or the key is broken", () =>
    Effect.gen(function* () {
      for (const [settings, said] of [
        [{ url: "gateway" }, "gateway address"],
        [
          { key: { provider: SecretProviderId.make("vault"), reference: "op://x/y" } },
          "can't be read",
        ],
      ] as const) {
        const { failure, layerHandlers } = connected(settings);
        for (const scope of [byThread(worker), byClient({ access: "read-only" })]) {
          assert.deepEqual(yield* failure(nitro, scope).pipe(Effect.provide(layerHandlers)), {
            code: "capability_denied",
            message: wrongThreadText,
          });
        }
        const refused = yield* failure(nitro).pipe(Effect.provide(layerHandlers));
        assert.equal(refused.code, "orchestration_error");
        assert.include(refused.message, said);
      }
    }),
  );

  it.effect("keeps a change from being sent to a linked environment", () => {
    const { failure, gateway, layerHandlers } = connected();
    return Effect.gen(function* () {
      const refused = yield* failure({
        ...nitro,
        environmentId: EnvironmentId.make("environment:other"),
      });
      assert.equal(refused.code, "invalid_request");
      assert.deepEqual(gateway.requests, []);
    }).pipe(Effect.provide(layerHandlers));
  });
});

describe("changing the gateway budget", () => {
  it("tells a model that its amounts are plain numbers, so none is sent as text", () => {
    const schema = Tool.getJsonSchema(GatewayBudgetToolkit.tools.t3_gateway_budget) as {
      readonly properties: Record<string, object>;
    };
    for (const amount of ["hours", "dollars", "minutes"]) {
      const told = JSON.stringify(schema.properties[amount]);
      assert.include(told, '"type":"number"');
      assert.notInclude(told, '"type":"string"');
    }
  });

  it.effect("sends the caller's thread, and says what is in force and what is left", () => {
    const { answer, changes, keepsChanges, layerHandlers } = connected();
    keepsChanges();
    return Effect.gen(function* () {
      assert.equal(
        yield* answer(nitro),
        "swarm is nitro until 2030-01-01T18:00Z. Agents have added $0 of today's $300 and used 0 of 1 free resets. The day renews at 2030-01-02T05:00Z. A change lasts 720 minutes at most.",
      );
      assert.include(
        yield* answer({ action: "limits", state: "off", minutes: 60, reason: "a release" }),
        "Limits are off until 2030-01-01T18:00Z.",
      );
      assert.include(
        yield* answer({ action: "extra", dollars: 20, minutes: 60, reason: "a release" }),
        "Limited keys may spend $20 more until 2030-01-01T18:00Z. Asking for the same again in this turn adds nothing.",
      );
      assert.include(
        yield* answer({ ...nitro, mode: "default" }),
        "swarm is back to its own mode.",
      );
      assert.include(
        yield* answer({ action: "limits", state: "on", reason: "done" }),
        "Limits are on.",
      );
      assert.deepEqual(
        changes().map(({ body }) => {
          const { id: _, ...sent } = body ?? {};
          return sent;
        }),
        [
          {
            op: "mode",
            key: "swarm",
            mode: "nitro",
            minutes: 180,
            reason: "approved work waits",
            thread: managing,
          },
          { op: "limits", state: "off", minutes: 60, reason: "a release", thread: managing },
          { op: "extra", usd: 20, minutes: 60, reason: "a release", thread: managing },
          {
            op: "mode",
            key: "swarm",
            mode: "default",
            reason: "approved work waits",
            thread: managing,
          },
          { op: "limits", state: "on", reason: "done", thread: managing },
        ],
      );
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("counts a repeat in one turn once, and the same change in the next turn anew", () => {
    const { answer, changes, keepsChanges, layerHandlers, threads } = connected();
    keepsChanges();
    const ids = () => changes().map(({ body }) => body?.id);
    const extra: GatewayBudgetInput = {
      action: "extra",
      dollars: 200,
      minutes: 60,
      reason: "a release",
    };
    return Effect.gen(function* () {
      yield* answer(extra);
      yield* answer({ ...extra, reason: "  a\n release " });
      assert.equal(ids()[0], ids()[1]);
      yield* answer({ ...extra, dollars: 50 });
      threads.activeRunId = RunId.make("run-2");
      yield* answer({ ...extra, dollars: 50 });
      assert.lengthOf(new Set(ids()), 3);
      for (const id of ids()) assert.match(String(id), /^t3-[0-9a-f]{64}$/);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("ends a change again however often it is asked", () => {
    const { answer, changes, layerHandlers } = connected();
    return Effect.gen(function* () {
      yield* answer({ ...nitro, mode: "default" });
      yield* answer({ ...nitro, mode: "default" });
      assert.lengthOf(new Set(changes().map(({ body }) => body?.id)), 2);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("says when a repeat brought nothing back", () => {
    const { answer, keepsChanges, layerHandlers } = connected();
    keepsChanges(() => false);
    return Effect.gen(function* () {
      const text = yield* answer(nitro);
      assert.include(text, "it is not in force now");
      assert.include(text, "give another reason");
      assert.notInclude(text, "swarm is nitro");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("passes on the gateway's refusal: the bound, what was asked and what is left", () => {
    const { failure, answer, layerHandlers } = connected();
    return Effect.gen(function* () {
      assert.deepEqual(yield* failure({ ...nitro, minutes: 900 }), {
        code: "invalid_request",
        message:
          "Gateway budget: A change may last 720 minutes at most. The bound is 720 minutes, this would make it 900 minutes. Nothing was changed.",
      });
      yield* answer({ action: "extra", dollars: 120, minutes: 60, reason: "a release" });
      assert.deepEqual(
        yield* failure({ action: "extra", dollars: 200, minutes: 60, reason: "more" }),
        {
          code: "capability_denied",
          message:
            "Gateway budget: $180 of today's $300 is left to grant. The bound is $300, this would make it $320. Only the user can raise it. Nothing was changed.",
        },
      );
      assert.equal((yield* failure({ ...nitro, key: "builders" })).code, "capability_denied");
      assert.include(
        (yield* failure({ ...nitro, mode: "off" })).message,
        "swarm may be set to limited, spare, nitro, default.",
      );
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("reads a refusal code or a reason that is also a property of every object", () => {
    const { answer, failure, gateway, layerHandlers } = connected();
    return Effect.gen(function* () {
      gateway.budgets = {
        ...fakeBudgets,
        providers: [{ ...fakeClaudeBudget, spare: { open: false, closed_reason: "constructor" } }],
      };
      assert.include(yield* answer({ action: "status" }), "Spare: closed, constructor.");
      gateway.fault = {
        _tag: "Answers",
        status: 422,
        body: '{"version":1,"error":{"code":"toString","message":"No.","bound":10,"asked":20}}',
      };
      assert.deepEqual(yield* failure(nitro), {
        code: "invalid_request",
        message: "Gateway budget: No. The bound is 10, this would make it 20. Nothing was changed.",
      });
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("words a used-up day as the design does", () => {
    const { failure, gateway, layerHandlers } = connected();
    gateway.fault = {
      _tag: "Answers",
      status: 422,
      body: JSON.stringify({
        version: 1,
        error: {
          code: "over_daily_usd",
          message:
            "Agents have added today's $300. Only the user can raise it. The day renews at 05:00Z.",
          bound: 300,
          asked: 340,
        },
      }),
    };
    return Effect.gen(function* () {
      const { message } = yield* failure(nitro);
      assert.isTrue(
        message.startsWith(
          "Gateway budget: agents have added today's $300. Only the user can raise it.",
        ),
      );
      assert.lengthOf(message.match(/Only the user can raise it/g) ?? [], 1);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("asks for what a change lacks without asking the gateway", () => {
    const { failure, gateway, layerHandlers } = connected();
    return Effect.gen(function* () {
      for (const input of [
        { ...nitro, reason: " " },
        { ...nitro, reason: "x".repeat(501) },
        withoutMinutes,
        { ...nitro, minutes: 1.5 },
        withoutKeyName,
        withoutMode,
        { action: "limits", minutes: 60, reason: "a release" },
        { action: "extra", minutes: 60, reason: "a release" },
        { action: "extra", dollars: 0, minutes: 60, reason: "a release" },
      ] as const) {
        const refused = yield* failure(input);
        assert.equal(refused.code, "invalid_request");
        assert.include(refused.message, "Nothing was changed.");
      }
      assert.deepEqual(gateway.requests, []);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("tells a reader's key apart from a refused change", () => {
    const { failure, layerHandlers } = connected({ key: FAKE_READER_KEY });
    return Effect.gen(function* () {
      const refused = yield* failure(nitro);
      assert.equal(refused.code, "capability_denied");
      assert.include(refused.message, "may only read the gateway budget");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("leaves open whether a change was made when the gateway's answer is lost", () => {
    const { failure, gateway, layerHandlers } = connected();
    return Effect.gen(function* () {
      for (const fault of [
        { _tag: "Down" },
        { _tag: "Answers", status: 200, body: "{" },
      ] as const) {
        gateway.fault = fault;
        const before = gateway.requests.length;
        const refused = yield* failure(nitro);
        assert.equal(refused.code, "orchestration_error");
        assert.include(refused.message, "Whether the change was made is unknown.");
        assert.lengthOf(gateway.requests, before + 1);
      }
      gateway.fault = { _tag: "Answers", status: 401, body: "{}" };
      assert.include((yield* failure(nitro)).message, "Nothing was changed.");
    }).pipe(Effect.provide(layerHandlers));
  });
});

describe("reading the gateway budget", () => {
  it.effect("tells any caller what is left, when it opens and what was refused", () => {
    const { answer, layerHandlers } = connected();
    return Effect.gen(function* () {
      const text = yield* answer({ action: "status" }, byThread(worker));
      for (const said of [
        "Agents have added $0 of today's $300 and used 0 of 1 free resets.",
        "Limited keys share $6.20 now, $210 at most. Opens again 2030-01-01T15:39Z.",
        "Spare: closed. Opens when limited keys have $52.50. Not before: 2030-01-01T17:39Z. $136 expected by 2030-01-02T00:00Z.",
        "Login 1 (a…@example.com): 22% used, resets 2030-01-08T09:00Z",
        "swarm: limited. $171 today, $640 in 7 days. Refused today: 212 over the pace.",
        "builders: free. $12 today, $38 in 7 days. Guaranteed on claude: $18 left of $30 today.",
        "codex: Not enforced yet",
        "Limited keys: what they have left is unknown.",
        wrongThreadText,
      ]) {
        assert.include(text, said);
      }
      assert.include(yield* answer({ action: "status" }), "This thread may change the budget.");
      assert.include(
        yield* answer({ action: "status" }, byClient({ access: "read-only" })),
        wrongThreadText,
      );
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("says what this key spent today that no thread holds, and which app keys did", () => {
    const { answer, counted, gateway, layerHandlers } = connected();
    const status = () => answer({ action: "status" }, byThread(worker));
    return Effect.gen(function* () {
      assert.notInclude(yield* status(), "on no thread");
      counted.unclaimed = { usd: 84, partial: false, strangers: [] };
      assert.include(yield* status(), "On this key, but on no thread: about $84 today.\n\nOnly");
      counted.unclaimed = {
        usd: 84.5,
        partial: true,
        strangers: [
          { label: "nightly\neval", usd: 2 },
          { label: FAKE_MANAGER_KEY, usd: 9 },
          ...Array.from({ length: 10 }, (_, at) => ({ label: `old ${at}`, usd: 0.5 })),
        ],
      };
      const said = yield* status();
      assert.include(said, "about $84.50 today. A linked machine did not answer");
      assert.include(said, "not only today:\n- [key]: $9\n- nightly eval: $2\n- old 0: $0.50");
      assert.include(said, "- and 2 more");
      gateway.budgets = { ...fakeBudgets, enabled: false };
      assert.include(yield* status(), "about $84.50 today.");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("never shows an unknown amount as $0, and takes unknown spare as wait", () => {
    const { answer, gateway, layerHandlers } = connected();
    gateway.budgets = {
      ...fakeBudgets,
      limits: null,
      agent_bounds: null,
      levels_stale: true,
      keys: null,
      providers: [
        {
          ...fakeClaudeBudget,
          pot: null,
          pace_usd_per_hour: null,
          logins: null,
          spare: { open: true, since: "2030-01-01T14:00:00Z", usd_now: null, usd_expected: null },
        },
      ],
    };
    return Effect.gen(function* () {
      const text = yield* answer({ action: "status" });
      assert.include(text, "Spare: open, but how much is unknown. Wait");
      assert.include(text, "what they have left is unknown");
      assert.include(text, "What agents may still add today is unknown.");
      assert.include(text, "At least one login has none from the last hour.");
      assert.include(text, "Limits are enforced, but not while what is left is unknown");
      assert.notMatch(text, /\$0|null|undefined|NaN/);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("tells an unknown free reset, opening or level apart from none", () => {
    const { answer, gateway, layerHandlers } = connected();
    const login = { login: "a…@example.com", enabled: true };
    gateway.budgets = {
      ...fakeBudgets,
      levels_stale: null,
      providers: [
        {
          ...fakeClaudeBudget,
          pot: { usd: 0, cap_usd: 210, opens_at: null },
          logins: [
            { ...login, index: "1", free_resets: null },
            { ...login, index: "2", free_resets: 0 },
          ],
        },
      ],
    };
    gateway.forecast = {
      version: 1,
      now: "2030-01-01T15:00:00Z",
      hours: 9,
      providers: [
        { provider: "claude", spare_now_usd: 0, spare_opens_at: null, spare_expected_usd: 136 },
      ],
    };
    return Effect.gen(function* () {
      const text = yield* answer({ action: "status" });
      assert.include(text, "Whether every login has one from the last hour is unknown.");
      assert.include(
        text,
        "Limited keys share $0 now, $210 at most. When it opens again is unknown.",
      );
      const logins = text.split("\n").filter((line) => line.startsWith("- Login "));
      assert.include(logins[0], "free resets unknown");
      assert.notInclude(logins[1], "free reset");
      assert.include(
        yield* answer({ action: "forecast" }),
        "No spare now, and when it opens is unknown. Spare over these hours: $136.",
      );
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("never says a limit binds while limits are off or an extra is in force", () => {
    const { answer, gateway, layerHandlers } = connected();
    const empty = {
      ...fakeClaudeBudget,
      pot: { usd: 0, cap_usd: 210, opens_at: "2030-01-01T15:39:00Z" },
    };
    return Effect.gen(function* () {
      gateway.budgets = {
        ...fakeBudgets,
        limits: { on: false, off_until: "2030-01-01T18:00:00Z" },
        providers: [empty],
      };
      const off = yield* answer({ action: "status" });
      assert.include(off, "claude: Limits are off: limited keys are not refused.");
      assert.notInclude(off, "Limits are enforced");
      assert.notInclude(off, "Opens again");

      gateway.budgets = {
        ...fakeBudgets,
        providers: [empty],
        changes: [{ id: "x1", op: "extra", value: 100, until: "2030-01-01T18:00:00Z" }],
      };
      const extra = yield* answer({ action: "status" });
      assert.include(
        extra,
        "Beyond this they may spend what is left of the extra under Changes in force.",
      );
      assert.include(extra, "extra $100 until 2030-01-01T18:00Z");

      gateway.budgets = {
        ...fakeBudgets,
        enforce: "off",
        providers: [{ ...empty, enforcing: false }],
      };
      const unenforced = yield* answer({ action: "status" });
      assert.include(unenforced, "claude: Not enforced: limited keys");
      assert.include(unenforced, "\nLimits are off: no provider enforces yet.");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("says which login blocks nitro from using a free reset, and why", () => {
    const { answer, gateway, layerHandlers } = connected();
    const login = { login: "a…@example.com", enabled: true };
    gateway.budgets = {
      ...fakeBudgets,
      providers: [
        {
          ...fakeClaudeBudget,
          logins: [
            { ...login, index: "1", redeem_blocked: "unread" },
            { ...login, index: "2", redeem_blocked: "no_organization_id" },
            { ...login, index: "3", redeem_blocked: "constructor" },
            { ...login, index: "4", redeem_blocked: null },
          ],
        },
      ],
    };
    return Effect.gen(function* () {
      const lines = (yield* answer({ action: "status" }))
        .split("\n")
        .filter((line) => line.startsWith("- Login "));
      const blocks = "blocks nitro from using a free reset:";
      assert.include(lines[0], `${blocks} it has no reading from the last hour`);
      assert.include(lines[1], `${blocks} its organization id is missing`);
      assert.include(lines[2], `${blocks} constructor`);
      assert.notInclude(lines[3], "nitro");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("reads what a newer gateway adds: fields, kinds, modes and reasons", () => {
    const { answer, gateway, layerHandlers } = connected();
    gateway.budgets = {
      ...fakeBudgets,
      surprise: { a: 1 },
      keys: [
        {
          key: "swarm",
          mode: "turbo",
          mode_in_file: "limited",
          mode_until: "2030-01-01T18:00:00Z",
          set_by_thread: managing,
          reason: "a trial",
          today: { calls: 1, usd: 2.5 },
          week: { calls: 1, usd: 2.5 },
          refused: null,
          mood: "good",
        },
      ],
      changes: [{ id: "c1", op: "pause", key: "swarm", value: { deep: true }, until: null }],
      events: [
        {
          id: "e1",
          at: "2030-01-01T14:00:00Z",
          kind: "meteor_strike",
          reason: "sky",
          detail: { count: 3, message: "line one\nline two" },
        },
      ],
      problems: [{ code: "x", message: "The names file is missing." }],
      unpriced_models: ["new-model"],
    };
    return Effect.gen(function* () {
      const text = yield* answer({ action: "status" });
      assert.include(
        text,
        'swarm: turbo until 2030-01-01T18:00Z by thread "Budget" (a trial), else limited. $2.50 today, $2.50 in 7 days. Refused today: unknown.',
      );
      assert.include(text, 'pause swarm {"deep":true} until unknown');
      assert.include(text, "2030-01-01T14:00Z: meteor strike (sky) x3 line one line two");
      assert.include(text, "The names file is missing.");
      assert.include(text, "new-model");
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("forecasts for the hours asked, 9 by default", () => {
    const { answer, failure, gateway, layerHandlers } = connected();
    return Effect.gen(function* () {
      const text = yield* answer({ action: "forecast" }, byThread(worker));
      assert.include(
        text,
        "claude: No spare now, expected to open 2030-01-01T17:39Z. Spare over these hours: $136. Limited keys may spend: $157. A free reset of login 1 (a…@example.com) expires 2030-01-03T04:00Z.",
      );
      assert.include(text, "codex: Spare now is unknown. Wait");
      yield* answer({ action: "forecast", hours: 24 });
      assert.deepEqual(
        gateway.requests.map(({ query }) => query.hours),
        ["9", "24"],
      );
      for (const hours of [0, 1.5, 169]) {
        assert.equal((yield* failure({ action: "forecast", hours })).code, "invalid_request");
      }
      assert.lengthOf(gateway.requests, 2);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("says a gateway without budgets limits nothing, for a status and a forecast", () => {
    const { answer, gateway, layerHandlers } = connected();
    const off = {
      version: 1,
      enabled: false,
      problems: [{ code: "config_invalid", message: "key-budgets did not validate" }],
    };
    gateway.budgets = off;
    gateway.forecast = off;
    return Effect.gen(function* () {
      for (const action of ["status", "forecast"] as const) {
        const text = yield* answer({ action });
        assert.include(text, "budgets are off");
        assert.include(text, "Problems\n- key-budgets did not validate");
      }
      assert.lengthOf(gateway.requests, 2);
    }).pipe(Effect.provide(layerHandlers));
  });

  it.effect("says in plain text why the budget can't be read", () =>
    Effect.gen(function* () {
      const idle = connected({ url: "" });
      assert.include(
        yield* idle.answer({ action: "status" }).pipe(Effect.provide(idle.layerHandlers)),
        "not connected to a gateway's budget",
      );
      for (const [settings, said] of [
        [{ url: "gateway" }, "gateway address"],
        [
          { key: { provider: SecretProviderId.make("vault"), reference: "op://x/y" } },
          "can't be read",
        ],
        [{ key: "another-key" }, "does not accept the key"],
      ] as const) {
        const { failure, layerHandlers } = connected(settings);
        const refused = yield* failure({ action: "status" }).pipe(Effect.provide(layerHandlers));
        assert.equal(refused.code, "orchestration_error");
        assert.include(refused.message, said);
      }
      for (const [fault, said] of [
        [{ _tag: "Down" }, "did not answer"],
        [{ _tag: "Answers", status: 404, body: "" }, "has no budgets"],
        [{ _tag: "Answers", status: 200, body: '{"version":2}' }, "T3 Code needs an update"],
        [{ _tag: "Answers", status: 200, body: "{}" }, "can't read"],
      ] as const) {
        const { failure, gateway, layerHandlers } = connected();
        gateway.fault = fault;
        const refused = yield* failure({ action: "status" }).pipe(Effect.provide(layerHandlers));
        assert.equal(refused.code, "orchestration_error");
        assert.include(refused.message, said);
        assert.lengthOf(gateway.requests, 1);
      }
    }),
  );

  it.effect("gives up on a gateway that hangs, after one request", () => {
    const { failure, gateway, layerHandlers } = connected();
    gateway.fault = { _tag: "Hangs" };
    return Effect.gen(function* () {
      const waiting = yield* failure({ action: "status" }).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("6 seconds");
      assert.include((yield* Fiber.join(waiting)).message, "did not answer");
      assert.lengthOf(gateway.requests, 1);
    }).pipe(Effect.provide(layerHandlers));
  });
});

describe("the gateway key", () => {
  it.effect("is in no answer, error, log or trace, even when the gateway repeats it", () => {
    const { call, gateway, layerHandlers } = connected();
    const spans: Array<Tracer.Span> = [];
    const logged: Array<unknown> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const echoes = `the key is ${FAKE_MANAGER_KEY}, by ${FAKE_GATEWAY_URL}`;
    gateway.budgets = {
      ...fakeBudgets,
      limits: { on: false, off_until: null, set_by_thread: FAKE_MANAGER_KEY, reason: echoes },
      problems: [
        { code: "x", message: echoes },
        { code: "x", message: `${"x".repeat(290)}${FAKE_MANAGER_KEY}` },
      ],
    };
    return Effect.gen(function* () {
      const said = [
        yield* call({ action: "status" }),
        yield* call({ action: "forecast" }),
        yield* call(nitro),
        yield* call({ ...nitro, reason: echoes }),
        yield* call({ ...nitro, key: FAKE_MANAGER_KEY }),
      ];
      for (const status of [400, 401, 422, 500]) {
        gateway.fault = {
          _tag: "Answers",
          status,
          body: JSON.stringify({
            version: 1,
            error: { code: "bad_request", message: echoes, bound: null, asked: null },
          }),
        };
        said.push(yield* call({ action: "status" }), yield* call(nitro));
      }
      const recorded = spans.map((span) => [
        span.name,
        JSON.stringify([
          [...span.attributes],
          span instanceof Tracer.NativeSpan ? span.events : [],
          span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
            ? Cause.pretty(span.status.exit.cause)
            : "",
        ]),
      ]);
      const holdKey = [
        ...said.map((result) => ["answer", JSON.stringify(result)]),
        ...logged.map((message) => ["log", String(message)]),
        ...recorded,
      ].filter(([, text]) => text?.includes(FAKE_MANAGER_KEY));
      assert.isAbove(spans.length, 0);
      assert.include(JSON.stringify(said), "[key]");
      assert.deepEqual(holdKey, []);
      assert.notInclude(JSON.stringify(said), FAKE_MANAGER_KEY.slice(0, 8));
      assert.notInclude(JSON.stringify(said.slice(0, 2)), FAKE_GATEWAY_URL.concat("/v1"));
    }).pipe(
      Effect.provide(layerHandlers),
      Effect.withTracer(tracer),
      Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push(message))])),
    );
  });
});
