import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import * as GatewayBudgetClient from "../gatewayBudget/GatewayBudgetClient.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as UsageLeft from "./UsageLeft.ts";

const NOW = "2026-12-26T12:00:00.000Z";

const claudeWeek = {
  left_percent: 41.4,
  logins: 3,
  read: 3,
  next_reset_at: "2026-12-30T08:00:00Z",
  used_up_until: null,
};
const codexWeek = {
  left_percent: 0,
  logins: 1,
  read: 1,
  next_reset_at: "2026-12-28T06:30:00Z",
  used_up_until: "2026-12-28T06:30:00Z",
};
const geminiWeek = {
  left_percent: 76.6,
  logins: 1,
  read: 1,
  next_reset_at: "2026-12-29T02:15:00Z",
  used_up_until: null,
};

const provider = (
  id: string,
  driver: string,
  displayName: string,
  more: Partial<ServerProvider> = {},
) =>
  ({
    instanceId: ProviderInstanceId.make(id),
    driver,
    displayName,
    models: [],
    ...more,
  }) as unknown as ServerProvider;

const claude = provider("claude", "claudeAgent", "Claude", {
  models: [
    { slug: "claude-opus", name: "Claude Opus" },
    { slug: "claude-dd-los-tpg", name: "GPT Sol", aliases: ["sol"] },
  ] as unknown as ServerProvider["models"],
});
const codex = provider("codex", "codex", "Codex");
const ownLogin = (usageLimits: Partial<NonNullable<ServerProvider["usageLimits"]>>) =>
  provider("own", "codex", "Codex (private)", {
    usageLimits: { checkedAt: NOW, windows: [], ...usageLimits },
  });

const usageLeftAt = (weeks: Readonly<Record<string, Schema.Json | undefined>>) => {
  const gateway = makeFakeBudgetGateway();
  gateway.budgets = {
    ...fakeBudgets,
    providers: Object.entries(weeks).map(([name, week]) => ({
      provider: name,
      ...(week !== undefined && { week }),
    })),
  };
  const gatewayAccess = Effect.succeed({
    url: `${FAKE_GATEWAY_URL}/v1`,
    key: Redacted.make(FAKE_READER_KEY),
  });
  const layer = UsageLeft.layer.pipe(
    Layer.provide(GatewayBudgetClient.layer),
    Layer.provide(gateway.layer),
    Layer.provide(
      Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
          ...empty,
          getInstance: (id: ProviderInstanceId) =>
            Effect.succeed({ ...(id !== "own" && { gatewayAccess }) } as ProviderInstance),
        })),
      ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
    ),
  );
  const asked = <A, E, R>(ask: Effect.Effect<A, E, R>) =>
    TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(NOW))).pipe(
      Effect.andThen(ask),
      Effect.provide(layer),
    );
  return { gateway, asked };
};

it.effect("each group of logins behind a gateway is a line, once for all who use it", () => {
  const { gateway, asked } = usageLeftAt({
    antigravity: geminiWeek,
    claude: claudeWeek,
    codex: codexWeek,
  });
  return asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const claudeLine =
        "Claude: 41% of the week left over 3 logins. Next reset Wed 30 Dec 08:00 UTC.";
      const gptLine = "GPT: used up until Mon 28 Dec 06:30 UTC.";
      const geminiLine = "Gemini: 77% of the week left. Resets Tue 29 Dec 02:15 UTC.";
      assert.deepEqual(yield* left.ofInstances([claude, codex]), [geminiLine, claudeLine, gptLine]);
      assert.equal(yield* left.ofModel(claude, { model: "claude-opus" }), claudeLine);
      assert.equal(yield* left.ofModel(claude, { model: "sol" }), gptLine);
      assert.equal(yield* left.ofModel(codex, { model: "gemini-4-neon" }), geminiLine);
      assert.isUndefined(yield* left.ofModel(codex, { model: "nano-banana" }));
      assert.lengthOf(gateway.requests, 1);
      yield* TestClock.adjust("61 seconds");
      yield* left.ofModel(codex, { model: "gpt-6-astra" });
      assert.lengthOf(gateway.requests, 2);
    }),
  );
});

it.effect("what nobody could read is never a number", () => {
  const { asked } = usageLeftAt({
    antigravity: undefined,
    claude: { ...claudeWeek, left_percent: 40, read: 2, next_reset_at: null },
    codex: { ...codexWeek, left_percent: null, read: 0, used_up_until: null },
    other: { ...codexWeek, logins: 0, read: 0, used_up_until: null },
  });
  return asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      assert.deepEqual(yield* left.ofInstances([codex]), [
        "Gemini: how much is left isn't known.",
        "Claude: 40% of the week left over the 2 of 3 logins that could be read.",
        "GPT: how much is left isn't known.",
        "other: no login can be used now.",
      ]);
    }),
  );
});

it.effect("a gateway that gives no answer holds nobody up", () => {
  const { gateway, asked } = usageLeftAt({ claude: claudeWeek });
  return asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      gateway.fault = { _tag: "Hangs" };
      const waiting = yield* left.ofModel(codex, { model: "gpt-6" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Fiber.join(waiting), "Codex: how much is left isn't known.");
      gateway.fault = { _tag: "Down" };
      assert.deepEqual(yield* left.ofInstances([claude]), [
        "Claude: how much is left isn't known.",
      ]);
    }),
  );
});

const fiveHours = (usedPercent: number) => ({
  id: "primary",
  kind: "session" as const,
  label: "5h",
  usedPercent,
  resetsAt: "2026-12-26T14:00:00.000Z",
});
const week = {
  id: "secondary",
  kind: "weekly" as const,
  label: "Weekly",
  usedPercent: 37,
  resetsAt: "2026-12-30T09:30:00.000Z",
};

it.effect.each([
  [
    "its week",
    { windows: [fiveHours(90), week] },
    "63% of the week left. Resets Wed 30 Dec 09:30 UTC.",
  ],
  ["a full five hours", { windows: [fiveHours(100), week] }, "used up until Sat 26 Dec 14:00 UTC."],
  [
    "a reading of two hours ago",
    { windows: [fiveHours(100), week], checkedAt: "2026-12-26T10:00:00.000Z" },
    "how much is left isn't known.",
  ],
  ["no reading", { windows: [] }, "how much is left isn't known."],
] as const)("a login of the machine's own shows %s", ([, usageLimits, line]) =>
  usageLeftAt({}).asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const own = ownLogin(usageLimits);
      assert.deepEqual(yield* left.ofInstances([own]), [`Codex (private): ${line}`]);
      assert.equal(yield* left.ofModel(own, { model: "any" }), `Codex (private): ${line}`);
    }),
  ),
);
