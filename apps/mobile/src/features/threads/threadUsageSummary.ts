import { plural, part as gtPart } from "gt-react-native";
import type { ThreadUsage, ThreadUsageScope } from "@t3tools/contracts";
import { formatCompactUsd, formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ThreadUsageSummary {
  readonly line: string;
  readonly threads: number;
  readonly priced: boolean;
}

function totalTokens(scope: ThreadUsageScope): number {
  const { totals } = scope;
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

function formatActiveDuration(ms: number, resolve: MessageResolver): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : formatDuration(ms, resolve);
}

/** Formats thread or lineage usage into one compact footer line, or null when unmeasured. */
export function formatThreadUsageSummary(
  usage: ThreadUsage | null | undefined,
  resolve: MessageResolver = m,
): ThreadUsageSummary | null {
  if (!usage || usage.lineage.providerTurns === 0) return null;
  const scope = usage.lineage.threads > 1 ? usage.lineage : usage.thread;
  if (scope.providerTurns === 0) return null;

  const measured = scope.providerTurns - scope.unmeasuredTurns;
  const priced = usage.pricing.status !== "unavailable" && measured > scope.unpricedTurns;
  const partialCost = priced && (scope.unpricedTurns > 0 || scope.unmeasuredTurns > 0);
  const cost = priced
    ? `${formatCompactUsd(scope.costUsd)}${partialCost ? "+" : ""}`
    : resolve(msg({ context: "thread cost unavailable" })`Unpriced`);
  const tokens = formatTokens(totalTokens(scope));
  const turns = resolve(
    msg`${plural({ count: scope.providerTurns }, { one: gtPart`${{ turns: formatCount(scope.providerTurns) }} turn`, other: gtPart`${{ turns: formatCount(scope.providerTurns) }} turns` })}`,
  );
  const active = formatActiveDuration(scope.activeMs, resolve);

  return {
    line: `${cost} · ${tokens} · ${turns} · ${active}`,
    threads: scope.threads,
    priced,
  };
}
