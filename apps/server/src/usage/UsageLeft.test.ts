import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { applyUsageLimitsUpdate, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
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
    { slug: "claude-haiku", name: "Haiku" },
    { slug: "claude-dd-los-tpg", name: "GPT Sol", aliases: ["sol"] },
    { slug: "claude-dd-ana-nab", name: "Banana" },
  ] as unknown as ServerProvider["models"],
});
const codex = provider("codex", "codex", "Codex");
const ownLogin = (
  usageLimits: Partial<NonNullable<ServerProvider["usageLimits"]>>,
  driver = "codex",
  models: ReadonlyArray<string> = [],
) =>
  provider("own", driver, "Private", {
    usageLimits: { checkedAt: NOW, windows: [], ...usageLimits },
    models: models.map((slug) => ({
      slug,
      name: slug,
      ...(slug === "gemini-4-carbon" && { aliases: ["antigravity-default"] }),
    })) as unknown as ServerProvider["models"],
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
  const accessOf = (id: ProviderInstanceId) =>
    Effect.sync(() => ({
      url: id === "codex" ? `${FAKE_GATEWAY_URL}/v1` : FAKE_GATEWAY_URL,
      key: Redacted.make(FAKE_READER_KEY),
    }));
  const layer = UsageLeft.layer.pipe(
    Layer.provide(GatewayBudgetClient.layer),
    Layer.provide(gateway.layer),
    Layer.provide(
      Layer.effect(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
        Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) => ({
          ...empty,
          getInstance: (id: ProviderInstanceId) =>
            Effect.succeed({
              ...(id !== "own" && { gatewayAccess: accessOf(id) }),
            } as ProviderInstance),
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
      assert.equal(yield* left.ofModel(claude, { model: "claude-haiku" }), claudeLine);
      assert.equal(yield* left.ofModel(claude, { model: "sol" }), gptLine);
      assert.equal(yield* left.ofModel(claude, { model: "claude-dd-los-tpg[1m]" }), gptLine);
      assert.isUndefined(yield* left.ofModel(claude, { model: "claude-dd-ana-nab" }));
      assert.equal(yield* left.ofModel(codex, { model: "gemini-4-neon" }), geminiLine);
      assert.equal(yield* left.ofModel(codex, { model: "ag/gemini-4-neon(high)" }), geminiLine);
      assert.isUndefined(yield* left.ofModel(codex, { model: "nano-banana" }));
      assert.lengthOf(gateway.requests, 1);
      yield* TestClock.adjust("61 seconds");
      yield* left.ofModel(codex, { model: "gpt-6-astra" });
      assert.lengthOf(gateway.requests, 2);
    }),
  );
});

it.effect("a level from before a reset is no longer a number", () => {
  const soon = "2026-12-26T12:00:30Z";
  const { asked } = usageLeftAt({
    claude: { ...claudeWeek, next_reset_at: soon },
    codex: { ...codexWeek, next_reset_at: soon, used_up_until: soon },
  });
  return asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      yield* left.ofInstances([codex]);
      yield* TestClock.adjust("40 seconds");
      assert.deepEqual(yield* left.ofInstances([codex]), [
        "Claude: how much is left isn't known.",
        "GPT: how much is left isn't known.",
      ]);
    }),
  );
});

it.effect("what nobody could read is no number, and no logins are no line", () => {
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
      ]);
    }),
  );
});

it.effect("a gateway that gives no answer holds one start up for two seconds at most", () => {
  const { gateway, asked } = usageLeftAt({ claude: claudeWeek });
  return asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      gateway.fault = { _tag: "Hangs" };
      const waiting = yield* left.ofModel(codex, { model: "gpt-6" }).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Fiber.join(waiting), "Codex: how much is left isn't known.");
      assert.deepEqual(yield* left.ofInstances([claude]), [
        "Claude: how much is left isn't known.",
      ]);
      assert.lengthOf(gateway.requests, 1);
      gateway.fault = null;
      yield* TestClock.adjust("16 seconds");
      assert.deepEqual(yield* left.ofInstances([claude]), [
        "Claude: 41% of the week left over 3 logins. Next reset Wed 30 Dec 08:00 UTC.",
      ]);
    }),
  );
});

const window = (
  id: string,
  kind: "session" | "weekly" | "monthly",
  usedPercent: number,
  resetsAt?: string,
) => ({ id, kind, label: id, usedPercent, ...(resetsAt && { resetsAt }) });
const SOON = "2026-12-26T14:00:00.000Z";
const LATER = "2026-12-30T09:30:00.000Z";
const week = window("secondary", "weekly", 37, LATER);

it.effect.each([
  [
    "its week",
    "codex",
    { windows: [window("primary", "session", 90, SOON), week] },
    "63% of the week left. Resets Wed 30 Dec 09:30 UTC.",
  ],
  [
    "a full five hours",
    "codex",
    { windows: [window("primary", "session", 100, SOON), week] },
    "used up until Sat 26 Dec 14:00 UTC.",
  ],
  [
    "a full five hours without an end",
    "codex",
    { windows: [window("primary", "session", 100), week] },
    "used up.",
  ],
  [
    "the later end of two full windows",
    "codex",
    {
      windows: [window("primary", "session", 100, SOON), window("secondary", "weekly", 100, LATER)],
    },
    "used up until Wed 30 Dec 09:30 UTC.",
  ],
  [
    "a reading of two hours ago",
    "codex",
    {
      windows: [window("primary", "session", 100, SOON), week],
      checkedAt: "2026-12-26T10:00:00.000Z",
    },
    "how much is left isn't known.",
  ],
  ["no reading", "codex", { windows: [] }, "how much is left isn't known."],
  [
    "its week, not the spent cap on extra usage",
    "claudeAgent",
    {
      windows: [
        window("five_hour", "session", 18, SOON),
        window("seven_day", "weekly", 4, LATER),
        window("monthly_spend", "monthly", 100),
      ],
    },
    "96% of the week left. Resets Wed 30 Dec 09:30 UTC.",
  ],
] as const)("a login of the machine's own shows %s", ([, driver, usageLimits, line]) =>
  usageLeftAt({}).asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const own = ownLogin(usageLimits, driver);
      assert.deepEqual(yield* left.ofInstances([own]), [`Private: ${line}`]);
      assert.equal(yield* left.ofModel(own, { model: "any" }), `Private: ${line}`);
    }),
  ),
);

it.effect("a level that was not read again is old, whatever else was", () =>
  usageLeftAt({}).asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const usageLimits = applyUsageLimitsUpdate({
        previous: makeUsageLimits({ checkedAt: "2026-12-26T10:00:00.000Z", windows: [week] }),
        update: { windows: [window("primary", "session", 20, SOON)] },
        checkedAt: NOW,
      });
      assert.deepEqual(yield* left.ofInstances([ownLogin(usageLimits!)]), [
        "Private: how much is left isn't known.",
      ]);
    }),
  ),
);

it.effect.each([
  [
    "antigravity",
    [
      window("gemini-weekly", "weekly", 10, LATER),
      window("3p-weekly", "weekly", 100, "2026-12-28T06:30:00.000Z"),
    ],
    {
      "gemini-4-neon": "Private: 90% of the week left. Resets Wed 30 Dec 09:30 UTC.",
      "gemini-4-carbon": "Private: how much is left isn't known.",
      "claude-opus-5-6": "Private: used up until Mon 28 Dec 06:30 UTC.",
      "gpt-6-luna": "Private: used up until Mon 28 Dec 06:30 UTC.",
      "gemini-4-hydrogen": "Private: 90% of the week left. Resets Wed 30 Dec 09:30 UTC.",
      "gemini-3.8-flash": "Private: 90% of the week left. Resets Wed 30 Dec 09:30 UTC.",
    },
    [
      "Private, gemini-4-carbon: how much is left isn't known.",
      "Private, claude-opus-5-6 and gpt-6-luna: used up until Mon 28 Dec 06:30 UTC.",
      "Private, other models: 90% of the week left. Resets Wed 30 Dec 09:30 UTC.",
    ],
  ],
  [
    "claudeAgent",
    [window("seven_day", "weekly", 30, LATER), window("seven_day_opus", "weekly", 100, LATER)],
    {
      "claude-opus-5-6": "Private: used up until Wed 30 Dec 09:30 UTC.",
      "claude-sonnet-5-6": "Private: 70% of the week left. Resets Wed 30 Dec 09:30 UTC.",
      "claude-haiku-5-5": "Private: 70% of the week left. Resets Wed 30 Dec 09:30 UTC.",
    },
    [
      "Private, claude-opus-5-6: used up until Wed 30 Dec 09:30 UTC.",
      "Private, other models: 70% of the week left. Resets Wed 30 Dec 09:30 UTC.",
    ],
  ],
  [
    "cursor",
    [window("apiPercentUsed", "monthly", 100), window("autoPercentUsed", "monthly", 5)],
    {
      auto: "Private: 95% of the month left.",
      "claude-opus-5-6": "Private: used up.",
      "gpt-6-luna": "Private: used up.",
    },
    ["Private, auto: 95% of the month left.", "Private, other models: used up."],
  ],
  [
    "cursor",
    [window("totalPercentUsed", "monthly", 100, LATER)],
    {
      auto: "Private: used up until Wed 30 Dec 09:30 UTC.",
      "claude-opus-5-6": "Private: used up until Wed 30 Dec 09:30 UTC.",
    },
    ["Private: used up until Wed 30 Dec 09:30 UTC."],
  ],
  [
    "opencode",
    [window("go_weekly", "weekly", 100, LATER)],
    {
      "opencode-go/a": "Private: used up until Wed 30 Dec 09:30 UTC.",
      "openai/gpt-6": "Private: how much is left isn't known.",
      "openai/gpt-5": "Private: how much is left isn't known.",
    },
    [
      "Private, opencode-go/a: used up until Wed 30 Dec 09:30 UTC.",
      "Private, other models: how much is left isn't known.",
    ],
  ],
] as const)("%s's models are told apart where they have limits of their own", (row) => {
  const [driver, windows, byModel, listed] = row;
  return usageLeftAt({}).asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const own = ownLogin({ windows }, driver, Object.keys(byModel));
      const starts = Object.fromEntries(
        yield* Effect.forEach(Object.keys(byModel), (model) =>
          Effect.map(left.ofModel(own, { model }), (line) => [model, line] as const),
        ),
      );
      assert.deepEqual(starts, byModel);
      assert.deepEqual(yield* left.ofInstances([own]), [...listed]);
    }),
  );
});

it.effect("Antigravity's default model hears about the quota of the model it stands for", () =>
  usageLeftAt({}).asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const windows = [
        window("gemini-weekly", "weekly", 100, LATER),
        window("gemini-carbon-weekly", "weekly", 10, LATER),
      ];
      const own = ownLogin({ windows }, "antigravity", ["gemini-4-carbon"]);
      assert.equal(
        yield* left.ofModel(own, { model: "antigravity-default" }),
        "Private: 90% of the week left. Resets Wed 30 Dec 09:30 UTC.",
      );
    }),
  ),
);

it.effect("two groups of one name say which instances use them", () =>
  usageLeftAt({ claude: claudeWeek }).asked(
    Effect.gen(function* () {
      const left = yield* UsageLeft.UsageLeft;
      const own = { ...ownLogin({ windows: [week] }), displayName: "Claude" };
      assert.deepEqual(yield* left.ofInstances([claude, codex, own]), [
        "Claude (claude, codex): 41% of the week left over 3 logins. Next reset Wed 30 Dec 08:00 UTC.",
        "Claude (own): 63% of the week left. Resets Wed 30 Dec 09:30 UTC.",
      ]);
    }),
  ),
);
