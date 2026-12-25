import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  FAKE_GATEWAY_URL,
  FAKE_READER_KEY,
  fakeBudgets,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";
import * as GatewayKeyBudget from "./GatewayKeyBudget.ts";
import { limitCauseOf } from "./limitCause.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

const NOW = "2030-01-01T15:00:00Z";
const OPENS = "2030-01-01T15:39:00Z";
const access = { url: FAKE_GATEWAY_URL, key: Redacted.make(FAKE_READER_KEY) };
const answers = (status: number) => ({ _tag: "Answers", status, body: "{}" }) as const;

it.effect.each([
  ["our budget's pace", "pace", null, "keyBudget"],
  ["a hold", "hold", null, "keyBudget"],
  ["spare tokens that ran out", "spare", null, "keyBudget"],
  ["used-up logins", "empty", null, "usedUpLogins"],
  ["a reason it doesn't know", "new", null, "unknown"],
  ["no refusal", null, null, "unknown"],
  ["nothing, as it is down", "pace", { _tag: "Down" } as const, "unread"],
  ["that the key is wrong", "pace", answers(401), "unknown"],
  ["that it has no budgets", "pace", answers(404), "unknown"],
] as const)("reads a refusal's cause when the gateway says %s", ([, reason, fault, by]) =>
  Effect.suspend(() => {
    const gateway = makeFakeBudgetGateway();
    gateway.fault = fault;
    gateway.budgets = {
      ...fakeBudgets,
      now: NOW,
      keys: (fakeBudgets.keys as ReadonlyArray<Schema.JsonObject>).map((line) =>
        line.key === "swarm" && reason !== null
          ? {
              ...line,
              last_refused: [{ provider: "codex", model: "one", reason, at: NOW, retry_at: OPENS }],
            }
          : line,
      ),
    };
    return Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const { causeOf } = yield* GatewayKeyBudget.GatewayKeyBudget;
      const cause = yield* causeOf(access, ["alias", "one"], Date.parse(NOW));
      assert.equal(cause.by, by);
      if (cause.by === "keyBudget") {
        assert.equal(cause.opensAt, DateTime.makeUnsafe(OPENS).epochMilliseconds);
        assert.equal((yield* causeOf(access, ["another"], Date.parse(NOW))).by, "unknown");
      }
    }).pipe(
      Effect.provide(
        GatewayKeyBudget.layer.pipe(
          Layer.provide(GatewayBudgetClient.layer),
          Layer.provide(gateway.layer),
        ),
      ),
    );
  }),
);

it.effect.each([
  { ranOn: undefined, asks: ["own"] },
  { ranOn: "user", asks: ["user"] },
  { ranOn: "spare", asks: [] },
] as const)("asks why a run on $ranOn was refused with that key only: $asks", ({ ranOn, asks }) =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const instance = {
      gatewayAccess: Effect.succeed({ url: FAKE_GATEWAY_URL, key: Redacted.make("own") }),
      snapshot: { getSnapshot: Effect.succeed({ models: [] } as unknown as ServerProvider) },
    } as unknown as ProviderInstance;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    yield* limitCauseOf(
      { ...instances, getInstance: () => Effect.succeed(instance) },
      {
        causeOf: ({ key }) =>
          Effect.sync(() => {
            asked.push(Redacted.value(key));
            return { by: "unknown" } as const;
          }),
      },
      {
        choiceOf: (_instanceId, name) =>
          Effect.succeed(
            name === "user"
              ? { name, url: FAKE_GATEWAY_URL, key: Redacted.make("user") }
              : { name: "own" },
          ),
      },
      { providerInstanceId: ProviderInstanceId.make("codex"), model: "one", gatewayKey: ranOn },
      0,
    );
    assert.deepEqual(asked, [...asks]);
  }).pipe(Effect.provide(ProviderInstanceRegistry.layerEmpty)),
);
