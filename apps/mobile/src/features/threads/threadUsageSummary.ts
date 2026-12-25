import { plural, part as gtPart } from "gt-react-native";
import type { ThreadUsage, ThreadUsageScope } from "@t3tools/contracts";
import { formatCompactUsd, formatCount, formatTokens } from "@t3tools/shared/usageFormat";
import {
  isThreadUsagePriced,
  threadUsageAppRows,
  threadUsageGaps,
} from "@t3tools/shared/threadUsageCopy";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface ThreadUsageSummary {
  /** The figures, a line for each kind of app call, then one for each thing the cost leaves out. */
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

const costGaps = (scope: ThreadUsageScope, usage: ThreadUsage) =>
  threadUsageGaps(scope, scope === usage.tree ? usage.uncounted : []);

function formatScopeCost(scope: ThreadUsageScope, usage: ThreadUsage): string | null {
  if (!isThreadUsagePriced(usage, scope)) return null;
  return `${formatCompactUsd(scope.costUsd)}${costGaps(scope, usage).length > 0 ? "+" : ""}`;
}

/** One thread's own cost: "-" when nothing it ran has a price, null before its first turn. */
export function formatThreadCost(usage: ThreadUsage | null | undefined): string | null {
  if (!usage || usage.thread.providerTurns === 0) return null;
  return formatScopeCost(usage.thread, usage) ?? "-";
}

/** One compact line for the thread and everything under it, or null when unmeasured. */
export function formatThreadUsageSummary(
  usage: ThreadUsage | null | undefined,
  resolve: MessageResolver = mSource,
): ThreadUsageSummary | null {
  // Older servers only sum the whole lineage.
  const scope = usage?.tree ?? usage?.lineage;
  if (!usage || !scope || scope.providerTurns === 0) return null;

  const price = formatScopeCost(scope, usage);
  const cost = price ?? resolve(msg({ context: "thread cost unavailable" })`Unpriced`);
  const tokens = formatTokens(totalTokens(scope));
  const turns = resolve(
    msg`${plural({ count: scope.providerTurns }, { one: gtPart`${{ turns: formatCount(scope.providerTurns) }} turn`, other: gtPart`${{ turns: formatCount(scope.providerTurns) }} turns` })}`,
  );
  const active = formatActiveDuration(scope.activeMs, resolve);

  return {
    line: [
      `${cost} · ${tokens} · ${turns} · ${active}`,
      ...threadUsageAppRows(scope).map(
        (app) => `${resolve(app.label)} · ${formatCompactUsd(app.costUsd)}`,
      ),
      ...costGaps(scope, usage).map((gap) => resolve(gap)),
    ].join("\n"),
    threads: scope.threads,
    priced: price !== null,
  };
}
