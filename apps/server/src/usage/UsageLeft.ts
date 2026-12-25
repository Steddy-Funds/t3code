import type {
  ModelSelection,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { GatewayAccess } from "@t3tools/provider-core/server/driver";
import { usageReports } from "@t3tools/provider-core/server/usageLimits";
import { antigravityWindowLimitsModel, exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { GatewayBudgetsOn } from "../gatewayBudget/GatewayBudgetApi.ts";
import * as GatewayBudgetClient from "../gatewayBudget/GatewayBudgetClient.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";

interface Pool {
  readonly source: string;
  readonly name: string;
  readonly part?: string;
  readonly period: "week" | "month";
  readonly leftPercent: number | null;
  readonly logins: number;
  readonly read: number;
  readonly resetsAt: number | null;
  readonly usedUp: { readonly until: number | null } | null;
}

const READING_HOLDS_MS = 60 * 60_000;
const GATEWAY_WAIT = "2 seconds";
const GATEWAY_ANSWER_HOLDS = "1 minute";
const GATEWAY_SILENCE_HOLDS = "15 seconds";
const NAMED_MODELS = 6;
const MODEL_VARIANT = /(?:\[[^\]]*\]|\([^)]*\))$/u;

const gatewayPools = new Map([
  ["claude", { name: "Claude", models: /^(?:claude|opus|sonnet|haiku|fable)\b/iu }],
  ["codex", { name: "GPT", models: /^(?:gpt|codex|o\d)/iu }],
  ["antigravity", { name: "Gemini", models: /^gemini\b/iu }],
]);

const list = new Intl.ListFormat("en", { type: "conjunction" });

const instanceName = ({ displayName, driver }: ServerProvider) => displayName ?? driver;

function poolsAt(
  gateway: string,
  { providers }: GatewayBudgetsOn,
): ReadonlyArray<Pool & { readonly models: RegExp }> {
  return providers
    .filter(({ week }) => week?.logins !== 0)
    .map(({ provider, week }) => ({
      source: `${gateway}\0${provider}`,
      period: "week",
      ...(gatewayPools.get(provider) ?? { name: provider, models: /(?!)/u }),
      leftPercent: week?.left_percent ?? null,
      logins: week?.logins ?? 1,
      read: week?.read ?? 0,
      resetsAt: week?.next_reset_at?.epochMilliseconds ?? null,
      usedUp: week?.used_up_until ? { until: week.used_up_until.epochMilliseconds } : null,
    }));
}

function windowsFor(provider: ServerProvider, now: number, model: string | null) {
  const current = new Map(
    usageReports(provider)
      .filter(
        ({ usageLimits }) => now - Date.parse(usageLimits?.checkedAt ?? "") < READING_HOLDS_MS,
      )
      .flatMap(({ usageLimits }) => usageLimits?.windows ?? [])
      .map((window) => [window.id, window]),
  );
  return [...current.values()].filter(
    (window) => provider.driver !== "antigravity" || antigravityWindowLimitsModel(window, model),
  );
}

const isMeteredAsAWhole = ({ driver }: ServerProvider, windows: ReadonlyArray<{ id: string }>) =>
  driver === "cursor" &&
  !["apiPercentUsed", "autoPercentUsed"].every((pool) => windows.some(({ id }) => id === pool));

function stoppingWindows(
  provider: ServerProvider,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
  model: string | null,
): ReadonlyArray<ServerProviderUsageWindow> {
  const usageLimits = { checkedAt: "", ...provider.usageLimits, windows };
  const stopping = exhaustedUsageWindow(
    { ...provider, usageLimits },
    now,
    isMeteredAsAWhole(provider, windows) ? null : model,
  );
  if (!stopping) return [];
  const others = windows.map((window) =>
    window === stopping ? { ...window, usedPercent: 0 } : window,
  );
  return [stopping, ...stoppingWindows(provider, others, now, model)];
}

function longWindow(
  provider: ServerProvider,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  now: number,
  model: string | null,
) {
  const long = windows.filter(({ kind }) => kind === "weekly" || kind === "monthly");
  const levels = new Set(long.map(({ usedPercent }) => usedPercent));
  for (const usedPercent of [...levels].toSorted((a, b) => b - a)) {
    const asIfFull = windows.map((window) => ({
      ...window,
      usedPercent: long.includes(window) && window.usedPercent >= usedPercent ? 100 : 0,
    }));
    const [stopping] = stoppingWindows(provider, asIfFull, now, model);
    if (stopping) return { ...stopping, usedPercent };
  }
  return undefined;
}

function ownPool(provider: ServerProvider, now: number, model: string | null): Pool {
  const windows = windowsFor(provider, now, model);
  const full = stoppingWindows(provider, windows, now, model);
  const ends = full.map(({ resetsAt }) => Date.parse(resetsAt ?? ""));
  const long = longWindow(provider, windows, now, model);
  return {
    source: `instance:\0${provider.instanceId}`,
    name: instanceName(provider),
    period: long?.kind === "monthly" ? "month" : "week",
    leftPercent: long ? 100 - long.usedPercent : null,
    logins: 1,
    read: long ? 1 : 0,
    resetsAt: Date.parse(long?.resetsAt ?? "") || null,
    usedUp: full.length > 0 ? { until: ends.some(Number.isNaN) ? null : Math.max(...ends) } : null,
  };
}

function namedModels(slugs: ReadonlyArray<string>) {
  const named = slugs.slice(0, NAMED_MODELS);
  return list.format([
    ...named,
    ...(slugs.length > named.length ? [`${slugs.length - named.length} more`] : []),
  ]);
}

function ownPools(provider: ServerProvider, now: number): ReadonlyArray<Pool> {
  const pools = provider.models.map(({ slug }) => ({ slug, pool: ownPool(provider, now, slug) }));
  const groups = [...Map.groupBy(pools, ({ pool }) => lineOf(pool, now)).values()].toSorted(
    (a, b) => a.length - b.length,
  );
  const [only] = groups;
  if (groups.length < 2) return [only?.[0]?.pool ?? ownPool(provider, now, null)];
  return groups.map((group, index) => ({
    ...group[0]!.pool,
    part: index < groups.length - 1 ? namedModels(group.map(({ slug }) => slug)) : "other models",
  }));
}

function listedModel({ models }: ServerProvider, model: string) {
  const base = model.replace(MODEL_VARIANT, "");
  const listed = models.find(
    ({ slug, aliases }) => slug === model || slug === base || aliases?.includes(base),
  );
  const name = listed?.name ?? base;
  return { slug: listed?.slug ?? model, plainName: name.slice(name.lastIndexOf("/") + 1) };
}

function utc(at: number) {
  const [weekday, date] = DateTime.toDateUtc(DateTime.makeUnsafe(at)).toUTCString().split(", ");
  const [day, month, , clock] = date!.split(" ");
  return `${weekday} ${day} ${month} ${clock!.slice(0, 5)} UTC`;
}

function lineOf(pool: Pool, now: number) {
  const { period, leftPercent, logins, read, resetsAt, usedUp } = pool;
  const name = pool.part ? `${pool.name}, ${pool.part}` : pool.name;
  if (usedUp?.until === null) return `${name}: used up.`;
  if (usedUp && usedUp.until > now) return `${name}: used up until ${utc(usedUp.until)}.`;
  const isFromBeforeReset = resetsAt !== null && resetsAt <= now;
  if (leftPercent === null || read === 0 || isFromBeforeReset)
    return `${name}: how much is left isn't known.`;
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
  const answers = yield* Cache.makeWith(
    (gateway: GatewayAccess) => client.status(gateway).pipe(Effect.timeout(GATEWAY_WAIT)),
    {
      capacity: 32,
      timeToLive: (answer) =>
        Exit.isSuccess(answer) ? GATEWAY_ANSWER_HOLDS : GATEWAY_SILENCE_HOLDS,
    },
  );

  const gatewayOf = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const instance = yield* instances.getInstance(instanceId);
    const access = yield* instance?.gatewayAccess ?? Effect.undefined;
    const url = Option.getOrUndefined(GatewayBudgetClient.gatewayBudgetsUrl(access?.url ?? ""));
    return access && url ? { url, key: access.key } : undefined;
  });

  const gatewayPoolsOf = Effect.fnUntraced(function* ({ instanceId }: ServerProvider) {
    const gateway = yield* gatewayOf(instanceId);
    if (!gateway) return undefined;
    const status = yield* Cache.get(answers, gateway).pipe(Effect.orElseSucceed(() => undefined));
    return status?.enabled ? poolsAt(gateway.url, status) : undefined;
  });

  return UsageLeft.of({
    ofInstances: Effect.fn("UsageLeft.ofInstances")(function* (providers) {
      const now = yield* Clock.currentTimeMillis;
      const used = yield* Effect.forEach(
        providers,
        (provider) =>
          Effect.map(gatewayPoolsOf(provider), (pools) =>
            (pools ?? ownPools(provider, now)).map((pool) => ({
              pool,
              instanceId: provider.instanceId,
            })),
          ),
        { concurrency: "unbounded" },
      );
      const uses = [
        ...Map.groupBy(used.flat(), ({ pool }) => `${pool.source}\0${pool.part}`).values(),
      ];
      return uses.map((users) => {
        const { pool } = users[0]!;
        const isAlone = uses.every(
          ([other]) => other!.pool.name !== pool.name || other!.pool.source === pool.source,
        );
        const ids = users.map(({ instanceId }) => instanceId).join(", ");
        return lineOf(isAlone ? pool : { ...pool, name: `${pool.name} (${ids})` }, now);
      });
    }),
    ofModel: Effect.fn("UsageLeft.ofModel")(function* (provider, { model }) {
      if (!provider) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const pools = yield* gatewayPoolsOf(provider);
      const { slug, plainName } = listedModel(provider, model);
      const pool = pools
        ? pools.find(({ models }) => models.test(plainName))
        : ownPool(provider, now, slug);
      return pool && lineOf(pool, now);
    }),
  });
});

export const layer = Layer.effect(UsageLeft, make);
