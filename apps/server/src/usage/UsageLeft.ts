import type { ModelSelection, ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import type { GatewayAccess } from "@t3tools/provider-core/server/driver";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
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
  readonly id: string;
  readonly name: string;
  readonly models?: RegExp;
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
const MODEL_VARIANT = /(?:\[[^\]]*\]|\([^)]*\))$/u;

const gatewayPools = new Map([
  ["claude", { name: "Claude", models: /^(?:claude|opus|sonnet|haiku|fable)\b/iu }],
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
      usedUp: week?.used_up_until ? { until: week.used_up_until.epochMilliseconds } : null,
    }));
}

function longWindow(provider: ServerProvider, now: number, model: string | null) {
  const { usageLimits } = provider;
  if (!usageLimits) return undefined;
  const { windows } = usageLimits;
  const long = windows.filter(({ kind }) => kind === "weekly" || kind === "monthly");
  const levels = new Set(long.map(({ usedPercent }) => usedPercent));
  for (const usedPercent of [...levels].toSorted((a, b) => b - a)) {
    const asIfFull = windows.map((window) => ({
      ...window,
      usedPercent: long.includes(window) && window.usedPercent >= usedPercent ? 100 : 0,
    }));
    const stopping = exhaustedUsageWindow(
      { ...provider, usageLimits: { ...usageLimits, windows: asIfFull } },
      now,
      model,
    );
    if (stopping) return { ...stopping, usedPercent };
  }
  return undefined;
}

function ownPool(provider: ServerProvider, now: number, model: string | null): Pool {
  const { instanceId, usageLimits } = provider;
  const isCurrent = now - Date.parse(usageLimits?.checkedAt ?? "") < READING_HOLDS_MS;
  const full = isCurrent ? exhaustedUsageWindow(provider, now, model) : undefined;
  const long = isCurrent ? longWindow(provider, now, model) : undefined;
  return {
    id: `instance:\0${instanceId}`,
    name: instanceName(provider),
    period: long?.kind === "monthly" ? "month" : "week",
    leftPercent: long ? 100 - long.usedPercent : null,
    logins: 1,
    read: long ? 1 : 0,
    resetsAt: Date.parse(long?.resetsAt ?? "") || null,
    usedUp: full ? { until: Date.parse(full.resetsAt ?? "") || null } : null,
  };
}

function plainName({ models }: ServerProvider, model: string) {
  const base = model.replace(MODEL_VARIANT, "");
  const listed = models.find(
    ({ slug, aliases }) => slug === model || slug === base || aliases?.includes(base),
  );
  const name = listed?.name ?? base;
  return name.slice(name.lastIndexOf("/") + 1);
}

function utc(at: number) {
  const [weekday, date] = DateTime.toDateUtc(DateTime.makeUnsafe(at)).toUTCString().split(", ");
  const [day, month, , clock] = date!.split(" ");
  return `${weekday} ${day} ${month} ${clock!.slice(0, 5)} UTC`;
}

function lineOf(pool: Pool, now: number) {
  const { name, period, leftPercent, logins, read, resetsAt, usedUp } = pool;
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

  const poolsOf = Effect.fnUntraced(function* (
    provider: ServerProvider,
    now: number,
    model: string | null,
  ) {
    const gateway = yield* gatewayOf(provider.instanceId);
    const status = gateway
      ? yield* Cache.get(answers, gateway).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    return gateway && status?.enabled
      ? poolsAt(gateway.url, status)
      : [ownPool(provider, now, model)];
  });

  return UsageLeft.of({
    ofInstances: Effect.fn("UsageLeft.ofInstances")(function* (providers) {
      const now = yield* Clock.currentTimeMillis;
      const pools = yield* Effect.forEach(providers, (provider) => poolsOf(provider, now, null), {
        concurrency: "unbounded",
      });
      const distinct = new Map(pools.flat().map((pool) => [pool.id, pool]));
      return [...distinct.values()].map((pool) => lineOf(pool, now));
    }),
    ofModel: Effect.fn("UsageLeft.ofModel")(function* (provider, { model }) {
      if (!provider) return undefined;
      const now = yield* Clock.currentTimeMillis;
      const name = plainName(provider, model);
      const pools = yield* poolsOf(provider, now, model);
      const pool = pools.find(({ models }) => models?.test(name) ?? true);
      return pool && lineOf(pool, now);
    }),
  });
});

export const layer = Layer.effect(UsageLeft, make);
