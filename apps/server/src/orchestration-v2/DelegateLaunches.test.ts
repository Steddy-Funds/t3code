import * as NodeUtil from "node:util";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type GatewayKeyName,
  ProviderInstanceId,
  type ProviderOutage,
  ProviderThreadId,
  RunAttemptId,
  type ServerProvider,
  TextGenerationError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { GatewayAccess, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { gatewayOpensInMs } from "@t3tools/provider-core/server/outage";
import type { ThreadTitleGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { budgetResumeOrder, type BudgetResumeOrder } from "../budget/budgetPolicy.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import {
  FAKE_GATEWAY_URL,
  FAKE_MANAGER_KEY,
  FAKE_READER_KEY,
  fakeBudgets,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import { codexGatewayAccess } from "../compute/CodexRoute.ts";
import * as GatewayBudgetClient from "../gatewayBudget/GatewayBudgetClient.ts";
import * as GatewayBudgetOpenings from "../gatewayBudget/GatewayBudgetOpenings.ts";
import * as GatewayKeyBudget from "../gatewayBudget/GatewayKeyBudget.ts";
import { type GatewayKeyChoice, GatewayKeys } from "../gatewayBudget/GatewayKeys.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import { outageSentence } from "./outageWords.ts";

const threadId = ThreadId.make("thread:launches");
const providerThreadId = ProviderThreadId.make("provider-thread:launches");
const limited = ProviderInstanceId.make("limited");
const endpoint = { status: "authenticated", endpoint: "https://endpoint.test" } as const;
const uncheckedEndpoint = { status: "unknown", endpoint: endpoint.endpoint } as const;
const plan = { status: "authenticated", type: "max", email: "person@example.test" } as const;

const loginOut =
  "unexpected status 503 Service Unavailable: auth_unavailable: no auth available (providers=codex, model=one)";
const signedOut =
  "unexpected status 401 Unauthorized: Your session has ended. Please log in again.";
const usedUp =
  "unexpected status 503 Service Unavailable: auth_unavailable: Gateway: every Codex login has used up its limit: no auth available (providers=codex, model=one). Opens 1970-01-01 02:00Z. (reset after 2h0m0s)";
const loginOutWords = "auth_unavailable: no auth available (providers=codex, model=one)";
const billOpen =
  "API error 402: Billing verification failed. Go here: https://pay.example.test/bill (billing_error)";
const keyBudget =
  "API Error: Request rejected (429) · Gateway budget: key one has used its pace. Opens 15:39Z. (reset after 30m0s)";
const usedUpWithoutEnd = "unexpected status 429 Too Many Requests: You've hit your usage limit.";
const keyBudgetWithoutEnd =
  "API Error: Request rejected (429) · Gateway budget: key one has used its pace.";
const tooMany = "exceeded retry limit, last status: 429 Too Many Requests";
const overloaded = "unexpected status 503 Service Unavailable: upstream is busy";

const settle = TestClock.adjust(1).pipe(Effect.repeat({ times: 24 }));

type OtherKeys = Partial<Record<Exclude<GatewayKeyName, "own">, string>>;
type Login = Effect.Success<ReturnType<typeof makeLogin>>;
type UsedWindows = Readonly<Record<string, readonly [usedPercent: number, resetsAt?: string]>>;
const LOCKED = "in a vault that waits to be unlocked";

const makeLogin = Effect.fnUntraced(function* (
  initial: ServerProvider["auth"],
  {
    driver = "claudeAgent",
    names = ["one", "two"],
    others = [],
    supportsTextGeneration = true,
    sourceResetsAt = null,
    isChecked = true,
    isAwaitingFirstCheck = false,
    known = {},
    gatewayAccess,
    layerKeyBudget = Layer.empty,
    otherKeys = {},
    areKeysSet = true,
  }: {
    readonly driver?: string;
    readonly names?: ReadonlyArray<string>;
    readonly otherKeys?: OtherKeys;
    readonly areKeysSet?: boolean;
    readonly gatewayAccess?: Effect.Effect<GatewayAccess | undefined>;
    readonly layerKeyBudget?: Layer.Layer<never>;
    readonly known?: Readonly<Record<string, ReadonlyArray<ProviderOutage>>>;
    readonly isChecked?: boolean;
    readonly isAwaitingFirstCheck?: boolean;
    readonly others?: ReadonlyArray<string>;
    readonly supportsTextGeneration?: boolean;
    readonly sourceResetsAt?: string | null;
  } = {},
) {
  const isAntigravity = driver === "antigravity";
  const ids = [limited, ...others.map((id) => ProviderInstanceId.make(id))];
  const asked: string[] = [];
  const started: string[] = [];
  const heldUntil: Array<readonly [model: string, until: number | null]> = [];
  const serves = new Set<string>();
  const silent = new Set<string>();
  const slow = new Set<string>();
  const words = new Map<string, string>();
  const resets = new Map<string, string>();
  const published: Array<ReadonlyMap<ProviderInstanceId, ReadonlyArray<ProviderOutage>>> = [];
  const models = known.limited ? names.map((slug) => ({ slug })) : [];
  let shown: ReadonlyMap<string, ReadonlyArray<ProviderOutage>> = new Map(Object.entries(known));
  let auth = initial;
  let checkedAt = "1970-01-01T00:00:00.000Z";
  let usageLimits: ServerProvider["usageLimits"];
  const report = (instanceId: ProviderInstanceId) =>
    ({
      instanceId,
      driver,
      auth,
      checkedAt,
      models,
      supportsTextGeneration,
      ...(usageLimits && { usageLimits }),
    }) as unknown as ServerProvider;
  const reports = () =>
    [...new Set([...ids, ...Object.keys(known).map((id) => ProviderInstanceId.make(id))])].map(
      (instanceId) => ({ ...report(instanceId), outages: shown.get(instanceId) ?? [] }),
    );
  let keys = otherKeys;
  const keyChanges = yield* Queue.unbounded<void>();
  const setKeys = Effect.fnUntraced(function* (next: OtherKeys, isAnnounced = true) {
    keys = next;
    if (isAnnounced) yield* Queue.offer(keyChanges, undefined);
    yield* settle;
  });
  const keysAsked: Array<GatewayKeyName> = [];
  const instanceReads: Array<ProviderInstanceId> = [];
  const choiceOf = (_id: ProviderInstanceId, name: GatewayKeyName) =>
    Effect.suspend((): Effect.Effect<GatewayKeyChoice> => {
      keysAsked.push(name);
      if (name !== "own" && keys[name] === LOCKED) return Effect.never;
      return Effect.succeed(choice(name));
    });
  const choice = (name: GatewayKeyName): GatewayKeyChoice => {
    const key = name === "own" ? undefined : keys[name];
    return name === "own" || key === undefined
      ? { name: "own" }
      : { name, url: FAKE_GATEWAY_URL, key: Redacted.make(key) };
  };
  const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const news = yield* Queue.unbounded<void>();
  const providers = ids.map(
    (instanceId) =>
      ({
        instanceId,
        driverKind: driver,
        ...(gatewayAccess && { gatewayAccess }),
        auth: isAntigravity ? {} : { credentialBinding: { owner: "provider", key: "limited" } },
        snapshot: {
          getSnapshot: Effect.sync(() => ({
            ...report(instanceId),
            ...(!isChecked &&
              (isAntigravity
                ? { auth: { status: "unknown" as const, type: auth.type }, models: [] }
                : { auth: { status: "unknown" as const } })),
          })),
          isAwaitingFirstCheck: Effect.succeed(isAwaitingFirstCheck),
        },
        textGeneration: {
          generateThreadTitle: ({ modelSelection, gatewayKey }: ThreadTitleGenerationInput) =>
            Effect.suspend(() => {
              const model = gatewayKey
                ? `${modelSelection.model} on ${Redacted.value(gatewayKey)}`
                : modelSelection.model;
              asked.push(model);
              if (silent.has(model)) return Effect.never;
              const resetAt = resets.get(model);
              const answer = serves.has(model)
                ? Effect.succeed({ title: "Hello" })
                : Effect.fail(
                    new TextGenerationError({
                      operation: "generateThreadTitle",
                      ...(resetAt && { resetAt }),
                      detail: `Codex CLI command failed: ERROR: ${words.get(model) ?? "API Error: Request rejected (429) · Limit reached."}`,
                    }),
                  );
              return slow.has(model) ? Effect.delay(answer, "5 seconds") : answer;
            }),
        },
      }) as unknown as ProviderInstance,
  );
  const layer = GatewayBudgetOpenings.layer.pipe(
    Layer.provideMerge(DelegateLaunches.layer),
    Layer.provide(layerKeyBudget),
    Layer.provide(
      Layer.succeed(GatewayKeys, {
        areSet: Effect.succeed(areKeysSet),
        nameFor: () => Effect.succeed("own"),
        nameForStart: () => Effect.succeed("own"),
        choiceOf,
        spareAccess: Effect.undefined,
        changes: Stream.fromQueue(keyChanges),
      }),
    ),
    Layer.provide(
      Layer.succeed(UsageLimitResetFallback, {
        resetAt: (_driver, source, model) =>
          Effect.succeed(source === auth.endpoint && model === "one" ? sourceResetsAt : null),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.effect(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
            ...empty,
            getInstance: (id: ProviderInstanceId) =>
              Effect.sync(() => {
                instanceReads.push(id);
                return providers.find(({ instanceId }) => instanceId === id);
              }),
            listInstances: Effect.succeed(providers),
          })),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(reports),
          streamChanges: Stream.fromQueue(changes),
          refreshUsageLimits: () => Effect.void,
          outagesByKey: Effect.sync(
            () =>
              new Map([...shown].filter(([, outages]) => outages.some((out) => out.gatewayKeys))),
          ),
          setOutages: (outages: (typeof published)[number]) =>
            Effect.suspend(() => {
              shown = outages;
              published.push(outages);
              return Queue.offer(news, undefined);
            }),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      ),
    ),
  );
  const outages = (id: string = limited) => shown.get(id) ?? [];
  const publishWindows = Effect.fnUntraced(function* (windows: UsedWindows) {
    usageLimits = {
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      windows: Object.entries(windows).map(([id, [usedPercent, resetsAt]]) => ({
        id,
        kind: "session",
        label: "5h",
        usedPercent,
        ...(resetsAt && { resetsAt }),
      })),
    };
    yield* Queue.offer(changes, reports());
    yield* TestClock.adjust(1);
  });
  const publish = (usedPercent: number, resetsAt: string) =>
    publishWindows({ five_hour: [usedPercent, resetsAt] });
  const signIn = Effect.fnUntraced(function* (next: ServerProvider["auth"]) {
    auth = next;
    checkedAt = DateTime.formatIso(yield* DateTime.now);
    yield* Queue.offer(changes, reports());
    yield* TestClock.adjust(1);
  });
  const refuse = Effect.fnUntraced(function* (model: string, resetAt: string, isDelegated = false) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const at = yield* DateTime.now;
    const failure = {
      class: "usage_limit",
      code: "api_error_429",
      message: "Request rejected (429)",
      retryable: true,
      resetAt,
    } as const;
    yield* launches.observe(
      limited,
      {
        id: TurnItemId.make("refusal"),
        providerThreadId,
        startedAt: at,
        updatedAt: at,
        status: "failed",
        failure,
      },
      { model, isDelegated, timedRetries: new Map() },
    );
  });
  const fail = Effect.fnUntraced(function* (
    model: string,
    text: string,
    {
      isRetrying = false,
      code,
      ...context
    }: {
      readonly isRetrying?: boolean;
      readonly code?: string;
      readonly isProviderSubagent?: boolean;
      readonly gatewayKey?: GatewayKeyName;
    } = {},
  ) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const at = yield* DateTime.now;
    const opensIn = gatewayOpensInMs(text);
    yield* launches.observe(
      limited,
      {
        id: TurnItemId.make("failure"),
        providerThreadId,
        startedAt: at,
        updatedAt: at,
        failure: makeProviderFailure({
          message: text,
          providerText: text,
          ...(code && { code }),
          class: text === usedUpWithoutEnd ? "usage_limit" : "provider_error",
          ...(opensIn !== undefined && {
            resetAt: DateTime.formatIso(DateTime.add(at, { milliseconds: opensIn })),
          }),
        }),
        ...(isRetrying
          ? { status: "running", retry: { attempt: 1, maxAttempts: 5, retryDelayMs: null } }
          : { status: "failed" }),
      },
      { model, timedRetries: new Map(), ...context },
    );
    yield* TestClock.adjust(1);
  });
  const check = Effect.fnUntraced(function* (
    model: string,
    id: string = limited,
    gatewayKey?: GatewayKeyName,
  ) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    return yield* launches.check(ProviderInstanceId.make(id), model, undefined, gatewayKey);
  });
  /** The start of a sub-agent. One that is not accepted keeps the login in use. */
  const start = (
    model: string,
    id = model,
    isAccepted = true,
    isRoots = false,
    wantedKey: GatewayKeyName = "own",
    readBudgetOrder: Effect.Effect<BudgetResumeOrder> = Effect.succeed(budgetResumeOrder({})),
    parent = threadId,
    resumesBudget = false,
  ) =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const setLimitedUntil = (until: number | null) =>
        Effect.sync(() => void heldUntil.push([model, until]));
      const slot = { capacity: 4, release: Effect.void, setLimitedUntil };
      const attempt = RunAttemptId.make(id);
      const readGatewayKey = Effect.map(choiceOf(limited, wantedKey), ({ name }) => name);
      const { valid } = yield* launches.acquire(
        limited,
        parent,
        attempt,
        { ...slot, waitsForBudgetOnly: isRoots, readGatewayKey, readBudgetOrder, resumesBudget },
        model,
      );
      assert.isTrue(yield* valid(yield* readGatewayKey));
      started.push(id);
      if (isAccepted) yield* launches.accepted(attempt);
      return yield* Effect.never;
    }).pipe(Effect.scoped, Effect.forkScoped);
  /** A turn of a top-level thread that starts now and is answered. */
  const answer = Effect.fnUntraced(function* (model: string, gatewayKey?: GatewayKeyName) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    yield* TestClock.adjust(1);
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const turn = { instanceId: limited, model, startedAt, gatewayKey };
    yield* launches.finish(RunAttemptId.make("top-level"), true, turn);
    yield* TestClock.adjust("40 seconds");
  });
  return {
    layer,
    asked,
    started,
    published,
    nextNews: Queue.take(news),
    shown: heldUntil,
    serves,
    silent,
    slow,
    words,
    resets,
    outages,
    keysAsked,
    instanceReads,
    setKeys,
    publish,
    publishWindows,
    signIn,
    refuse,
    fail,
    check,
    start,
    answer,
  };
});

it.effect("a custom endpoint that refused is asked for each model before a start is risked", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { asked, started, shown, serves, publish, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      const resetAt = "1970-01-01T04:00:00.000Z";
      // The endpoint passes on the full window of one account behind it.
      yield* publish(100, resetAt);
      yield* refuse("one", resetAt);
      yield* TestClock.adjust(1);
      assert.deepEqual(asked, ["one"]);
      yield* start("one");
      yield* start("two");
      yield* TestClock.adjust("59 seconds");
      assert.lengthOf(asked, 1);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(asked, ["one", "two", "one"]);
      // Refusals of other turns meanwhile put nothing off.
      yield* TestClock.adjust("100 seconds");
      yield* refuse("one", resetAt);
      yield* TestClock.adjust("19 seconds");
      assert.lengthOf(asked, 3);
      serves.add("one");
      yield* TestClock.adjust("1 second");
      assert.deepEqual(asked, ["one", "two", "one", "two", "one"]);
      const shownForOne = shown.filter(([model]) => model === "one").map(([, until]) => until);
      assert.deepEqual(shownForOne.slice(0, 3), [60_002, 180_002, null]);
      // One model's answer says nothing about another, and its refusal later holds only itself.
      assert.deepEqual(started, ["one"]);
      yield* answer("one");
      assert.deepEqual(started, ["one"]);
      yield* refuse("one", resetAt);
      yield* answer("two");
      assert.deepEqual(started, ["one", "two"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a turn that began before the last refusal ends no hold, however late its answer", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { asked, started, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      yield* TestClock.adjust("5 seconds");
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      yield* start("one");
      yield* TestClock.adjust("5 seconds");
      yield* launches.finish(RunAttemptId.make("earlier"), true, {
        instanceId: ProviderInstanceId.make("limited"),
        model: "one",
        startedAt,
      });
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual([asked, started], [["one"], []]);
      yield* answer("one");
      assert.deepEqual([asked, started], [["one"], ["one"]]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a sub-agent refused after its release waits longer than the first time", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { asked, started, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      const resetAt = "1970-01-01T04:00:00.000Z";
      yield* refuse("one", resetAt);
      yield* start("one", "first");
      yield* answer("one");
      assert.deepEqual(started, ["first"]);
      yield* refuse("one", resetAt, true);
      yield* start("one", "second");
      yield* answer("one");
      yield* answer("one");
      assert.deepEqual([asked, started], [[], ["first"]]);
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(asked, ["one"]);
      yield* answer("one");
      assert.deepEqual(started, ["first", "second"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("what a custom endpoint answered releases nothing on the API key that replaced it", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { started, signIn, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      yield* start("one", "first", false);
      yield* answer("one");
      yield* signIn({ status: "authenticated", type: "apiKey" });
      yield* answer("one");
      yield* refuse("one", "1970-01-01T09:00:00.000Z");
      yield* start("one", "second");
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(started, ["first"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

const distrusted = Effect.fnUntraced(function* (login: Login) {
  const { words, serves, refuse, check, answer } = login;
  const resetAt = "1970-01-01T04:00:00.000Z";
  yield* refuse("one", resetAt);
  serves.add("one");
  yield* TestClock.adjust("1 minute");
  yield* refuse("one", resetAt, true);
  yield* TestClock.adjust("2 minutes");
  yield* answer("one");
  yield* refuse("one", resetAt, true);
  serves.clear();
  words.set("one", loginOut);
  yield* TestClock.adjust("61 seconds");
  assert.propertyVal(yield* check("one"), "kind", "no_usable_login");
  serves.add("one");
});

it.effect("a start waits until an answer counts, without asking for it over and over", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { layer, asked, started, start } = login;
    yield* Effect.gen(function* () {
      yield* distrusted(login);
      yield* TestClock.adjust("61 seconds");
      asked.length = 0;
      yield* start("one");
      yield* settle;
      assert.isAtMost(asked.length, 1);
      assert.isEmpty(started);
      yield* TestClock.adjust("15 minutes").pipe(Effect.andThen(settle));
      assert.deepEqual(started, ["one"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a start is refused at once where the model is still out, trusted or not", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* distrusted(login);
      yield* TestClock.adjust("61 seconds");
      login.serves.clear();
      const slot = { capacity: 4, release: Effect.void };
      const start = yield* launches
        .acquire(limited, threadId, RunAttemptId.make("one"), slot, "one")
        .pipe(Effect.flip, Effect.forkScoped);
      yield* settle;
      assert.isDefined(start.pollUnsafe());
    }).pipe(Effect.scoped, Effect.provide(login.layer));
  }),
);

it.effect("a new sign-in counts at once, also where T3 trusted no answer for a while", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { layer, started, signIn, start } = login;
    yield* Effect.gen(function* () {
      yield* distrusted(login);
      yield* signIn({ ...endpoint, status: "unauthenticated" });
      yield* signIn(endpoint);
      yield* start("one");
      yield* TestClock.adjust("40 seconds").pipe(Effect.andThen(settle));
      assert.deepEqual(started, ["one"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("the user's check is answered by a look from after they asked", () =>
  Effect.gen(function* () {
    const { layer, asked, words, serves, slow, fail } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      yield* TestClock.adjust("59 seconds");
      slow.add("one");
      yield* TestClock.adjust("2 seconds");
      assert.lengthOf(asked, 2);
      serves.add("one");
      const shown = yield* launches.lookNow(limited, "one").pipe(Effect.forkScoped);
      yield* TestClock.adjust("20 seconds").pipe(Effect.andThen(settle));
      assert.isEmpty(yield* Fiber.join(shown));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a start right after a new sign-in waits for the look with it", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { started, words, serves, slow, signIn, fail, start } = login;
    yield* Effect.gen(function* () {
      words.set("one", signedOut);
      yield* fail("one", signedOut);
      yield* settle;
      yield* signIn({ ...endpoint, status: "unauthenticated" });
      serves.add("one");
      slow.add("one");
      yield* signIn(endpoint);
      yield* start("one");
      yield* settle;
      yield* TestClock.adjust("10 seconds").pipe(Effect.andThen(settle));
      assert.deepEqual(started, ["one"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a window that the provider reports as full holds although a turn is answered", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(plan);
    const { started, publish, refuse, start, answer } = login;
    yield* Effect.gen(function* () {
      // The report comes first, the refusal just after it.
      yield* publish(100, "1970-01-01T04:00:00.000Z");
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      yield* start("one");
      yield* answer("one");
      yield* refuse("one", "1970-01-03T00:00:00.000Z");
      yield* answer("one");
      assert.deepEqual(started, []);
      yield* publish(20, "1970-01-01T04:00:00.000Z");
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(started, ["one"]);
    }).pipe(Effect.provide(login.layer));
  }),
);

it.effect("a failed run marks its model out only once T3's own look is refused too", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, words, published, outages, fail } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      serves.add("one");
      yield* fail("one", loginOut);
      assert.deepEqual([asked, published], [["one"], []]);
      yield* fail("two", overloaded);
      assert.lengthOf(asked, 1);
      serves.clear();
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      assert.lengthOf(asked, 2);
      assert.deepEqual(outages(), [
        {
          kind: "no_usable_login",
          model: "one",
          since: "1970-01-01T00:00:00.002Z",
          message: loginOutWords,
          vendors: ["codex"],
        },
      ]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { name: "the endpoint says when it opens", text: usedUp, sourceResetsAt: null },
  {
    name: "a usage source knows when it opens",
    text: loginOut,
    sourceResetsAt: "1970-01-01T02:00:00.000Z",
  },
])("a login that ran out is a usage limit where $name", ({ text, sourceResetsAt }) =>
  Effect.gen(function* () {
    const { layer, words, serves, started, shown, outages, fail, check, start } = yield* makeLogin(
      endpoint,
      { sourceResetsAt },
    );
    yield* Effect.gen(function* () {
      words.set("one", text);
      serves.add("two");
      yield* fail("one", text, { isRetrying: true });
      const [outage] = outages();
      assert.deepInclude(outage, { kind: "usage_limit", model: "one" });
      assert.strictEqual(outage?.resetsAt?.slice(0, 16), "1970-01-01T02:00");
      assert.propertyVal(yield* check("one"), "kind", "usage_limit");
      assert.isUndefined(yield* check("two"));
      yield* start("one");
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      assert.isEmpty(started);
      assert.deepEqual(
        shown.map(([model, until]) => [model, Math.round((until ?? 0) / 1_000)]),
        [["one", 60]],
      );
      serves.add("one");
      yield* TestClock.adjust("5 minutes");
      assert.deepEqual(started, ["one"]);
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a model that is out says who is to be paid, and where", () =>
  Effect.gen(function* () {
    const { layer, words, outages, fail } = yield* makeLogin(plan);
    yield* Effect.gen(function* () {
      words.set("one", billOpen);
      yield* fail("one", billOpen);
      const [outage] = outages();
      assert.deepInclude(outage, { kind: "billing", fixUrl: "https://pay.example.test/bill" });
      assert.notProperty(outage, "model");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("of a batch that runs into a dead login, only those before the first retry start", () =>
  Effect.gen(function* () {
    const { layer, asked, words, fail, check } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      words.set("one", loginOut);
      assert.isUndefined(yield* check("one"));
      assert.isUndefined(yield* check("one"));
      yield* fail("one", loginOut, { isRetrying: true });
      yield* fail("one", loginOut, { isRetrying: true });
      for (let start = 0; start < 4; start++)
        assert.propertyVal(yield* check("one"), "kind", "no_usable_login");
      assert.deepEqual(asked, ["one"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a retry that comes through marks nothing, and the next one asks nothing again", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, published, fail } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      serves.add("one");
      yield* fail("one", loginOut, { isRetrying: true });
      yield* fail("one", loginOut, { isRetrying: true });
      assert.deepEqual([asked, published], [["one"], []]);
    }).pipe(Effect.provide(layer));
  }),
);

describe("a retry of Claude that says 503 and not why", () => {
  const retried = "Claude API server error.";
  const retrying = { isRetrying: true, code: "api_error_503" } as const;

  it.effect("marks the model out as soon as T3's own look hears the reason", () =>
    Effect.gen(function* () {
      const { layer, asked, words, nextNews, outages, fail, check } = yield* makeLogin(endpoint);
      yield* Effect.gen(function* () {
        words.set("one", usedUp);
        for (let run = 0; run < 10; run++) yield* fail("one", retried, retrying);
        yield* nextNews;
        assert.deepEqual(asked, ["one"]);
        assert.deepInclude(outages()[0], { kind: "usage_limit", model: "one" });
        assert.propertyVal(yield* check("one"), "kind", "usage_limit");
        assert.isBelow(yield* Clock.currentTimeMillis, 1_000);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { look: "is answered", reply: undefined },
    { look: "hears no reason either", reply: overloaded },
  ])("marks nothing where the look $look, and asks once a minute at most", ({ reply }) =>
    Effect.gen(function* () {
      const { layer, asked, serves, words, outages, fail, check } = yield* makeLogin(endpoint);
      yield* Effect.gen(function* () {
        if (reply) words.set("one", reply);
        else serves.add("one");
        for (let run = 0; run < 10; run++) yield* fail("one", retried, retrying);
        yield* TestClock.adjust("59 seconds");
        yield* fail("one", retried, retrying);
        assert.deepEqual(asked, ["one"]);
        yield* TestClock.adjust("1 second");
        yield* fail("one", retried, retrying);
        assert.deepEqual(asked, ["one", "one"]);
        assert.isUndefined(yield* check("one"));
        assert.isEmpty(outages());
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each([
    { where: "without an endpoint", login: plan, isProviderSubagent: false },
    { where: "inside a provider's own sub-agent", login: endpoint, isProviderSubagent: true },
  ])("asks nothing $where", ({ login, isProviderSubagent }) =>
    Effect.gen(function* () {
      const { layer, asked, words, outages, fail } = yield* makeLogin(login);
      yield* Effect.gen(function* () {
        words.set("one", usedUp);
        yield* fail("one", retried, { ...retrying, isProviderSubagent });
        yield* TestClock.adjust("1 minute");
        assert.isEmpty(asked);
        assert.isEmpty(outages());
      }).pipe(Effect.provide(layer));
    }),
  );
});

it.effect("while one model of an endpoint is out, its others are asked before they start", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, silent, words, outages, fail, check } = yield* makeLogin(
      endpoint,
      { others: ["second"] },
    );
    yield* Effect.gen(function* () {
      for (const model of ["one", "dead"]) words.set(model, loginOut);
      serves.add("two");
      silent.add("quiet");
      yield* fail("one", loginOut);
      assert.isUndefined(yield* check("two"));
      assert.propertyVal(yield* check("dead"), "model", "dead");
      const quiet = yield* check("quiet").pipe(Effect.forkScoped);
      yield* TestClock.adjust("19 seconds");
      assert.isUndefined(quiet.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.isUndefined(yield* Fiber.join(quiet));
      assert.isUndefined(yield* check("one", "second"));
      assert.deepEqual(asked, ["one", "two", "dead", "quiet"]);
      assert.deepEqual(
        outages().map(({ model }) => model),
        ["one", "dead"],
      );
      assert.isEmpty(outages("second"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a bare 429 marks nothing while no model of its endpoint is at a limit", () =>
  Effect.gen(function* () {
    const { layer, asked, words, outages, fail, check } = yield* makeLogin(uncheckedEndpoint);
    yield* Effect.gen(function* () {
      words.set("one", tooMany);
      yield* fail("one", tooMany);
      yield* check("one");
      assert.isEmpty(outages());
      yield* fail("one", tooMany, { isRetrying: true });
      yield* TestClock.adjust("1 minute");
      assert.isEmpty([...outages(), ...asked]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a model of an endpoint never takes the end of another model's limit", () =>
  Effect.gen(function* () {
    const { layer, words, nextNews, outages, fail, check } = yield* makeLogin(uncheckedEndpoint);
    yield* Effect.gen(function* () {
      words.set("one", usedUp);
      words.set("two", tooMany);
      yield* fail("one", usedUp);
      yield* nextNews;
      yield* check("two");
      yield* nextNews;
      assert.deepEqual(
        outages().map(({ model, kind, resetsAt }) => [model, kind, resetsAt?.slice(0, 16)]),
        [
          ["one", "usage_limit", "1970-01-01T02:00"],
          ["two", "usage_limit", undefined],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a usage limit whose end T3's own look hears marks the model out until then", () =>
  Effect.gen(function* () {
    const { layer, words, resets, outages, fail, check } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const resetAt = "1970-01-02T00:00:00.000Z";
      const untilThen = { kind: "usage_limit", resetsAt: resetAt } as const;
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      assert.propertyVal(outages()[0], "kind", "no_usable_login");
      for (const model of ["one", "two"]) {
        words.set(model, usedUpWithoutEnd);
        resets.set(model, resetAt);
      }
      assert.deepInclude(yield* check("two"), untilThen);
      yield* TestClock.adjust("1 minute");
      assert.deepInclude(yield* check("one"), untilThen);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a refusal rests on a look that is less than a minute old", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, silent, words, outages, fail, check } =
      yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      yield* TestClock.adjust("60 seconds");
      assert.lengthOf(asked, 2);
      yield* TestClock.adjust("59 seconds");
      assert.isDefined(yield* check("one"));
      assert.lengthOf(asked, 2);
      silent.add("one");
      yield* TestClock.adjust("2 seconds");
      const quiet = yield* check("one").pipe(Effect.forkScoped);
      yield* TestClock.adjust("20 seconds");
      assert.isDefined(yield* Fiber.join(quiet));
      assert.lengthOf(asked, 3);
      silent.clear();
      serves.add("one");
      yield* TestClock.adjust("2 minutes");
      assert.isUndefined(yield* check("one"));
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("T3 looks while no start waits, less and less often, and says nothing without news", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, words, published, outages, fail } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      const looks = [];
      for (let minute = 1; minute <= 61; minute++) {
        const before = asked.length;
        yield* TestClock.adjust("1 minute");
        if (asked.length > before) looks.push(minute);
      }
      assert.deepEqual(looks, [1, 3, 7, 15, 30, 45, 60]);
      assert.lengthOf(published, 1);
      serves.add("one");
      yield* TestClock.adjust("15 minutes");
      assert.lengthOf(published, 2);
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an answer ends an outage only if its turn began after the last refusal", () =>
  Effect.gen(function* () {
    const { layer, words, outages, fail, answer } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      const turn = { instanceId: limited, model: "one", startedAt };
      yield* launches.finish(RunAttemptId.make("earlier"), true, turn);
      yield* TestClock.adjust(1);
      assert.lengthOf(outages(), 1);
      yield* answer("one");
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a start that waits when the login goes out ends with that reason", () =>
  Effect.gen(function* () {
    const { layer, shown, words, refuse, fail } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* refuse("one", "1970-01-01T04:00:00.000Z");
      const slot = {
        capacity: 4,
        release: Effect.void,
        setLimitedUntil: (until: number | null) =>
          Effect.sync(() => void shown.push(["one", until])),
      };
      const waiting = yield* launches
        .acquire(limited, threadId, RunAttemptId.make("waiting"), slot, "one")
        .pipe(Effect.scoped, Effect.flip, Effect.forkScoped);
      yield* TestClock.adjust(1);
      words.set("one", loginOut);
      yield* fail("one", loginOut);
      const refused = yield* Fiber.join(waiting);
      assert.strictEqual(refused._tag, "DelegateStartRefused");
      if (refused._tag === "DelegateStartRefused")
        assert.deepInclude(refused.outage, { kind: "no_usable_login", message: loginOutWords });
      assert.deepEqual(shown.at(-1), ["one", null]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a key's budget holds the refused model on its instance, and nothing beside it", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint, { others: ["second"] });
    const { layer, asked, started, serves, words, outages, fail, check, start } = login;
    yield* Effect.gen(function* () {
      words.set("one", keyBudget);
      yield* fail("one", keyBudget, { isProviderSubagent: true });
      yield* fail("one", keyBudget, { isRetrying: true, isProviderSubagent: true });
      assert.isEmpty(asked);
      yield* fail("one", keyBudget);
      const [outage] = outages();
      assert.deepInclude(outage, { kind: "key_budget", resetsAt: "1970-01-01T00:30:00.003Z" });
      assert.propertyVal(outage, "model", "one");
      assert.include(outage?.message, "Gateway budget: key one has used its pace.");
      assert.notProperty(outage, "startsWait");
      serves.add("two");
      yield* start("one");
      yield* start("two");
      yield* TestClock.adjust(1);
      assert.isEmpty(started);
      assert.isUndefined(yield* check("two"));
      assert.deepEqual(asked, ["one", "two"]);
      yield* TestClock.adjust(1);
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(started, ["two"]);
      assert.propertyVal(yield* check("one"), "kind", "key_budget");
      assert.isUndefined(yield* check("one", "second"));
      assert.isUndefined(yield* check("two", "second"));
      assert.deepEqual(asked, ["one", "two"]);
      assert.isEmpty(outages("second"));
      words.set("one", keyBudget.replace("30m0s", "14m0s"));
      yield* TestClock.adjust("1 minute");
      assert.propertyVal(outages()[0], "startsWait", true);
      serves.add("one");
      yield* TestClock.adjust("16 minutes");
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a top-level thread's start waits for a key's budget, but for no login's limit", () =>
  Effect.gen(function* () {
    const { layer, started, words, shown, fail, start } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      assert.isFalse(yield* launches.isBudgetClosed(limited, "one"));
      words.set("one", keyBudget);
      yield* fail("one", keyBudget);
      yield* TestClock.adjust(1);
      assert.isTrue(yield* launches.isBudgetClosed(limited, "one"));
      assert.isFalse(yield* launches.isBudgetClosed(limited, "two"));
      yield* start("one", "sub-agent's");
      yield* start("one", "root's", true, true);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      assert.isEmpty(started);
      assert.lengthOf(shown, 2);
      words.set("one", usedUp);
      yield* TestClock.adjust("2 minutes");
      assert.isFalse(yield* launches.isBudgetClosed(limited, "one"));
      assert.deepEqual(started, ["root's"]);
      yield* TestClock.adjust("20 minutes");
      assert.deepEqual(started, ["root's"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("starts of top-level threads and of sub-agents go one by one once a budget opens", () =>
  Effect.gen(function* () {
    const { layer, started, words, serves, fail, start } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      words.set("one", keyBudget);
      yield* fail("one", keyBudget);
      yield* TestClock.adjust(1);
      let raised = false;
      for (const [id, tags, due] of [
        ["low", ["priority:low"], 1],
        ["undated", [], null],
        ["later", ["priority:normal"], 20],
        ["background", ["backgrounded"], 10],
        ["equal", [], 10],
        ["raised", [], null],
      ] as const) {
        yield* start(
          "one",
          id,
          true,
          id !== "raised",
          "own",
          Effect.sync(() =>
            budgetResumeOrder({
              tags: raised && id === "raised" ? ["priority:high"] : tags,
              budget: { dueAt: due === null ? null : DateTime.makeUnsafe(due), wentOnTo: {} },
            }),
          ),
        );
      }
      yield* TestClock.adjust("1 minute");
      assert.isEmpty(started);
      raised = true;
      serves.add("one");
      yield* TestClock.adjust("16 minutes");
      assert.deepEqual(started, ["raised", "background", "equal", "later", "undated", "low"]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([true, false])(
  "keeps recovered siblings together and rotates ordinary parents (resumes budget %s)",
  (resumesBudget) =>
    Effect.gen(function* () {
      const { layer, started, words, serves, fail, start } = yield* makeLogin(endpoint);
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        words.set("one", keyBudget);
        yield* fail("one", keyBudget);
        yield* settle;
        assert.isTrue(yield* launches.isBudgetClosed(limited, "one"));
        serves.add("one");
        yield* launches.lookNow(limited, "one");
        yield* settle;
        assert.isFalse(yield* launches.isBudgetClosed(limited, "one"));
        yield* start("one", "already starting", false);
        yield* settle;
        const high = Effect.succeed(budgetResumeOrder({ tags: ["priority:high"] }));
        const low = Effect.succeed(budgetResumeOrder({ tags: ["priority:low"] }));
        const other = ThreadId.make("other-parent");
        yield* start("one", "high-a", true, false, "own", high, threadId, resumesBudget);
        yield* start("one", "high-b", true, false, "own", high, threadId, resumesBudget);
        yield* start("one", "low", true, false, "own", low, other, resumesBudget);
        yield* settle;
        assert.deepEqual(started, ["already starting"]);
        yield* launches.accepted(RunAttemptId.make("already starting"));
        yield* TestClock.adjust("3 minutes");
        assert.deepEqual(
          started,
          resumesBudget
            ? ["already starting", "high-a", "high-b", "low"]
            : ["already starting", "high-a", "low", "high-b"],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("a limit that has ended is out no more, though the look then hears nothing", () =>
  Effect.gen(function* () {
    const { layer, asked, silent, words, published, outages, fail, check } =
      yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      words.set("one", usedUpWithoutEnd);
      yield* fail("one", usedUp);
      assert.deepInclude(outages()[0], {
        kind: "usage_limit",
        resetsAt: "1970-01-01T02:00:00.000Z",
      });
      yield* TestClock.adjust("119 minutes");
      const before = published.length;
      silent.add("one");
      yield* TestClock.adjust("61 seconds");
      assert.deepEqual(published.slice(before), [new Map()]);
      yield* TestClock.adjust("2 minutes");
      assert.isUndefined(yield* check("one"));
      const looks = asked.length;
      yield* TestClock.adjust("3 hours");
      assert.lengthOf(asked, looks);
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("two models at most are asked at once, and all who need one share its look", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, silent, words, started, fail, check, start } =
      yield* makeLogin(endpoint);
    const models = ["one", "two", "three", "four"];
    yield* Effect.gen(function* () {
      for (const model of models) {
        silent.add(model);
        words.set(model, loginOut);
        yield* fail(model, loginOut);
      }
      yield* start("one", "first");
      yield* start("one", "second");
      const checks = yield* Effect.forEach(["one", "one", "two", "four"], (model) => check(model), {
        concurrency: "unbounded",
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(asked, ["one", "two"]);
      for (const model of models) {
        silent.delete(model);
        serves.add(model);
      }
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(checks);
      assert.sameMembers(started, ["first", "second"]);
      assert.sameMembers(asked, models);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a budget that opens at its gateway is looked at at once, whatever login it is for", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, words, outages, fail, check } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const { opened } = yield* GatewayBudgetOpenings.GatewayBudgetOpenings;
      words.set("one", keyBudget);
      yield* fail("one", keyBudget);
      assert.propertyVal(outages()[0], "kind", "key_budget");
      serves.add("one");
      yield* TestClock.adjust(1);
      yield* opened({ gatewayUrl: "https://other.test/v1", provider: "claude" });
      assert.deepEqual(asked, ["one"]);
      yield* opened({ gatewayUrl: `${endpoint.endpoint}/v1`, provider: "codex" });
      yield* TestClock.adjust(1);
      assert.deepEqual(asked, ["one", "one"]);
      assert.isEmpty(outages());
      assert.isUndefined(yield* check("one"));
    }).pipe(Effect.provide(layer));
  }),
);

const codexAtGateway = Effect.fnUntraced(function* (
  signIn: string,
  env: NodeJS.ProcessEnv = {},
  login?: Schema.Json,
) {
  const fs = yield* FileSystem.FileSystem;
  const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-budget-" });
  yield* fs.writeFileString(
    `${homePath}/config.toml`,
    `model_provider = "gateway"
[model_providers.gateway]
base_url = "${FAKE_GATEWAY_URL}/v1"
${signIn}
[model_providers.other]
base_url = "https://other.test/v1"
experimental_bearer_token = "other-token"
`,
  );
  if (login) yield* fs.writeFileString(`${homePath}/auth.json`, JSON.stringify(login));
  const gateway = makeFakeBudgetGateway();
  const access = yield* codexGatewayAccess(fs, env, { homePath, launchArgs: "" });
  const atGateway = yield* makeLogin(endpoint, {
    gatewayAccess: Effect.succeed(access),
    layerKeyBudget: GatewayKeyBudget.layer.pipe(
      Layer.provide(GatewayBudgetClient.layer),
      Layer.provide(gateway.layer),
    ),
  });
  const refusals = (lastRefused: Schema.Json | undefined) => {
    gateway.budgets = {
      ...fakeBudgets,
      now: "2030-01-01T15:00:00.6Z",
      keys: (fakeBudgets.keys as ReadonlyArray<Schema.JsonObject>).map((line) =>
        lastRefused === undefined || line.key !== "swarm"
          ? line
          : { ...line, last_refused: lastRefused },
      ),
    };
  };
  return { ...atGateway, gateway, refusals };
});
const bearerToken = `experimental_bearer_token = "${FAKE_READER_KEY}"`;
const ownSignIn = `requires_openai_auth = true
http_headers = { Authorization = "Bearer shared-key", X-Api-Key = "shared-key" }`;
const apiKeyLogin = {
  auth_mode: "apikey",
  OPENAI_API_KEY: FAKE_READER_KEY,
  tokens: { access_token: "earlier-account" },
};
const refusedNow = {
  provider: "codex",
  model: "one",
  reason: "pace",
  at: "2030-01-01T15:00:00Z",
  retry_at: "2030-01-01T15:39:00Z",
};

it.effect.each([
  { form: "token in its settings", signIn: bearerToken, env: {}, login: undefined },
  { form: "variable", signIn: 'env_key = "KEY"', env: { KEY: FAKE_READER_KEY }, login: undefined },
  { form: "API key it signs in with", signIn: ownSignIn, env: {}, login: apiKeyLogin },
])("Codex's usage limit is its key's budget when the gateway says so, asked by $form", (codex) =>
  Effect.gen(function* () {
    const login = yield* codexAtGateway(codex.signIn, codex.env, codex.login);
    const { layer, words, serves, asked, published, gateway, nextNews, refusals } = login;
    const { outages, fail, check } = login;
    const shown: unknown[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (at, exit) => {
          shown.push(span.name, [...span.attributes], span.events, String(exit), exit);
          end(at, exit);
        };
        return span;
      },
    });
    const layerLogger = Logger.layer([
      Logger.make(({ message, cause }) => void shown.push(message, String(cause))),
    ]);
    yield* Effect.gen(function* () {
      const earlier = { ...refusedNow, reason: "empty", at: "2030-01-01T14:59:58Z" };
      refusals([{ ...refusedNow, model: "two" }, earlier, refusedNow]);
      words.set("one", usedUpWithoutEnd);
      serves.add("two");
      yield* fail("one", usedUpWithoutEnd);
      yield* nextNews;
      assert.deepEqual(
        gateway.requests.map(({ origin, path, key }) => [origin, path, key]),
        [[FAKE_GATEWAY_URL, "/v1/budgets", FAKE_READER_KEY]],
      );
      assert.equal(
        outageSentence(outages()[0]!, { instanceId: "codex", auth: endpoint }),
        "one on provider instance codex can't run since 1970-01-01 00:00 UTC: " +
          "the key of this provider instance has used up its budget for it at endpoint.test. " +
          "It opens again around 2030-01-01 15:39 UTC.",
      );
      shown.push(yield* check("one"));
      const { acquire } = yield* DelegateLaunches.DelegateLaunches;
      const slot = { capacity: 4, release: Effect.void };
      const waiting = yield* acquire(
        limited,
        threadId,
        RunAttemptId.make("waiting"),
        slot,
        "one",
      ).pipe(Effect.scoped, Effect.flip, Effect.forkScoped);
      assert.isUndefined(yield* check("two"));
      assert.deepEqual(asked, ["one", "two"]);
      gateway.fault = { _tag: "Answers", status: 401, body: `{"error":"${FAKE_READER_KEY}"}` };
      yield* TestClock.adjust("1 minute");
      yield* nextNews;
      assert.deepEqual(
        gateway.requests.map(({ origin }) => origin),
        [FAKE_GATEWAY_URL, FAKE_GATEWAY_URL],
      );
      assert.deepInclude(outages()[0], {
        kind: "usage_limit",
        message: "You've hit your usage limit.",
      });
      const kinds = published.slice(0, 1).flatMap((all) => [...all.values()].flat());
      assert.deepEqual(
        kinds.map((outage) => outage.kind),
        ["key_budget"],
      );
      words.set("one", signedOut);
      yield* fail("one", signedOut);
      const cause = yield* Fiber.join(waiting);
      assert.strictEqual(cause._tag, "DelegateStartRefused");
      if (cause._tag !== "DelegateStartRefused") return;
      const message = outageSentence(cause.outage, { instanceId: "codex", auth: endpoint });
      shown.push(cause, makeProviderFailure({ cause, message }));
      shown.push(published.map((all) => [...all]));
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(layerLogger))), Effect.withTracer(tracer));
    const text = NodeUtil.inspect(shown, {
      depth: Infinity,
      maxArrayLength: Infinity,
      maxStringLength: Infinity,
    });
    assert.notMatch(text, /more (?:item|character)/u);
    assert.include(text, "GatewayKeyBudget.refusalOf");
    assert.notInclude(text, FAKE_READER_KEY.slice(0, 12));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["it is a ChatGPT account", ownSignIn, { ...apiKeyLogin, auth_mode: "chatgpt", tokens: null }],
  ["Codex doesn't use it there", "", apiKeyLogin],
] as const)("Codex's sign-in never goes to the gateway when %s", ([, signIn, login]) =>
  Effect.gen(function* () {
    const { layer, words, gateway, nextNews, fail } = yield* codexAtGateway(signIn, {}, login);
    yield* Effect.gen(function* () {
      words.set("one", usedUpWithoutEnd);
      yield* fail("one", usedUpWithoutEnd);
      yield* nextNews;
      assert.isEmpty(gateway.requests);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("Codex's key goes to Codex's own gateway, not to the one in T3's settings", () =>
  Effect.gen(function* () {
    const login = yield* codexAtGateway(bearerToken);
    const { layer, words, gateway, nextNews, refusals, outages, fail } = login;
    const settings = ServerSettings.layerTest({
      gatewayBudget: { url: "http://budgets.example.test/v1", key: FAKE_MANAGER_KEY },
    });
    yield* Effect.gen(function* () {
      refusals([refusedNow]);
      words.set("one", usedUpWithoutEnd);
      yield* fail("one", usedUpWithoutEnd);
      yield* nextNews;
      assert.propertyVal(outages()[0], "kind", "key_budget");
      assert.deepEqual(
        gateway.requests.map(({ origin, key }) => [origin, key]),
        [[FAKE_GATEWAY_URL, FAKE_READER_KEY]],
      );
    }).pipe(Effect.provide(layer.pipe(Layer.provide(settings))));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  ["the gateway has no such field", undefined],
  ["the field is null", null],
  ["the list is empty", []],
  ["only another model was refused", [{ ...refusedNow, model: "two" }]],
  ["the refusal is older than the look", [{ ...refusedNow, at: "2030-01-01T14:59:50Z" }]],
  ["the gateway gives no reason", [{ ...refusedNow, reason: null }]],
  ["T3 doesn't know the reason", [{ ...refusedNow, reason: "paused" }]],
  ["the gateway doesn't answer in time", "hangs"],
  ["the gateway is down", "down"],
  ["the key isn't accepted there", "unknown key"],
] as const)("Codex's usage limit stays one when %s", ([, lastRefused]) =>
  Effect.gen(function* () {
    const login = yield* codexAtGateway(
      lastRefused === "unknown key" ? 'experimental_bearer_token = "no-such-key"' : bearerToken,
    );
    const { layer, words, published, gateway, nextNews, refusals, outages, fail } = login;
    yield* Effect.gen(function* () {
      refusals(typeof lastRefused === "string" ? [refusedNow] : lastRefused);
      if (lastRefused === "hangs") gateway.fault = { _tag: "Hangs" };
      if (lastRefused === "down") gateway.fault = { _tag: "Down" };
      words.set("one", usedUpWithoutEnd);
      yield* fail("one", usedUpWithoutEnd);
      if (lastRefused === "hangs") {
        assert.isEmpty(outages());
        yield* TestClock.adjust("5 seconds");
      }
      yield* nextNews;
      assert.lengthOf(gateway.requests, 1);
      assert.deepInclude(outages()[0], { kind: "usage_limit", model: "one" });
      assert.doesNotHaveAnyKeys(outages()[0], ["vendors", "resetsAt"]);
      assert.lengthOf(published, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "Codex's usage limit is its login's when the gateway says that every one is used up",
  () =>
    Effect.gen(function* () {
      const login = yield* codexAtGateway(bearerToken);
      const { layer, words, gateway, nextNews, refusals, outages, fail, check } = login;
      yield* Effect.gen(function* () {
        refusals([{ ...refusedNow, reason: "empty" }]);
        words.set("one", usedUpWithoutEnd);
        yield* fail("one", usedUpWithoutEnd);
        yield* nextNews;
        const said = () => outageSentence(outages()[0]!, { instanceId: "codex", auth: endpoint });
        const sentence =
          "one on provider instance codex can't run since 1970-01-01 00:00 UTC: " +
          "its usage limit at endpoint.test is used up. It said: You've hit your usage limit. " +
          "It opens again around 2030-01-01 15:39 UTC.";
        assert.equal(said(), sentence);
        assert.deepEqual(outages()[0]?.vendors, ["codex"]);
        assert.propertyVal(yield* check("one"), "kind", "usage_limit");
        gateway.fault = { _tag: "Down" };
        yield* TestClock.adjust("1 minute");
        assert.equal(said(), sentence);
        assert.deepEqual(outages()[0]?.vendors, ["codex"]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a dead login is out for every instance on it, until another one signs in", () =>
  Effect.gen(function* () {
    const { layer, words, outages, signIn, fail, check } = yield* makeLogin(plan, {
      others: ["second"],
    });
    yield* Effect.gen(function* () {
      words.set("one", signedOut);
      yield* fail("one", signedOut);
      assert.deepEqual(outages("second"), outages());
      assert.propertyVal(yield* check("two", "second"), "kind", "sign_in");
      yield* TestClock.adjust("1 second");
      yield* signIn({ ...plan, email: "other@example.test" });
      yield* TestClock.adjust(1);
      assert.isUndefined(yield* check("one"));
      assert.isEmpty([...outages(), ...outages("second")]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a look that hears no reason marks nothing, however often the runs failed", () =>
  Effect.gen(function* () {
    const { layer, words, published, fail, check } = yield* makeLogin(endpoint);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      words.set("one", overloaded);
      yield* fail("one", loginOut);
      yield* fail("one", loginOut);
      yield* launches.startFailed({
        instanceId: limited,
        threadId,
        model: "one",
        failure: makeProviderFailure({ message: loginOut, providerText: loginOut }),
      });
      yield* TestClock.adjust("20 minutes");
      assert.isUndefined(yield* check("one"));
      assert.isEmpty(published);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an answer that can't count yet is asked for again only once it can", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(endpoint);
    const { layer, asked, serves, words, refuse, fail, outages, answer } = login;
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      words.set("one", usedUpWithoutEnd);
      yield* refuse("one", week);
      yield* answer("one");
      yield* refuse("one", week, true);
      yield* TestClock.adjust(1);
      serves.add("one");
      const before = asked.length;
      const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
      yield* fail("one", loginOut);
      yield* launches.finish(RunAttemptId.make("early"), true, {
        instanceId: limited,
        model: "one",
        startedAt,
      });
      yield* TestClock.adjust("90 seconds");
      assert.isAtMost(asked.length - before, 2);
      yield* TestClock.adjust("10 minutes");
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a provider that can't be asked is out after two failures, and a start tries it", () =>
  Effect.gen(function* () {
    const { layer, asked, published, outages, fail, check, answer } = yield* makeLogin(plan, {
      supportsTextGeneration: false,
    });
    yield* Effect.gen(function* () {
      yield* fail("one", signedOut);
      assert.isUndefined(yield* check("one"));
      yield* fail("one", signedOut);
      assert.deepInclude(outages()[0], { kind: "sign_in", since: "1970-01-01T00:00:00.000Z" });
      assert.isDefined(yield* check("one"));
      yield* TestClock.adjust("61 seconds");
      assert.isUndefined(yield* check("one"));
      assert.isDefined(yield* check("one"));
      yield* answer("one");
      assert.isEmpty(outages());
      assert.deepEqual([asked, published.length], [[], 2]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("two starts in a row that never open mark the instance, in two threads only", () =>
  Effect.gen(function* () {
    const { layer, serves, words, outages, check } = yield* makeLogin(plan);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const open = Effect.fnUntraced(function* (thread: string, message = "No answer.") {
        const failure = makeProviderFailure({ message, providerText: message });
        const id = ThreadId.make(thread);
        yield* launches.startFailed({ instanceId: limited, threadId: id, model: "one", failure });
        yield* TestClock.adjust(1);
      });
      yield* open("a");
      yield* open("a");
      assert.isUndefined(yield* check("one"));
      yield* launches.accepted(RunAttemptId.make("opened"), limited);
      yield* open("b");
      assert.isEmpty(outages());
      yield* open("c");
      assert.deepInclude(outages()[0], { kind: "not_starting", message: "No answer." });
      assert.isDefined(yield* check("one"));
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(yield* check("one"));
      assert.isDefined(yield* check("one"));
      serves.add("one");
      assert.isEmpty(yield* launches.lookNow(limited));
      yield* open("e");
      yield* open("f");
      assert.lengthOf(outages(), 1);
      serves.delete("one");
      serves.add("two");
      assert.isEmpty(yield* launches.lookNow(limited, "two"));
      serves.clear();
      words.set("one", signedOut);
      yield* open("d", signedOut);
      assert.propertyVal(outages()[0], "kind", "sign_in");
    }).pipe(Effect.provide(layer));
  }),
);

const week = "1970-01-08T00:00:00.000Z";
const knownLogin = {
  kind: "no_usable_login",
  since: "1970-01-01T00:00:05.000Z",
  message: loginOutWords,
  vendors: ["codex"],
} satisfies ProviderOutage;

it.effect.each([
  { name: "", isChecked: true },
  { name: ", also while its endpoint's status is still loading", isChecked: false },
])("a model that was out before a restart still is, however long$name", ({ isChecked }) =>
  Effect.gen(function* () {
    yield* TestClock.adjust("8 days");
    const known = { limited: [{ ...knownLogin, model: "one" }] };
    const { layer, asked, silent, serves, published, outages, check } = yield* makeLogin(endpoint, {
      isChecked,
      known,
    });
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      silent.add("one");
      const starting = yield* check("one").pipe(Effect.forkScoped);
      yield* TestClock.adjust(1);
      assert.deepEqual([asked, published, outages()], [["one"], [], known.limited]);
      yield* TestClock.adjust("20 seconds");
      assert.deepEqual(yield* Fiber.join(starting), known.limited[0]);
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(outages(), known.limited);
      silent.clear();
      serves.add("one");
      assert.isEmpty(yield* launches.lookNow(limited, "one"));
      yield* TestClock.adjust(1);
      assert.deepEqual(published, [new Map()]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { name: "its endpoint's login can't be told", auth: uncheckedEndpoint, isChecked: true },
  { name: "its status is still loading", auth: uncheckedEndpoint, isChecked: false },
  { name: "its last check had failed", auth: { status: "unknown" } as const, isChecked: true },
])(
  "after a restart only the model that was out is out, and a start on the other goes through: $name",
  ({ auth, isChecked }) =>
    Effect.gen(function* () {
      const known = { limited: [{ ...knownLogin, model: "one" }] };
      const { layer, words, serves, started, outages, check, start } = yield* makeLogin(auth, {
        isChecked,
        known,
      });
      yield* Effect.gen(function* () {
        words.set("one", loginOut);
        serves.add("two");
        yield* TestClock.adjust(1);
        assert.deepEqual(outages(), known.limited);
        assert.isUndefined(yield* check("two"));
        yield* start("two");
        yield* TestClock.adjust(1);
        yield* TestClock.adjust("1 minute");
        assert.deepEqual([started, outages()], [["two"], known.limited]);
        assert.deepInclude(yield* check("one"), { kind: "no_usable_login", model: "one" });
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { name: "from its first failure on", auth: uncheckedEndpoint },
  { name: "also when it failed before the first check", auth: { status: "unknown" } as const },
])("an outage at an endpoint whose login can't be told is one model's, $name", ({ auth }) =>
  Effect.gen(function* () {
    const { layer, words, serves, outages, signIn, fail, check } = yield* makeLogin(auth);
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      words.set("one", loginOut);
      serves.add("two");
      yield* fail("one", loginOut);
      yield* signIn(uncheckedEndpoint);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(outages(), 1);
      assert.propertyVal(outages()[0], "model", "one");
      assert.isUndefined(yield* check("two"));
      const looked = yield* launches.lookNow(limited);
      assert.deepEqual(
        looked.map(({ model }) => model),
        ["one"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("after a restart a login that is out holds back every model on it", () =>
  Effect.gen(function* () {
    const signIn = { ...knownLogin, kind: "sign_in", message: signedOut } as const;
    const { layer, asked, words, outages, check } = yield* makeLogin(plan, {
      known: { limited: [signIn] },
    });
    yield* Effect.gen(function* () {
      words.set("one", signedOut);
      yield* TestClock.adjust(1);
      assert.deepEqual(asked, ["one"]);
      assert.propertyVal(yield* check("two"), "kind", "sign_in");
      assert.lengthOf(outages(), 1);
      assert.deepInclude(outages()[0], { kind: "sign_in", since: signIn.since });
      assert.notProperty(outages()[0], "model");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an instance whose sessions never opened is still out after a restart", () =>
  Effect.gen(function* () {
    const { since } = knownLogin;
    const stuck = { kind: "not_starting", message: "No answer.", since } satisfies ProviderOutage;
    const { layer, outages, check } = yield* makeLogin(plan, { known: { limited: [stuck] } });
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* TestClock.adjust(1);
      assert.isUndefined(yield* check("one"));
      assert.isDefined(yield* check("one"));
      yield* launches.startFailed({
        instanceId: limited,
        threadId: ThreadId.make("a"),
        model: "one",
        failure: makeProviderFailure({ message: "No answer." }),
      });
      yield* TestClock.adjust(1);
      assert.deepEqual(outages(), [stuck]);
      yield* launches.accepted(RunAttemptId.make("opened"), limited);
      yield* TestClock.adjust(1);
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["usage_limit", "key_budget"] as const)(
  "after a restart a %s at an endpoint keeps its end, and is over with it",
  (kind) =>
    Effect.gen(function* () {
      const limit = {
        ...knownLogin,
        kind,
        model: "one",
        resetsAt: "1970-01-01T04:00:00.000Z",
      } satisfies ProviderOutage;
      const { layer, words, serves, started, outages, check, start } = yield* makeLogin(endpoint, {
        known: { limited: [limit] },
      });
      yield* Effect.gen(function* () {
        words.set("one", kind === "key_budget" ? keyBudgetWithoutEnd : usedUpWithoutEnd);
        yield* start("one");
        yield* TestClock.adjust(1);
        const { since, resetsAt, vendors } = limit;
        assert.deepInclude(outages()[0], { kind, since, resetsAt, vendors });
        assert.propertyVal(yield* check("one"), "resetsAt", limit.resetsAt);
        yield* TestClock.adjust("3 hours");
        assert.isEmpty(started);
        serves.add("one");
        yield* TestClock.adjust("1 hour");
        yield* TestClock.adjust("40 seconds");
        assert.deepEqual([started, outages()], [["one"], []]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { kind: "usage_limit", supportsTextGeneration: true },
  { kind: "key_budget", supportsTextGeneration: true },
  { kind: "usage_limit", supportsTextGeneration: false },
] as const)(
  "after a restart a $kind holds until its end when no look can say more (can ask: $supportsTextGeneration)",
  ({ kind, supportsTextGeneration }) =>
    Effect.gen(function* () {
      const limit = {
        ...knownLogin,
        kind,
        model: "one",
        resetsAt: "1970-01-01T04:00:00.000Z",
      } satisfies ProviderOutage;
      const { layer, words, serves, started, check, start } = yield* makeLogin(endpoint, {
        supportsTextGeneration,
        known: { limited: [limit] },
      });
      yield* Effect.gen(function* () {
        words.set("one", overloaded);
        yield* start("one");
        yield* TestClock.adjust("3 hours");
        assert.isEmpty(started);
        assert.propertyVal(yield* check("one"), "resetsAt", limit.resetsAt);
        serves.add("one");
        yield* TestClock.adjust("1 hour");
        yield* TestClock.adjust("40 seconds");
        assert.deepEqual(started, ["one"]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("after a restart a held start shows when its endpoint is asked next", () =>
  Effect.gen(function* () {
    const login = yield* makeLogin(uncheckedEndpoint, { isAwaitingFirstCheck: true });
    const { layer, shown, words, start } = login;
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      yield* TestClock.adjust("1 hour");
      const restartedAt = yield* Clock.currentTimeMillis;
      words.set("one", usedUpWithoutEnd);
      yield* launches.observe(limited, {
        resetAt: "1970-01-02T00:00:00.000Z",
        updatedAt: DateTime.makeUnsafe(0),
        model: "one",
      });
      yield* start("one");
      yield* TestClock.adjust(1);
      yield* TestClock.adjust(1);
      yield* TestClock.adjust("2 minutes");
      yield* TestClock.adjust("4 minutes");
      const minutes = shown.map(([, until]) => until && (until - restartedAt) / 60_000);
      assert.deepEqual(
        minutes.map((minute) => minute && Math.round(minute)),
        [0, 2, 6, 14],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("after a restart a dead login stays out while a look gets no answer", () =>
  Effect.gen(function* () {
    const signIn = { ...knownLogin, kind: "sign_in", message: signedOut } as const;
    const { layer, silent, words, outages, check } = yield* makeLogin(plan, {
      known: { limited: [signIn] },
    });
    yield* Effect.gen(function* () {
      silent.add("one");
      words.set("two", overloaded);
      yield* TestClock.adjust("5 minutes");
      for (let start = 0; start < 3; start++)
        assert.propertyVal(yield* check("two"), "kind", "sign_in");
      assert.lengthOf(outages(), 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a plan's usage limit is one outage after a restart, until its report has room", () =>
  Effect.gen(function* () {
    const resetsAt = week;
    const limit = { ...knownLogin, kind: "usage_limit", message: "Limit reached.", resetsAt };
    const { layer, asked, started, outages, publish, refuse, check, start } = yield* makeLogin(
      plan,
      { known: { limited: [limit as ProviderOutage] } },
    );
    yield* Effect.gen(function* () {
      yield* start("one");
      yield* TestClock.adjust("1 minute");
      assert.deepInclude(outages()[0], { since: limit.since, resetsAt });
      yield* publish(100, resetsAt);
      yield* refuse("one", resetsAt);
      yield* check("one");
      yield* TestClock.adjust("1 minute");
      assert.lengthOf(outages(), 1);
      assert.deepInclude(outages()[0], { since: limit.since, resetsAt });
      assert.isEmpty(started);
      yield* publish(20, resetsAt);
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual([outages(), started, asked], [[], ["one"], []]);
    }).pipe(Effect.provide(layer));
  }),
);

describe("a used-up quota on a Google login", () => {
  const google = { status: "authenticated", type: "oauth-personal", email: plan.email } as const;
  const justNow = "1970-01-01T00:00:30.000Z";
  const tonight = "1970-01-01T03:00:00.000Z";
  const gemini = ["gemini-4-neon", "gemini-4-hydrogen"];
  const claude = "claude-opus-5-5";
  const others = ["gemini-4-carbon", claude];
  const googleLogin = ({
    names = [...gemini, ...others],
    known = [],
    isChecked = true,
  }: {
    readonly names?: ReadonlyArray<string>;
    readonly known?: ReadonlyArray<ProviderOutage>;
    readonly isChecked?: boolean;
  } = {}) =>
    makeLogin(google, { driver: "antigravity", names, known: { limited: known }, isChecked });
  const repeatFailedRun = Effect.fnUntraced(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const updatedAt = yield* DateTime.now;
    yield* launches.observe(limited, { resetAt: week, model: "gemini-4-neon", updatedAt });
  });
  const startTwo = Effect.fnUntraced(function* ({ start, started }: Login, model: string) {
    yield* start(model, "first");
    yield* start(model, "second");
    yield* settle;
    return started;
  });
  const usedUpUntil = (resetsAt: string, model: string) =>
    ({ ...knownLogin, kind: "usage_limit", resetsAt, model }) as const;
  const report = Effect.fnUntraced(function* ({ publishWindows }: Login, used: UsedWindows) {
    yield* TestClock.adjust("1 minute");
    yield* publishWindows({
      "gemini-5h": [10, tonight],
      "gemini-weekly": [10, week],
      "3p-5h": [10, tonight],
      "3p-weekly": [10, week],
      ...used,
    });
    yield* settle;
  });
  const ends = ({ outages }: Login) =>
    Object.fromEntries(outages().map(({ model, resetsAt }) => [model, resetsAt]));
  const until = (end: string, models = gemini) =>
    Object.fromEntries(models.map((model) => [model, end]));

  it.effect.each([
    ["weekly", "gemini-weekly", week],
    ["5-hour", "gemini-5h", tonight],
  ] as const)("holds the models that share the %s limit, until Google reports room", (row) =>
    Effect.gen(function* () {
      const [, id, end] = row;
      const login = yield* googleLogin();
      yield* Effect.gen(function* () {
        yield* report(login, { [id]: [90, end] });
        yield* login.refuse("gemini-4-neon", end);
        yield* settle;
        assert.deepEqual(ends(login), until(end));
        assert.propertyVal(yield* login.check("gemini-4-hydrogen"), "kind", "usage_limit");
        for (const model of others) assert.isUndefined(yield* login.check(model));
        assert.deepEqual(yield* startTwo(login, claude), ["first", "second"]);
        yield* login.answer(claude);
        yield* report(login, { [id]: [100, end] });
        assert.deepEqual(ends(login), until(end));
        yield* report(login, { "3p-weekly": [100, week] });
        assert.isEmpty(login.outages());
      }).pipe(Effect.provide(login.layer));
    }),
  );

  it.effect("is over when the last of its used-up limits ends", () =>
    Effect.gen(function* () {
      const login = yield* googleLogin();
      yield* Effect.gen(function* () {
        yield* login.refuse("gemini-4-neon", tonight);
        yield* report(login, { "gemini-5h": [100, tonight], "gemini-weekly": [100, week] });
        assert.deepEqual(ends(login), until(week));
        yield* report(login, { "gemini-5h": [100, tonight] });
        assert.deepEqual(ends(login), until(tonight));
        yield* report(login, { "gemini-5h": [100, justNow], "gemini-weekly": [100] });
        assert.deepEqual(ends(login), until(tonight));
        yield* report(login, { "gemini-5h": [100], "gemini-weekly": [100, week] });
        assert.deepEqual(ends(login), until(week));
      }).pipe(Effect.provide(login.layer));
    }),
  );

  it.effect("stays out after a restart, until Google reports room", () =>
    Effect.gen(function* () {
      const known = gemini.map((model) => usedUpUntil(week, model));
      const login = yield* googleLogin({ known, isChecked: false });
      yield* Effect.gen(function* () {
        yield* repeatFailedRun();
        assert.deepEqual(yield* startTwo(login, claude), ["first", "second"]);
        assert.deepEqual(ends(login), until(week));
        assert.propertyVal(yield* login.check("gemini-4-neon"), "kind", "usage_limit");
        yield* report(login, { "gemini-weekly": [100, week] });
        assert.deepEqual(ends(login), until(week));
        yield* report(login, {});
        assert.isEmpty(login.outages());
      }).pipe(Effect.provide(login.layer));
    }),
  );

  it.effect("is not taken from a run that failed before a restart, maybe on another login", () =>
    Effect.gen(function* () {
      const login = yield* googleLogin({ known: [usedUpUntil(tonight, claude)] });
      yield* Effect.gen(function* () {
        yield* repeatFailedRun();
        assert.deepEqual(yield* startTwo(login, "gemini-4-neon"), ["first"]);
        yield* report(login, { "gemini-weekly": [100, week], "3p-5h": [100, tonight] });
        assert.deepEqual(ends(login), until(tonight, [claude]));
      }).pipe(Effect.provide(login.layer));
    }),
  );

  it.effect("has an end of its own where every model is out", () =>
    Effect.gen(function* () {
      const login = yield* googleLogin({ names: [...gemini, claude] });
      yield* Effect.gen(function* () {
        yield* login.refuse(claude, tonight);
        yield* login.refuse("gemini-4-neon", week);
        yield* settle;
        assert.deepEqual(ends(login), { ...until(week), ...until(tonight, [claude]) });
        yield* login.answer("gemini-4-hydrogen");
        yield* settle;
        assert.deepEqual(ends(login), until(tonight, [claude]));
      }).pipe(Effect.provide(login.layer));
    }),
  );

  it.effect("holds no model when the refusal names no end, and slows the login's starts", () =>
    Effect.gen(function* () {
      const login = yield* googleLogin();
      yield* Effect.gen(function* () {
        yield* login.fail("gemini-4-neon", usedUpWithoutEnd);
        yield* login.start(claude);
        yield* settle;
        assert.isEmpty(login.started);
        yield* report(login, { "gemini-weekly": [100, week], "3p-5h": [100, tonight] });
        assert.isEmpty(login.outages());
      }).pipe(Effect.provide(login.layer));
    }),
  );

  it.effect("holds no other model when T3 can't place the refused name", () =>
    Effect.gen(function* () {
      const login = yield* googleLogin();
      yield* Effect.gen(function* () {
        yield* login.refuse("antigravity-default", week);
        yield* settle;
        for (const model of [...gemini, ...others]) assert.isUndefined(yield* login.check(model));
      }).pipe(Effect.provide(login.layer));
    }),
  );
});

it.effect("a look that a plan's limit refuses adds no second outage", () =>
  Effect.gen(function* () {
    const { layer, asked, words, outages, publish, refuse, check } = yield* makeLogin(plan);
    yield* Effect.gen(function* () {
      const resetsAt = "1970-01-01T04:00:00.000Z";
      words.set("one", usedUpWithoutEnd);
      yield* refuse("one", resetsAt);
      yield* TestClock.adjust("2 minutes");
      yield* check("one");
      yield* TestClock.adjust(1);
      assert.deepEqual(asked, ["one"]);
      assert.lengthOf(outages(), 1);
      yield* publish(20, resetsAt);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(outages(), []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("an outage of an instance that is gone after a restart is cleared", () =>
  Effect.gen(function* () {
    const { layer, published } = yield* makeLogin(plan, { known: { gone: [knownLogin] } });
    yield* TestClock.adjust(1).pipe(
      Effect.andThen(Effect.sync(() => assert.deepEqual(published, [new Map()]))),
      Effect.provide(layer),
    );
  }),
);

it.effect("a plan's usage limit is out with its end, and waits once the end is near", () =>
  Effect.gen(function* () {
    const { layer, asked, outages, publish, refuse, check } = yield* makeLogin(plan);
    yield* Effect.gen(function* () {
      const resetsAt = "1970-01-01T04:00:00.000Z";
      yield* publish(100, resetsAt);
      yield* refuse("one", resetsAt);
      yield* TestClock.adjust(1);
      assert.deepInclude(outages()[0], { kind: "usage_limit", resetsAt });
      assert.notProperty(yield* check("two"), "startsWait");
      yield* TestClock.adjust("3 hours");
      yield* TestClock.adjust("45 minutes");
      assert.propertyVal(outages()[0], "startsWait", true);
      yield* TestClock.adjust("16 minutes");
      assert.isEmpty(outages());
      assert.isUndefined(yield* check("two"));
      assert.isEmpty(asked);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { minutes: undefined, isHeld: true },
  { minutes: 5, isHeld: false },
])("a limit that ends in 10 minutes holds a start: $isHeld at $minutes minutes", (setting) =>
  Effect.gen(function* () {
    const { layer, words, outages, fail, check } = yield* makeLogin(endpoint);
    const settings = ServerSettings.layerTest(
      setting.minutes === undefined ? {} : { delegateLimitWaitMinutes: setting.minutes },
    );
    yield* Effect.gen(function* () {
      const inTenMinutes = usedUp.replace("2h0m0s", "10m0s");
      words.set("one", inTenMinutes);
      yield* fail("one", inTenMinutes);
      assert.propertyVal(outages()[0], "kind", "usage_limit");
      assert.equal((yield* check("one"))?.startsWait ?? false, setting.isHeld);
    }).pipe(Effect.provide(layer.pipe(Layer.provide(settings))));
  }),
);

describe("where the user's threads have a gateway key of their own", () => {
  const after = (time: `${number} ${"second" | "seconds" | "minute" | "minutes" | "hour"}`) =>
    settle.pipe(Effect.andThen(TestClock.adjust(time)), Effect.andThen(settle));
  const onKeys = { otherKeys: { user: "user-key" }, known: { limited: [] } };
  const ends = { since: "1970-01-01T00:00:00.000Z", resetsAt: "1970-01-01T04:00:00.000Z" } as const;
  const closed = { kind: "key_budget", model: "one", ...ends } as const satisfies ProviderOutage;
  const heard = (outages: ReadonlyArray<ProviderOutage>) =>
    outages.map(({ kind, model, gatewayKeys }) => [kind, model, gatewayKeys]);

  it.effect("gives high the first slot when two key budgets reopen at once", () =>
    Effect.gen(function* () {
      const { layer, started, words, resets, silent, fail, start } = yield* makeLogin(
        endpoint,
        onKeys,
      );
      yield* Effect.gen(function* () {
        for (const model of ["one", "one on user-key"]) {
          words.set(model, keyBudgetWithoutEnd);
          resets.set(model, "1970-01-01T00:30:00.000Z");
        }
        yield* fail("one", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        const high = Effect.succeed(budgetResumeOrder({ tags: ["priority:high"] }));
        const low = Effect.succeed(budgetResumeOrder({ tags: ["priority:low"] }));
        yield* start("one", "low", true, true, "own", low);
        yield* start("one", "high", true, true, "user", high);
        yield* after("1 minute");
        assert.isEmpty(started);
        silent.add("one");
        silent.add("one on user-key");
        yield* TestClock.adjust("30 minutes");
        assert.deepEqual(started, ["high", "low"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the agents' closed budget holds their starts, and nothing of the user's", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, started, words, serves, outages, fail, check, start, answer } = login;
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        words.set("one", keyBudget);
        yield* fail("one", keyBudget);
        yield* settle;
        assert.deepEqual(heard(outages()), [["key_budget", "one", ["own", "spare"]]]);
        assert.isTrue(yield* launches.isBudgetClosed(limited, "one"));
        assert.isFalse(yield* launches.isBudgetClosed(limited, "one", "user"));
        assert.propertyVal(yield* check("one"), "kind", "key_budget");
        assert.isUndefined(yield* check("one", limited, "user"));
        assert.isEmpty(yield* launches.lookNow(limited, "two").pipe(Effect.provide(layer)));
        assert.deepEqual(yield* launches.quotaBlocks, [
          [limited, null, "own"],
          [limited, null, "spare"],
        ]);
        assert.deepEqual(yield* launches.budgetBlocks, [
          [limited, "one", "own"],
          [limited, "one", "spare"],
        ]);
        yield* start("one", "agent's");
        yield* start("one", "user's", true, true, "user");
        yield* after("1 second");
        assert.deepEqual(started, ["user's"]);
        yield* answer("one", "user");
        assert.isTrue(yield* launches.isBudgetClosed(limited, "one"));
        assert.deepEqual(started, ["user's"]);
        assert.notInclude(asked, "one on user-key");
        serves.add("one");
        yield* answer("one");
        assert.isEmpty(outages());
        yield* after("40 seconds");
        assert.deepEqual(started, ["user's", "agent's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the user's closed budget holds no agent, and the user hears of it", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, started, words, outages, fail, start } = login;
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        words.set("one on user-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        assert.deepEqual(asked, ["one on user-key"]);
        assert.deepEqual(heard(outages()), [["key_budget", "one", ["user"]]]);
        const [shown] = yield* launches.lookNow(limited, "one");
        assert.propertyVal(shown, "kind", "key_budget");
        assert.notProperty(shown, "gatewayKeys");
        assert.deepEqual(asked, ["one on user-key", "one on user-key"]);
        yield* start("one", "agent's");
        yield* after("1 second");
        assert.deepEqual(started, ["agent's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("what stops the logins is asked about on every key, and ends on each", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, words, serves, outages, fail, answer } = login;
      yield* Effect.gen(function* () {
        for (const name of ["one", "one on user-key"]) words.set(name, loginOut);
        yield* fail("one", loginOut);
        yield* settle;
        assert.deepEqual(asked, ["one", "one on user-key"]);
        assert.deepEqual(heard(outages()), [
          ["no_usable_login", "one", ["own", "spare"]],
          ["no_usable_login", "one", ["user"]],
        ]);
        serves.add("one").add("one on user-key");
        yield* answer("one");
        yield* settle;
        assert.deepEqual(asked, ["one", "one on user-key", "one on user-key"]);
        assert.isEmpty(outages());
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a refusal of one key alone is out on that key alone", () =>
    Effect.gen(function* () {
      const { layer, asked, words, serves, outages, fail } = yield* makeLogin(endpoint, onKeys);
      yield* Effect.gen(function* () {
        words.set("one", signedOut);
        serves.add("one on user-key");
        yield* fail("one", signedOut);
        yield* settle;
        assert.deepEqual(asked, ["one", "one on user-key"]);
        assert.deepEqual(heard(outages()), [["sign_in", "one", ["own", "spare"]]]);
        yield* after("1 hour");
        assert.lengthOf(
          asked.filter((name) => name === "one on user-key"),
          1,
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a key that is taken away or replaced takes what was known about it along", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, started, words, serves, outages, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one on user-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        yield* start("one", "first", true, true, "user");
        yield* after("1 second");
        assert.isEmpty(started);
        serves.add("one on new-key");
        yield* setKeys({ user: "new-key" });
        yield* after("40 seconds");
        yield* settle;
        assert.deepEqual(asked, ["one on user-key", "one on new-key"]);
        assert.deepEqual([started, outages()], [["first"], []]);

        serves.clear();
        words.set("one on new-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        yield* start("one", "second", true, true, "user");
        yield* after("1 second");
        assert.deepEqual(started, ["first"]);
        yield* setKeys({});
        yield* after("40 seconds");
        assert.deepEqual([started, outages()], [["first", "second"], []]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a key that can't be read for a while keeps what was known about it", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, started, words, serves, outages, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        serves.add("one");
        words.set("one on user-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        yield* setKeys({});
        assert.isEmpty(outages());
        assert.isEmpty(yield* launches.budgetBlocks);
        yield* after("20 minutes");
        assert.deepEqual(asked, ["one on user-key"]);
        yield* setKeys({ user: "user-key" });
        yield* settle;
        assert.deepEqual(heard(outages()), [["key_budget", "one", ["user"]]]);
        yield* start("one", "user's", true, true, "user");
        yield* after("1 second");
        assert.isEmpty(started);
        assert.deepEqual(yield* launches.budgetBlocks, [[limited, "one", "user"]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a key that comes back frees no start while the logins are out", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: { spare: "spare-key" } });
      const { layer, asked, started, words, serves, outages, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        yield* start("one", "before", true, false, "spare");
        yield* after("1 second");
        yield* setKeys({});
        words.set("one", usedUp).set("one on spare-key", usedUp);
        yield* fail("one", usedUp);
        yield* settle;
        yield* start("one", "after", true, false, "spare");
        yield* after("1 second");
        assert.deepEqual([started, asked], [["before"], ["one"]]);
        yield* setKeys({ spare: "spare-key" });
        yield* after("50 seconds");
        assert.deepEqual([started, asked], [["before"], ["one", "one on spare-key"]]);
        assert.deepEqual(heard(outages()), [
          ["usage_limit", "one", ["own", "user"]],
          ["usage_limit", "one", ["spare"]],
        ]);
        serves.add("one on spare-key");
        yield* after("16 minutes");
        yield* after("40 seconds");
        assert.deepEqual(started, ["before", "after"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each<[string, ReadonlyArray<GatewayKeyName>]>([
    ["that had a key of its own", ["own", "user"]],
    ["that shared the provider's key", ["own", "user", "spare"]],
  ])("a name %s and can't be read right after a restart frees no start later", ([, gatewayKeys]) =>
    Effect.gen(function* () {
      const saved = { ...closed, kind: "usage_limit", gatewayKeys } as const;
      const login = yield* makeLogin(endpoint, { known: { limited: [saved] }, otherKeys: {} });
      const { layer, asked, started, words, serves, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one", usedUp).set("one on spare-key", usedUp);
        yield* start("one", "spare's", true, false, "spare");
        yield* after("40 seconds");
        assert.deepEqual([started, asked], [[], ["one"]]);
        yield* setKeys({ spare: "spare-key" });
        yield* after("40 seconds");
        assert.isEmpty(started);
        assert.include(asked, "one on spare-key");
        serves.add("one on spare-key");
        yield* after("16 minutes");
        yield* after("40 seconds");
        assert.deepEqual(started, ["spare's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a key that comes back while the logins are out still has the budget it had", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: { spare: "spare-key" } });
      const { layer, started, words, silent, outages, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one", usedUp).set("one on spare-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "spare" });
        yield* settle;
        yield* setKeys({});
        yield* fail("one", usedUp);
        yield* settle;
        silent.add("one on spare-key");
        yield* setKeys({ spare: "spare-key" });
        yield* start("one", "user's", true, true, "spare");
        yield* after("30 seconds");
        assert.isEmpty(started);
        assert.deepEqual(heard(outages()), [
          ["usage_limit", "one", ["own", "user"]],
          ["key_budget", "one", ["spare"]],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a start that brings a key nobody has read yet waits while the logins are out", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: {} });
      const { layer, asked, started, words, serves, fail, check, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one", usedUp).set("one on spare-key", usedUp);
        yield* fail("one", usedUp);
        yield* settle;
        yield* setKeys({ spare: "spare-key" }, false);
        assert.propertyVal(yield* check("one", limited, "spare"), "kind", "usage_limit");
        yield* start("one", "spare's", true, false, "spare");
        yield* after("50 seconds");
        assert.include(asked, "one on spare-key");
        assert.isEmpty(started);
        serves.add("one on spare-key");
        yield* after("16 minutes");
        yield* after("40 seconds");
        assert.deepEqual(started, ["spare's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each<[string, OtherKeys, GatewayKeyName]>([
    ["added", {}, "own"],
    ["replaced", { spare: "old-key" }, "spare"],
  ])("a start on a key that was just %s waits for the look with it", ([, otherKeys, refused]) =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys });
      const { layer, started, words, serves, slow, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one", signedOut).set("one on old-key", signedOut);
        yield* fail("one", signedOut, { gatewayKey: refused });
        yield* settle;
        serves.add("one on spare-key");
        slow.add("one on spare-key");
        yield* setKeys({ spare: "spare-key" });
        yield* start("one", "spare's", true, false, "spare");
        yield* after("10 seconds");
        assert.deepEqual(started, ["spare's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "a key nobody announced frees the user's starts within a minute, though none waits",
    () =>
      Effect.gen(function* () {
        const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: {} });
        const { layer, words, fail, setKeys } = login;
        yield* Effect.gen(function* () {
          const launches = yield* DelegateLaunches.DelegateLaunches;
          words.set("one", keyBudget);
          yield* fail("one", keyBudget);
          yield* settle;
          assert.deepEqual(yield* launches.budgetBlocks, [[limited, "one", null]]);
          yield* setKeys({ user: "user-key" }, false);
          yield* after("1 minute");
          assert.deepEqual(yield* launches.budgetBlocks, [
            [limited, "one", "own"],
            [limited, "one", "spare"],
          ]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a server without other keys never looks for one by itself", () =>
    Effect.gen(function* () {
      const { layer, keysAsked } = yield* makeLogin(endpoint, { areKeysSet: false });
      yield* Effect.gen(function* () {
        yield* settle;
        keysAsked.length = 0;
        yield* after("1 hour");
        assert.isEmpty(keysAsked);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a run that fails on a key nobody announced has T3 read that key", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: {} });
      const { layer, words, outages, fail, setKeys } = login;
      yield* Effect.gen(function* () {
        yield* settle;
        yield* setKeys({ user: "user-key" }, false);
        words.set("one on user-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        assert.deepEqual(heard(outages()), [["key_budget", "one", ["user"]]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a limit of the instance's own sign-in is none of the user's key", () =>
    Effect.gen(function* () {
      const { layer, outages, publish, refuse } = yield* makeLogin(plan, onKeys);
      yield* Effect.gen(function* () {
        const resetsAt = "1970-01-01T04:00:00.000Z";
        yield* publish(100, resetsAt);
        yield* refuse("one", resetsAt);
        yield* settle;
        assert.deepEqual(heard(outages()), [["usage_limit", undefined, ["own", "spare"]]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  const loginsAreBack = Effect.fnUntraced(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    yield* TestClock.adjust(1);
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const turn = { instanceId: limited, model: "one", startedAt };
    yield* launches.finish(RunAttemptId.make("top-level"), true, turn);
  });

  it.effect("once the logins are back on one key, a start on another waits for a new look", () =>
    Effect.gen(function* () {
      const keys = { spare: "spare-key" };
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, asked, started, words, serves, slow, fail, start } = login;
      yield* Effect.gen(function* () {
        words.set("one", loginOut).set("one on spare-key", loginOut);
        yield* fail("one", loginOut);
        yield* settle;
        assert.deepEqual(asked, ["one", "one on spare-key"]);
        serves.add("one").add("one on spare-key");
        slow.add("one on spare-key");
        yield* loginsAreBack();
        yield* start("one", "spare's", true, false, "spare");
        yield* after("10 seconds");
        assert.deepEqual(started, ["spare's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a refusal from before the logins came back is asked about again at once", () =>
    Effect.gen(function* () {
      const keys = { spare: "spare-key" };
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, words, serves, slow, outages, fail, check } = login;
      yield* Effect.gen(function* () {
        words.set("one", loginOut).set("one on spare-key", loginOut);
        yield* fail("one", loginOut);
        yield* after("1 hour");
        yield* after("2 minutes");
        slow.add("one on spare-key");
        const checked = yield* check("one", limited, "spare").pipe(Effect.forkScoped);
        yield* after("1 second");
        serves.add("one").add("one on spare-key");
        yield* loginsAreBack();
        yield* after("10 seconds");
        assert.isUndefined(yield* Fiber.join(checked));
        assert.isEmpty(outages());
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the logins being back for one model takes nothing from a look at another", () =>
    Effect.gen(function* () {
      const keys = { spare: "spare-key" };
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, asked, words, serves, slow, fail, check } = login;
      yield* Effect.gen(function* () {
        for (const name of ["one", "one on spare-key", "two on spare-key"])
          words.set(name, loginOut);
        yield* fail("one", loginOut);
        yield* settle;
        slow.add("two on spare-key");
        const checked = yield* check("two", limited, "spare").pipe(Effect.forkScoped);
        yield* after("1 second");
        serves.add("one").add("one on spare-key");
        yield* loginsAreBack();
        yield* after("10 seconds");
        assert.propertyVal(yield* Fiber.join(checked), "kind", "no_usable_login");
        assert.lengthOf(
          asked.filter((name) => name === "two on spare-key"),
          1,
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each<
    [string, (login: Login) => Effect.Effect<unknown, never, DelegateLaunches.DelegateLaunches>]
  >([
    [
      "the user's check",
      () => Effect.flatMap(DelegateLaunches.DelegateLaunches, ({ lookNow }) => lookNow(limited)),
    ],
    ["a start", ({ check }) => check("one", limited, "user")],
  ])("%s asks with a key that nobody said was replaced", ([, askNow]) =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, words, serves, outages, fail, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one on user-key", signedOut);
        yield* fail("one", signedOut, { gatewayKey: "user" });
        yield* settle;
        serves.add("one on new-key");
        yield* setKeys({ user: "new-key" }, false);
        yield* askNow(login);
        yield* settle;
        assert.deepEqual(asked, ["one on user-key", "one", "one on new-key"]);
        assert.isEmpty(outages());
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a vault that locks later on holds up no look on the own key", () =>
    Effect.gen(function* () {
      const keys = { user: "user-key", spare: "spare-key" };
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, started, words, serves, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        for (const name of ["one", "one on user-key", "one on spare-key"]) words.set(name, usedUp);
        yield* fail("one", usedUp);
        yield* settle;
        yield* start("one");
        yield* setKeys({ user: LOCKED, spare: LOCKED }, false);
        yield* after("5 minutes");
        serves.add("one");
        yield* after("16 minutes");
        yield* after("40 seconds");
        assert.deepEqual(started, ["one"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a start on a key that only its folder gives waits for no look nobody can make", () =>
    Effect.gen(function* () {
      const keys = { spare: "spare-key" };
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, words, fail, setKeys } = login;
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        words.set("one on spare-key", keyBudgetWithoutEnd);
        yield* fail("one", keyBudgetWithoutEnd, { gatewayKey: "spare" });
        yield* settle;
        yield* setKeys({});
        const readGatewayKey = Effect.succeed("spare" as const);
        const slot = { capacity: 4, release: Effect.void, readGatewayKey };
        const start = yield* launches
          .acquire(limited, threadId, RunAttemptId.make("one"), slot, "one")
          .pipe(Effect.forkScoped);
        yield* after("40 seconds");
        assert.isDefined(start.pollUnsafe());
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a start held on a key T3 can't read leaves T3 at rest", () =>
    Effect.gen(function* () {
      const keys = { spare: "spare-key" };
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, words, instanceReads, fail, setKeys } = login;
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        words.set("one on spare-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "spare" });
        yield* settle;
        yield* setKeys({});
        const readGatewayKey = Effect.succeed("spare" as const);
        const slot = { capacity: 4, release: Effect.void, readGatewayKey };
        const start = yield* launches
          .acquire(limited, threadId, RunAttemptId.make("one"), slot, "one")
          .pipe(Effect.forkScoped);
        yield* after("2 minutes");
        assert.isUndefined(start.pollUnsafe());
        instanceReads.length = 0;
        yield* settle;
        assert.isEmpty(instanceReads);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a held start is asked for its key once a minute, also for a key T3 can't read", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeLogin(endpoint, { ...onKeys, otherKeys: {} });
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        let reads = 0;
        const readGatewayKey = Effect.sync((): GatewayKeyName => {
          reads++;
          return "user";
        });
        const slot = { capacity: 0, release: Effect.void, readGatewayKey };
        yield* launches
          .acquire(limited, threadId, RunAttemptId.make("held"), slot, "one")
          .pipe(Effect.forkScoped);
        yield* settle;
        assert.isAtMost(reads, 3);
        const before = reads;
        yield* after("50 seconds");
        assert.strictEqual(reads, before);
        yield* after("10 seconds");
        assert.strictEqual(reads, before + 1);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a key that waits for its vault holds up no start that changes to another key", () =>
    Effect.gen(function* () {
      const keys = { user: LOCKED, spare: "spare-key" } as const;
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: keys });
      const { layer, words, serves, fail } = login;
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        serves.add("one on spare-key");
        words.set("one", keyBudget);
        yield* fail("one", keyBudget);
        yield* settle;
        let wanted: GatewayKeyName = "own";
        let isStarted = false;
        const readGatewayKey = Effect.sync(() => wanted);
        const slot = { capacity: 4, release: Effect.void, readGatewayKey };
        yield* launches.acquire(limited, threadId, RunAttemptId.make("held"), slot, "one").pipe(
          Effect.tap(() => Effect.sync(() => void (isStarted = true))),
          Effect.forkScoped,
        );
        yield* after("1 second");
        wanted = "spare";
        yield* after("40 seconds");
        assert.isFalse(isStarted);
        yield* after("40 seconds");
        assert.isTrue(isStarted);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a granted start goes only with the key it was granted on", () =>
    Effect.gen(function* () {
      const { layer } = yield* makeLogin(endpoint, onKeys);
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        let wanted: GatewayKeyName = "own";
        const readGatewayKey = Effect.sync(() => wanted);
        const slot = { capacity: 4, release: Effect.void, readGatewayKey };
        const attempt = RunAttemptId.make("one");
        const { valid, retry } = yield* launches.acquire(limited, threadId, attempt, slot, "one");
        assert.isFalse(yield* valid("user"));
        assert.isTrue(yield* valid("own"));
        wanted = "user";
        yield* retry;
        assert.isFalse(yield* valid("own"));
        assert.isTrue(yield* valid("user"));
      }).pipe(Effect.scoped, Effect.provide(layer));
    }),
  );

  it.effect("a start waits on its own key within a minute, though nobody announced the key", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: {} });
      const { layer, started, words, serves, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        serves.add("one on user-key");
        words.set("one", keyBudget);
        yield* fail("one", keyBudget);
        yield* settle;
        yield* start("one", "agent's");
        yield* start("one", "user's", true, true, "user");
        yield* after("1 second");
        yield* setKeys({ user: "user-key" }, false);
        yield* after("30 seconds");
        assert.isEmpty(started);
        yield* after("40 seconds");
        assert.deepEqual(started, ["user's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a new key frees no start that a dead login held before T3 has looked with it", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, { ...onKeys, otherKeys: {} });
      const { layer, asked, started, words, serves, silent, outages } = login;
      const { fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one", usedUp);
        yield* fail("one", usedUp);
        yield* settle;
        yield* start("one", "spare", true, false, "spare");
        yield* after("1 second");
        assert.isEmpty(started);
        silent.add("one on spare-key");
        yield* setKeys({ spare: "spare-key" });
        yield* after("50 seconds");
        assert.include(asked, "one on spare-key");
        assert.isEmpty(started);
        assert.deepEqual(heard(outages()), [
          ["usage_limit", "one", ["own", "user"]],
          ["usage_limit", "one", ["spare"]],
        ]);
        silent.clear();
        serves.add("one on spare-key");
        yield* after("16 minutes");
        yield* after("40 seconds");
        assert.deepEqual(started, ["spare"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the answer to a look with a key that was replaced meanwhile says nothing", () =>
    Effect.gen(function* () {
      const login = yield* makeLogin(endpoint, onKeys);
      const { layer, asked, started, words, serves, silent, fail, start, setKeys } = login;
      yield* Effect.gen(function* () {
        words.set("one on user-key", keyBudget);
        yield* fail("one", keyBudget, { gatewayKey: "user" });
        yield* settle;
        yield* start("one", "user's", true, true, "user");
        silent.add("one on user-key");
        yield* after("61 seconds");
        assert.lengthOf(asked, 2);
        serves.add("one on new-key");
        yield* setKeys({ user: "new-key" });
        yield* after("1 minute");
        yield* after("40 seconds");
        assert.deepEqual(asked.slice(2), ["one on new-key"]);
        assert.deepEqual(started, ["user's"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a change that leaves the keys as they are asks nobody", () =>
    Effect.gen(function* () {
      const { layer, asked, words, fail, setKeys } = yield* makeLogin(endpoint, onKeys);
      yield* Effect.gen(function* () {
        for (const name of ["one", "one on user-key"]) words.set(name, loginOut);
        yield* fail("one", loginOut);
        yield* settle;
        yield* setKeys({ user: "user-key" });
        yield* after("30 seconds");
        assert.deepEqual(asked, ["one", "one on user-key"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a vault that waits for its owner holds up nobody's start on the own key", () =>
    Effect.gen(function* () {
      const users = ["one", "two"].map((model) => ({ ...closed, model, gatewayKeys: ["user"] }));
      const login = yield* makeLogin(endpoint, {
        known: { limited: users as unknown as ReadonlyArray<ProviderOutage> },
        otherKeys: { user: LOCKED },
      });
      const { layer, started, words, serves, outages, fail, start } = login;
      yield* Effect.gen(function* () {
        words.set("one", keyBudget);
        yield* fail("one", keyBudget);
        yield* settle;
        assert.lengthOf(outages(), 3);
        const launches = yield* DelegateLaunches.DelegateLaunches;
        yield* Effect.forkScoped(launches.lookNow(limited));
        yield* start("one");
        serves.add("one");
        yield* after("16 minutes");
        yield* after("40 seconds");
        assert.deepEqual(started, ["one"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the reason for a limit is asked with the key that was refused", () =>
    Effect.gen(function* () {
      const gateway = makeFakeBudgetGateway();
      gateway.budgets = {
        ...fakeBudgets,
        now: "2030-01-01T15:00:00.6Z",
        keys: (fakeBudgets.keys as ReadonlyArray<Schema.JsonObject>).map((line) => ({
          ...line,
          last_refused: [refusedNow],
        })),
      };
      const { layer, words, outages, fail } = yield* makeLogin(endpoint, {
        ...onKeys,
        otherKeys: { user: FAKE_READER_KEY },
        gatewayAccess: Effect.succeed({
          url: FAKE_GATEWAY_URL,
          key: Redacted.make(FAKE_MANAGER_KEY),
        }),
        layerKeyBudget: GatewayKeyBudget.layer.pipe(
          Layer.provide(GatewayBudgetClient.layer),
          Layer.provide(gateway.layer),
        ),
      });
      yield* Effect.gen(function* () {
        words.set(`one on ${FAKE_READER_KEY}`, usedUpWithoutEnd);
        yield* fail("one", usedUpWithoutEnd, { gatewayKey: "user" });
        yield* settle;
        assert.deepEqual(
          gateway.requests.map(({ key }) => key),
          [FAKE_READER_KEY],
        );
        assert.deepEqual(heard(outages()), [["key_budget", "one", ["user"]]]);
      }).pipe(Effect.provide(layer));
    }),
  );

  const dead = { kind: "no_usable_login", model: "one", since: ends.since } as const;
  it.effect.each<[string, ReadonlyArray<ProviderOutage>, OtherKeys, ReadonlyArray<string>]>([
    ["of the agents' key", [{ ...closed, gatewayKeys: ["own"] }], { user: "user-key" }, ["one"]],
    [
      "of the user's key",
      [{ ...closed, gatewayKeys: ["user"] }],
      { user: "user-key" },
      ["one on user-key"],
    ],
    [
      "of the logins, found with the agents' key alone",
      [{ ...dead, gatewayKeys: ["own", "spare"] }],
      { user: "user-key" },
      ["one"],
    ],
    ["of a key that is gone", [{ ...closed, gatewayKeys: ["user"] }], {}, []],
    ["of the only key there was", [closed], { user: "user-key" }, ["one"]],
    [
      "of the logins, from when there was one key",
      [dead],
      { user: "user-key" },
      ["one", "one on user-key"],
    ],
  ])("after a restart an outage %s is asked about where it was", ([, limited, otherKeys, asks]) =>
    Effect.gen(function* () {
      const { layer, asked, words } = yield* makeLogin(endpoint, { known: { limited }, otherKeys });
      const said = limited[0]!.kind === "key_budget" ? keyBudget : loginOut;
      for (const name of ["one", "one on user-key"]) words.set(name, said);
      yield* settle.pipe(Effect.provide(layer));
      assert.deepEqual(asked, asks);
    }),
  );
});
