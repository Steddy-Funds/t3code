// oxlint-disable effecttsgo/node-builtin-import -- two real servers show where a redirected key goes
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";
import * as TestClock from "effect/testing/TestClock";
import { describe } from "vite-plus/test";

import {
  FAKE_GATEWAY_URL,
  FAKE_MANAGER_KEY,
  FAKE_READER_KEY,
  fakeBudgets,
  fakeClaudeBudget,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";

const access = (key = FAKE_MANAGER_KEY, url = FAKE_GATEWAY_URL) => ({
  url,
  key: Redacted.make(key),
});

const withGateway = <A, E>(
  use: (
    client: GatewayBudgetClient.GatewayBudgetClient["Service"],
    gateway: ReturnType<typeof makeFakeBudgetGateway>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.suspend(() => {
    const gateway = makeFakeBudgetGateway();
    return Effect.gen(function* () {
      return yield* use(yield* GatewayBudgetClient.GatewayBudgetClient, gateway);
    }).pipe(Effect.provide(GatewayBudgetClient.layer.pipe(Layer.provide(gateway.layer))));
  });

const spareExtra = {
  id: "change-1",
  op: "extra",
  usd: 100,
  minutes: 60,
  reason: "a release",
  thread: "Budget",
} as const;

describe("GatewayBudgetClient", () => {
  it.effect("reads the budgets with the caller's own key", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        const asManager = yield* client.status(access());
        const asReader = yield* client.status(access(FAKE_READER_KEY));
        assert.isTrue(asManager.enabled && asManager.you.role === "manager");
        assert.isTrue(asReader.enabled && asReader.you.role === "reader");
        assert.deepEqual(
          gateway.requests.map(({ key }) => key),
          [FAKE_MANAGER_KEY, FAKE_READER_KEY],
        );
      }),
    ),
  );

  it.effect("keeps what the gateway doesn't know as null, and an absent list as empty", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        const { logins: _logins, ...readersProvider } = fakeClaudeBudget;
        gateway.budgets = {
          version: 1,
          enabled: true,
          now: "2030-01-01T15:00:00.123456789Z",
          you: { key: "swarm", role: "reader" },
          a_later_field: { anything: true },
          enforce: "a-later-mode",
          providers: [
            {
              ...readersProvider,
              pot: null,
              spare: { open: true, usd_now: null },
              enforcing: null,
            },
          ],
          keys: null,
        };
        const status = yield* client.status(access());
        assert.isTrue(status.enabled);
        if (!status.enabled) return;
        const [claude] = status.providers;
        assert.isNull(claude?.pot);
        assert.isNull(claude?.enforcing);
        assert.isNull(claude?.spare?.usd_now);
        assert.isNull(claude?.spare?.opens_at_usd);
        assert.deepEqual(claude?.logins, []);
        assert.deepEqual(status.keys, []);
        assert.deepEqual(status.unpriced_models, []);
        assert.isNull(status.agent_bounds);
        assert.notProperty(status, "a_later_field");
      }),
    ),
  );

  it.effect("tells budgets that are off from a gateway without them", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        gateway.budgets = { version: 1, enabled: false };
        assert.deepEqual(yield* client.status(access()), {
          version: 1,
          enabled: false,
          problems: [],
        });
        gateway.fault = { _tag: "Answers", status: 404, body: "404 page not found" };
        const error = yield* Effect.flip(client.status(access()));
        assert.equal(error.reason, "no_budgets");
      }),
    ),
  );

  it.effect.each([
    ["is down", { _tag: "Down" }, "unreachable"],
    ["fails", { _tag: "Answers", status: 502, body: "<html>" }, "unreachable"],
    ["answers no JSON", { _tag: "Answers", status: 200, body: "<html>" }, "unexpected_answer"],
    [
      "answers a later version",
      { _tag: "Answers", status: 200, body: '{"version":2,"enabled":"maybe"}' },
      "unsupported_version",
    ],
    [
      "answers another shape",
      { _tag: "Answers", status: 200, body: JSON.stringify({ ...fakeBudgets, now: 5 }) },
      "unexpected_answer",
    ],
  ] as const)("says so when the gateway %s", ([, fault, reason]) =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        gateway.fault = fault;
        assert.equal((yield* Effect.flip(client.status(access()))).reason, reason);
      }),
    ),
  );

  it.effect("gives up on a gateway that doesn't answer in time", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        gateway.fault = { _tag: "Hangs" };
        const asking = yield* Effect.forkChild(Effect.flip(client.status(access())));
        yield* TestClock.adjust("5 seconds");
        assert.equal((yield* Fiber.join(asking)).reason, "unreachable");
      }),
    ),
  );

  it("takes the gateway's address in the forms people write it", () => {
    for (const address of ["http://host:8317", " http://host:8317/ ", "http://host:8317/v1/"]) {
      assert.deepEqual(
        GatewayBudgetClient.gatewayBudgetsUrl(address),
        Option.some("http://host:8317/v1/budgets"),
      );
    }
    assert.deepEqual(
      GatewayBudgetClient.gatewayBudgetsUrl("https://host/gateway/v1/budgets?a=b#c"),
      Option.some("https://host/gateway/v1/budgets"),
    );
    for (const address of ["", "host:8317", "file:///etc/hosts", "https://user:pass@host"]) {
      assert.deepEqual(GatewayBudgetClient.gatewayBudgetsUrl(address), Option.none());
    }
  });

  it.effect("sends nothing with a key or an address that can't be used", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        for (const unusable of [
          access(""),
          access("key\r\nX-Injected: 1"),
          access(FAKE_MANAGER_KEY, "not an address"),
        ]) {
          assert.equal((yield* Effect.flip(client.status(unusable))).reason, "invalid_access");
        }
        assert.deepEqual(gateway.requests, []);
      }),
    ),
  );

  it.effect("keeps the key and the address out of its errors", () =>
    withGateway((client) =>
      Effect.gen(function* () {
        const wrongKey = "wrong-key-that-must-not-leak";
        const exit = yield* Effect.exit(client.status(access(wrongKey)));
        assert.isTrue(Exit.isFailure(exit));
        if (!Exit.isFailure(exit)) return;
        const shown = `${Cause.pretty(exit.cause)}${JSON.stringify(exit.cause)}`;
        assert.include(shown, "does not accept this key");
        assert.notInclude(shown, wrongKey);
        assert.notInclude(shown, FAKE_GATEWAY_URL);
      }),
    ),
  );

  it.effect.each([FAKE_MANAGER_KEY, FAKE_READER_KEY])(
    "keeps the key %s out of a refusal that repeats it, and out of the trace",
    (key) =>
      withGateway((client, gateway) =>
        Effect.gen(function* () {
          const ended: Array<Exit.Exit<unknown, unknown>> = [];
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              const end = span.end.bind(span);
              span.end = (endTime, exit) => {
                ended.push(exit);
                end(endTime, exit);
              };
              return span;
            },
          });
          gateway.fault = {
            _tag: "Answers",
            status: 403,
            body: JSON.stringify({
              version: 1,
              error: {
                code: `refused_${key}`,
                message: `${"x".repeat(490)}${key} may not change the budgets.`,
              },
            }),
          };
          const error = yield* client
            .change(access(key), spareExtra)
            .pipe(Effect.flip, Effect.withTracer(tracer));
          assert.equal(
            error._tag === "GatewayBudgetChangeRefusedError" && error.code,
            "refused_[key]",
          );
          assert.lengthOf(ended, 1);
          const shown = [error, ...ended]
            .map((each) => `${JSON.stringify(each)}${String(each)}`)
            .concat(ended.map((exit) => (Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "")))
            .join("\n");
          assert.include(shown, "[key]");
          assert.notInclude(shown, key.slice(0, 8));
        }),
      ),
  );

  it.effect("doesn't follow a redirect, which would drop the key and blame it", () => {
    const redirectingFetch: typeof globalThis.fetch = async (_url, init) =>
      init?.redirect === "manual"
        ? new Response(null, { status: 308, headers: { location: "https://gateway.example.test" } })
        : new Response("{}", { status: 401 });
    return Effect.gen(function* () {
      const client = yield* GatewayBudgetClient.GatewayBudgetClient;
      const error = yield* Effect.flip(client.status(access()));
      assert.equal(error.reason, "no_budgets");
    }).pipe(
      Effect.provide(GatewayBudgetClient.layer.pipe(Layer.provide(FetchHttpClient.layer))),
      Effect.provideService(FetchHttpClient.Fetch, redirectingFetch),
    );
  });

  it.live("never sends the key on to where a gateway redirects", () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const listen = (name: string, respond: NodeHttp.RequestListener) =>
        Effect.acquireRelease(
          Effect.callback<{ readonly server: NodeHttp.Server; readonly url: string }>((resume) => {
            const server = NodeHttp.createServer((request, response) => {
              asked.push(`${name} ${request.url} ${request.headers.authorization}`);
              respond(request, response);
            });
            server.listen(0, "127.0.0.1", () => {
              const { port } = server.address() as NodeNet.AddressInfo;
              resume(Effect.succeed({ server, url: `http://127.0.0.1:${port}` }));
            });
          }),
          ({ server }) => Effect.sync(() => server.close()),
        );
      const elsewhere = yield* listen("elsewhere", (_request, response) => response.end("{}"));
      const gateway = yield* listen("gateway", (_request, response) =>
        response.writeHead(307, { location: `${elsewhere.url}/v1/budgets` }).end(),
      );
      const client = yield* GatewayBudgetClient.GatewayBudgetClient;
      const error = yield* Effect.flip(client.status(access(FAKE_READER_KEY, gateway.url)));
      assert.equal(error.reason, "no_budgets");
      assert.deepEqual(asked, [`gateway /v1/budgets Bearer ${FAKE_READER_KEY}`]);
    }).pipe(
      Effect.scoped,
      Effect.provide(GatewayBudgetClient.layer.pipe(Layer.provide(FetchHttpClient.layer))),
    ),
  );

  it.effect("reads the forecast for the hours asked", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        const forecast = yield* client.forecast(access(), 9);
        assert.isTrue(forecast.enabled);
        if (!forecast.enabled) return;
        assert.equal(forecast.providers[0]?.spare_expected_usd, 136);
        assert.isNull(forecast.providers[1]?.spare_now_usd);
        assert.deepEqual(gateway.requests[0]?.query, { hours: "9" });
      }),
    ),
  );

  it.effect("tells of budgets that are off in the forecast as in the status", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        gateway.forecast = { version: 1, enabled: false };
        assert.deepEqual(yield* client.forecast(access(), 9), {
          version: 1,
          enabled: false,
          problems: [],
        });
      }),
    ),
  );

  it.effect("makes a change once, however often it is sent", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        const made = yield* client.change(access(), spareExtra);
        assert.equal(made.value, 100);
        assert.deepEqual(yield* client.change(access(), spareExtra), made);
        yield* client.change(access(), { ...spareExtra, id: "change-2", usd: 200 });
        assert.deepEqual(gateway.requests[0]?.body, spareExtra);
      }),
    ),
  );

  it.effect("passes on why the gateway refused a change, with its bound", () =>
    withGateway((client, gateway) =>
      Effect.gen(function* () {
        const refusedFor = (change: Parameters<typeof client.change>[1], key = FAKE_MANAGER_KEY) =>
          client.change(access(key), change).pipe(
            Effect.flip,
            Effect.map((error) =>
              error._tag === "GatewayBudgetChangeRefusedError"
                ? [error.code, error.bound, error.asked]
                : error.reason,
            ),
          );
        assert.deepEqual(yield* refusedFor({ ...spareExtra, minutes: 900 }), [
          "too_long",
          720,
          900,
        ]);
        assert.deepEqual(yield* refusedFor({ ...spareExtra, usd: 400 }), [
          "over_daily_usd",
          300,
          400,
        ]);
        assert.deepEqual(yield* refusedFor(spareExtra, FAKE_READER_KEY), [
          "not_manager",
          null,
          null,
        ]);
        gateway.canSaveChanges = false;
        assert.deepEqual(yield* refusedFor(spareExtra), ["not_ready", null, null]);
        gateway.fault = { _tag: "Down" };
        assert.equal(yield* refusedFor(spareExtra), "unreachable");
      }),
    ),
  );
});
