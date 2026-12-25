import type { ModelSelection, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import type { GatewayAccess } from "@t3tools/provider-core/server/driver";
import {
  antigravityWindowLimitsModel,
  exhaustedUsageWindow,
  planUsageWindows,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { GatewayBudgetsOn } from "../gatewayBudget/GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "../gatewayBudget/GatewayBudgetClient.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

interface Pool {
  readonly id: string;
  readonly name: string;
  readonly models?: RegExp;
  readonly period: "week" | "month";
  readonly leftPercent: number | null;
  readonly logins: number;
  readonly read: number;
  readonly resetsAt: number | null;
  readonly usedUpUntil: number | null;
}

const READING_HOLDS_MS = 60 * 60_000;
const GATEWAY_WAIT = "2 seconds";
const GATEWAY_ANSWER_HOLDS = "1 minute";

const gatewayPools = new Map([
  ["claude", { name: "Claude", models: /^claude\b/iu }],
  ["codex", { name: "GPT", models: /^(?:gpt|codex|o\d)/iu }],
  ["antigravity", { name: "Gemini", models: /^gemini\b/iu }],
]);

const instanceName = ({ displayName, driver }: ServerProvider) => displayName ?? driver;

function poolsAt(gateway: string, { providers }: GatewayBudgetsOn): ReadonlyArray<Pool> {
  return providers
    .filter(({ week }) => week?.logins !== 0)
    .map(({ provider, week }) => ({
      id: `${gateway}\0${provider}`,
      period: "week",
      ...(gatewayPools.get(provider) ?? { name: provider, models: /(?!)/u }),
      leftPercent: week?.left_percent ?? null,
      logins: week?.logins ?? 1,
      read: week?.read ?? 0,
      resetsAt: week?.next_reset_at?.epochMilliseconds ?? null,
      usedUpUntil: week?.used_up_until?.epochMilliseconds ?? null,
    }));
}

function ownPool(provider: ServerProvider, now: number): Pool {
  const { instanceId, driver, usageLimits } = provider;
  const isCurrent = now - Date.parse(usageLimits?.checkedAt ?? "") < READING_HOLDS_MS;
  const windows = isCurrent ? planUsageWindows(driver, usageLimits?.windows ?? []) : [];
  const fullest = windows
    .filter(
      (window) =>
        (window.kind === "weekly" || window.kind === "monthly") &&
        window.modelIds === undefined &&
        window.providerIds === undefined &&
        windowLimitsModel(window, null) &&
        (driver !== "antigravity" || antigravityWindowLimitsModel(window, "gemini")) &&
        !(Date.parse(window.resetsAt ?? "") <= now),
    )
    .toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
  const full = isCurrent ? exhaustedUsageWindow(provider, now, null) : undefined;
  return {
    id: `instance:\0${instanceId}`,
    name: instanceName(provider),
    period: fullest?.kind === "monthly" ? "month" : "week",
    leftPercent: fullest ? 100 - fullest.usedPercent : null,
    logins: 1,
    read: fullest ? 1 : 0,
    resetsAt: Date.parse(fullest?.resetsAt ?? "") || null,
    usedUpUntil: Date.parse(full?.resetsAt ?? "") || null,
  };
}

function utc(at: number) {
  const [weekday, date] = DateTime.toDateUtc(DateTime.makeUnsafe(at)).toUTCString().split(", ");
  const [day, month, , clock] = date!.split(" ");
  return `${weekday} ${day} ${month} ${clock!.slice(0, 5)} UTC`;
}

function lineOf(pool: Pool, now: number) {
  const { name, period, leftPercent, logins, read, resetsAt, usedUpUntil } = pool;
  if (usedUpUntil !== null && usedUpUntil > now)
    return `${name}: used up until ${utc(usedUpUntil)}.`;
  if (leftPercent === null) return `${name}: how much is left isn't known.`;
  const left = leftPercent > 0 && leftPercent < 1 ? "less than 1%" : `${Math.round(leftPercent)}%`;
  const over =
    logins === 1
      ? ""
      : read < logins
        ? ` over the ${read} of ${logins} logins that could be read`
        : ` over ${logins} logins`;
  const reset =
    resetsAt === null ? "" : ` ${logins === 1 ? "Resets" : "Next reset"} ${utc(resetsAt)}.`;
  return `${name}: ${left} of the ${period} left${over}.${reset}`;
}

/** What the logins behind a provider's models have left, a line for each pool, for agents to read. */
export class UsageLeft extends Context.Reference<{
  readonly ofInstances: (
    providers: ReadonlyArray<ServerProvider>,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly ofModel: (
    provider: ServerProvider | undefined,
    selection: Pick<ModelSelection, "model">,
  ) => Effect.Effect<string | undefined>;
}>("t3/usage/UsageLeft", {
  defaultValue: () => ({
    ofInstances: () => Effect.succeed([]),
    ofModel: () => Effect.undefined,
  }),
}) {}

const make = Effect.gen(function* () {
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const client = yield* GatewayBudgetClient.GatewayBudgetClient;
  const answers = yield* Cache.make({
    capacity: 32,
    timeToLive: GATEWAY_ANSWER_HOLDS,
    lookup: (gateway: GatewayAccess) => client.status(gateway),
  });

  const accessOf = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const instance = yield* instances.getInstance(instanceId);
    return yield* instance?.gatewayAccess ?? Effect.undefined;
  });

  const poolsOf = Effect.fnUntraced(function* (provider: ServerProvider, now: number) {
    const access = yield* accessOf(provider.instanceId);
    const status = access
      ? yield* Cache.get(answers, access).pipe(
          Effect.timeoutOption(GATEWAY_WAIT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    return access && status?.enabled
      ? poolsAt(
          Option.getOrElse(GatewayBudgetClient.gatewayBudgetsUrl(access.url), () => access.url),
          status,
        )
      : [ownPool(provider, now)];
  });

  return UsageLeft.of({
    ofInstances: Effect.fn("UsageLeft.ofInstances")(function* (providers) {
      const now = yield* Clock.currentTimeMillis;
      const pools = yield* Effect.forEach(providers, (provider) => poolsOf(provider, now), {
        concurrency: "unbounded",
      });
      const distinct = new Map(pools.flat().map((pool) => [pool.id, pool]));
      return [...distinct.values()].map((pool) => lineOf(pool, now));
    }),
    ofModel: Effect.fn("UsageLeft.ofModel")(function* (provider, { model }) {
      if (!provider) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const listed = provider.models.find(
        ({ slug, aliases }) => slug === model || aliases?.includes(model),
      );
      const label = listed?.name ?? model;
      const pool = (yield* poolsOf(provider, now)).find(
        ({ models }) => models?.test(label) ?? true,
      );
      return pool && lineOf(pool, now);
    }),
  });
});

export const layer = Layer.effect(UsageLeft, make);
