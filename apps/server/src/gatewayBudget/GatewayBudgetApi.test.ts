import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe } from "vite-plus/test";

import { fakeBudgets, fakeClaudeBudget } from "../../testkit/FakeBudgetGateway.ts";
import * as GatewayBudgetApi from "./GatewayBudgetApi.ts";

const login = {
  login: "a…@example.com",
  index: "1",
  enabled: true,
};

const decodeStatus = Schema.decodeUnknownEffect(GatewayBudgetApi.GatewayBudgetStatus);

const redeemBlockedOf = (sent: Schema.JsonObject) =>
  decodeStatus({
    ...fakeBudgets,
    providers: [{ ...fakeClaudeBudget, logins: [{ ...login, ...sent }] }],
  }).pipe(
    Effect.map((status) => (status.enabled ? status.providers[0]?.logins[0]?.redeem_blocked : "")),
  );

describe("the gateway's login", () => {
  it.effect.each([
    { said: "nothing", sent: {}, read: null },
    { said: "null", sent: { redeem_blocked: null }, read: null },
    { said: "a reason it lists", sent: { redeem_blocked: "unread" }, read: "unread" },
    { said: "a reason not known here", sent: { redeem_blocked: "on_hold" }, read: "on_hold" },
  ])("reads what blocks a redemption when the gateway says $said", ({ sent, read }) =>
    Effect.gen(function* () {
      assert.strictEqual(yield* redeemBlockedOf(sent), read);
    }),
  );
});
