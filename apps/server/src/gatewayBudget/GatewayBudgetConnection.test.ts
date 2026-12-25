import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, SecretProviderId, type ServerSettings } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe } from "vite-plus/test";

import {
  FAKE_GATEWAY_URL,
  FAKE_MANAGER_KEY,
  FAKE_READER_KEY,
  makeFakeBudgetGateway,
} from "../../testkit/FakeBudgetGateway.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";
import * as GatewayBudgetConnection from "./GatewayBudgetConnection.ts";

const vaultKey = {
  provider: SecretProviderId.make("vault"),
  reference: "op://Private/Gateway/key",
};
const saved = { url: FAKE_GATEWAY_URL, key: FAKE_MANAGER_KEY, managingThreadId: "thread-budget" };

const connect = (
  gatewayBudget: Pick<ServerSettings["gatewayBudget"], keyof typeof saved>,
  vaultHolds?: string,
) => {
  const gateway = makeFakeBudgetGateway();
  const invalidated: Array<unknown> = [];
  const layer = GatewayBudgetConnection.layer.pipe(
    Layer.provide(GatewayBudgetClient.layer.pipe(Layer.provide(gateway.layer))),
    Layer.provide(
      Layer.succeed(
        SecretResolver.SecretResolver,
        SecretResolver.SecretResolver.of({
          read: (references) => Effect.succeed(references.map(() => vaultHolds)),
          invalidate: (references) => Effect.sync(() => void invalidated.push(references)),
          label: (provider) => Effect.succeed(provider),
        }),
      ),
    ),
    Layer.provide(ServerSettingsModule.layerTest({ gatewayBudget })),
  );
  const service = GatewayBudgetConnection.GatewayBudgetConnection;
  return {
    gateway,
    invalidated,
    check: Effect.flatMap(service, ({ check }) => check).pipe(Effect.provide(layer)),
    current: Effect.flatMap(service, ({ current }) => current).pipe(Effect.provide(layer)),
  };
};

describe("GatewayBudgetConnection", () => {
  it.effect("asks no gateway while the address or the key is missing or unusable", () =>
    Effect.gen(function* () {
      for (const [settings, expected] of [
        [DEFAULT_SERVER_SETTINGS.gatewayBudget, "NotConfigured"],
        [{ ...saved, url: "" }, "NotConfigured"],
        [{ ...saved, key: "" }, "NotConfigured"],
        [{ ...saved, url: "gateway" }, "InvalidAddress"],
        [{ ...saved, key: vaultKey }, "KeyUnreadable"],
        [{ ...saved, key: "key\r\nX-Injected: 1" }, "KeyRejected"],
      ] as const) {
        const { gateway, check } = connect(settings);
        assert.equal((yield* check)._tag, expected);
        assert.deepEqual(gateway.requests, []);
      }
    }),
  );

  it.effect("tells a manager's key from a reader's", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* connect(saved).check, { _tag: "Accepted", role: "manager" });
      assert.deepEqual(yield* connect({ ...saved, key: FAKE_READER_KEY }).check, {
        _tag: "Accepted",
        role: "reader",
      });
    }),
  );

  it.effect("says why a gateway's budgets can't be used", () =>
    Effect.gen(function* () {
      const wrongKey = connect({ ...saved, key: "another-key" });
      assert.deepEqual(yield* wrongKey.check, { _tag: "KeyRejected" });

      const off = connect(saved);
      off.gateway.budgets = { version: 1, enabled: false };
      assert.deepEqual(yield* off.check, { _tag: "BudgetsOff" });

      for (const [fault, expected] of [
        [{ _tag: "Down" }, "Unreachable"],
        [{ _tag: "Answers", status: 404, body: "" }, "NoBudgets"],
        [{ _tag: "Answers", status: 200, body: '{"version":2}' }, "UnknownAnswer"],
        [{ _tag: "Answers", status: 200, body: "{}" }, "UnknownAnswer"],
      ] as const) {
        const { gateway, check } = connect(saved);
        gateway.fault = fault;
        assert.deepEqual(yield* check, { _tag: expected });
      }
    }),
  );

  it.effect("reads a key kept in a vault, afresh for a check", () =>
    Effect.gen(function* () {
      const vaulted = connect({ ...saved, key: vaultKey }, `${FAKE_MANAGER_KEY}\n`);
      assert.deepEqual(yield* vaulted.check, { _tag: "Accepted", role: "manager" });
      assert.deepEqual(vaulted.invalidated, [[vaultKey]]);
      yield* vaulted.current;
      assert.lengthOf(vaulted.invalidated, 1);
    }),
  );

  it.effect("names the managing thread only when one is set", () =>
    Effect.gen(function* () {
      const managing = (state: GatewayBudgetConnection.GatewayBudgetConnectionState) =>
        state._tag === "Ready" ? Option.getOrNull(state.managingThreadId) : state._tag;
      assert.equal(managing(yield* connect(saved).current), "thread-budget");
      assert.isNull(managing(yield* connect({ ...saved, managingThreadId: "" }).current));
    }),
  );
});
