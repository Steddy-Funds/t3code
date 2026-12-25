import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  type ProviderOutage,
  ProviderThreadId,
  RunAttemptId,
  type ServerProvider,
  TextGenerationError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type { ThreadTitleGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { UsageLimitResetFallback } from "../usage/UsageLimitSources.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";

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
  "unexpected status 503 Service Unavailable: Gateway: every Codex login has used up its limit: no auth available (providers=codex, model=one). Opens 1970-01-01 02:00Z. (reset after 2h0m0s)";
const loginOutWords = "auth_unavailable: no auth available (providers=codex, model=one)";
const billOpen =
  "API error 402: Billing verification failed. Go here: https://pay.example.test/bill (billing_error)";
const keyBudget =
  "API Error: Request rejected (429) · Gateway budget: key one has used its pace. Opens 15:39Z. (reset after 30m0s)";
const usedUpWithoutEnd = "unexpected status 429 Too Many Requests: You've hit your usage limit.";
const keyBudgetWithoutEnd =
  "API Error: Request rejected (429) · Gateway budget: key one has used its pace.";
const overloaded = "unexpected status 503 Service Unavailable: upstream is busy";

const makeLogin = Effect.fnUntraced(function* (
  initial: ServerProvider["auth"],
  {
    others = [],
    supportsTextGeneration = true,
    sourceResetsAt = null,
    isChecked = true,
    known = {},
  }: {
    readonly known?: Readonly<Record<string, ReadonlyArray<ProviderOutage>>>;
    readonly isChecked?: boolean;
    readonly others?: ReadonlyArray<string>;
    readonly supportsTextGeneration?: boolean;
    readonly sourceResetsAt?: string | null;
  } = {},
) {
  const ids = [limited, ...others.map((id) => ProviderInstanceId.make(id))];
  const asked: string[] = [];
  const started: string[] = [];
  const heldUntil: Array<readonly [model: string, until: number | null]> = [];
  const serves = new Set<string>();
  const silent = new Set<string>();
  const words = new Map<string, string>();
  const published: Array<ReadonlyMap<ProviderInstanceId, ReadonlyArray<ProviderOutage>>> = [];
  const models = known.limited ? [{ slug: "one" }, { slug: "two" }] : [];
  let shown: ReadonlyMap<string, ReadonlyArray<ProviderOutage>> = new Map(Object.entries(known));
  let auth = initial;
  let checkedAt = "1970-01-01T00:00:00.000Z";
  let usageLimits: ServerProvider["usageLimits"];
  const report = (instanceId: ProviderInstanceId) =>
    ({
      instanceId,
      driver: "claudeAgent",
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
  const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const providers = ids.map(
    (instanceId) =>
      ({
        instanceId,
        driverKind: "claudeAgent",
        auth: { credentialBinding: { owner: "provider", key: "limited" } },
        snapshot: {
          getSnapshot: Effect.sync(() => ({
            ...report(instanceId),
            ...(!isChecked && { auth: { status: "unknown" as const } }),
          })),
        },
        textGeneration: {
          generateThreadTitle: ({ modelSelection: { model } }: ThreadTitleGenerationInput) =>
            Effect.suspend(() => {
              asked.push(model);
              if (silent.has(model)) return Effect.never;
              if (serves.has(model)) return Effect.succeed({ title: "Hello" });
              return Effect.fail(
                new TextGenerationError({
                  operation: "generateThreadTitle",
                  detail: `Codex CLI command failed: ERROR: ${words.get(model) ?? "API Error: Request rejected (429) · Limit reached."}`,
                }),
              );
            }),
        },
      }) as unknown as ProviderInstance,
  );
  const layer = DelegateLaunches.layer.pipe(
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
              Effect.succeed(providers.find(({ instanceId }) => instanceId === id)),
            listInstances: Effect.succeed(providers),
          })),
        ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(reports),
          streamChanges: Stream.fromQueue(changes),
          refreshUsageLimits: () => Effect.void,
          setOutages: (outages: (typeof published)[number]) =>
            Effect.sync(() => {
              shown = outages;
              published.push(outages);
            }),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      ),
    ),
  );
  const outages = (id: string = limited) => shown.get(id) ?? [];
  const publish = Effect.fnUntraced(function* (usedPercent: number, resetsAt: string) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const window = {
      id: "five_hour",
      kind: "session",
      label: "5h",
      usedPercent,
      resetsAt,
    } as const;
    usageLimits = { checkedAt, windows: [window] };
    yield* Queue.offer(changes, reports());
    yield* TestClock.adjust(1);
  });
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
      ...context
    }: { readonly isRetrying?: boolean; readonly isProviderSubagent?: boolean } = {},
  ) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const at = yield* DateTime.now;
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
          class: "provider_error",
        }),
        ...(isRetrying
          ? { status: "running", retry: { attempt: 1, maxAttempts: 5, retryDelayMs: null } }
          : { status: "failed" }),
      },
      { model, timedRetries: new Map(), ...context },
    );
    yield* TestClock.adjust(1);
  });
  const check = Effect.fnUntraced(function* (model: string, id: string = limited) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    return yield* launches.check(ProviderInstanceId.make(id), model);
  });
  /** The start of a sub-agent. One that is not accepted keeps the login in use. */
  const start = (model: string, id = model, isAccepted = true) =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const setLimitedUntil = (until: number | null) =>
        Effect.sync(() => void heldUntil.push([model, until]));
      const slot = { capacity: 4, release: Effect.void, setLimitedUntil };
      const attempt = RunAttemptId.make(id);
      const { valid } = yield* launches.acquire(limited, threadId, attempt, slot, model);
      assert.isTrue(yield* valid);
      started.push(id);
      if (isAccepted) yield* launches.accepted(attempt);
      return yield* Effect.never;
    }).pipe(Effect.scoped, Effect.forkScoped);
  /** A turn of a top-level thread that starts now and is answered. */
  const answer = Effect.fnUntraced(function* (model: string) {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    yield* TestClock.adjust(1);
    const startedAt = DateTime.toEpochMillis(yield* DateTime.now);
    const turn = { instanceId: limited, model, startedAt };
    yield* launches.finish(RunAttemptId.make("top-level"), true, turn);
    yield* TestClock.adjust("40 seconds");
  });
  return {
    layer,
    asked,
    started,
    shown: heldUntil,
    serves,
    silent,
    words,
    published,
    outages,
    publish,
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

it.effect("a key's budget holds its own instance, not another on the same endpoint", () =>
  Effect.gen(function* () {
    const { layer, asked, serves, words, outages, fail, check } = yield* makeLogin(endpoint, {
      others: ["second"],
    });
    yield* Effect.gen(function* () {
      words.set("one", keyBudget);
      yield* fail("one", keyBudget, { isProviderSubagent: true });
      yield* fail("one", keyBudget, { isRetrying: true, isProviderSubagent: true });
      assert.isEmpty(asked);
      yield* fail("one", keyBudget);
      const [outage] = outages();
      assert.deepInclude(outage, { kind: "key_budget", resetsAt: "1970-01-01T00:30:00.003Z" });
      assert.notProperty(outage, "model");
      assert.notProperty(outage, "startsWait");
      assert.propertyVal(yield* check("two"), "kind", "key_budget");
      assert.isUndefined(yield* check("one", "second"));
      words.set("one", keyBudget.replace("30m0s", "14m0s"));
      yield* TestClock.adjust("1 minute");
      assert.propertyVal(outages()[0], "startsWait", true);
      serves.add("one");
      yield* TestClock.adjust("16 minutes");
      assert.isEmpty(outages());
    }).pipe(Effect.provide(layer));
  }),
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
        ...(kind === "usage_limit" && { model: "one" }),
        resetsAt: "1970-01-01T04:00:00.000Z",
      } satisfies ProviderOutage;
      const { layer, words, serves, started, outages, check, start } = yield* makeLogin(endpoint, {
        known: { limited: [limit] },
      });
      yield* Effect.gen(function* () {
        words.set("one", kind === "key_budget" ? keyBudgetWithoutEnd : usedUpWithoutEnd);
        yield* start("one");
        yield* TestClock.adjust(1);
        assert.deepInclude(outages()[0], { kind, since: limit.since, resetsAt: limit.resetsAt });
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
