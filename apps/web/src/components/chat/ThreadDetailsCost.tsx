import type { EnvironmentId, ThreadId, ThreadUsage, ThreadUsageScope } from "@t3tools/contracts";
import {
  formatCompactUsd,
  formatCount,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { part, plural, useGT } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";
import { useEffect, type ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Unmeasured } from "../nodeResources/primitives/Unmeasured";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const LARGEST_SHOWN = 3;

/** List-price cost, tokens, and activity of the thread and everything under it, on every machine. */
export function ThreadDetailsCost({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.threadUsage({ environmentId, input: { threadId } }),
  );
  const shell = useQuietThreadShell({ environmentId, threadId });
  const latestRun = shell?.latestRun;
  const completedAt = latestRun?.completedAt;
  const { refresh } = query;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refetch server totals when a run settles
  useEffect(() => {
    if (completedAt) refresh();
  }, [completedAt, refresh]);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const usage = query.data;
  // Only a thread that has run gets placeholders, so a fresh one shows no strip that then vanishes.
  if (!usage && latestRun && query.isPending) {
    return (
      <ThreadDetailsSection
        headingId="thread-details-cost-heading"
        title={gt`Cost and activity`}
        showHeading={false}
      >
        <div className="flex h-6 items-center gap-2 px-2.5">
          <Skeleton className="h-3.5 w-11" />
          <Skeleton className="h-3.5 w-11" />
          <Skeleton className="h-3.5 w-9" />
        </div>
      </ThreadDetailsSection>
    );
  }
  if (!usage) return null;
  // Older servers only sum the whole lineage.
  const scope = usage.tree ?? usage.lineage;
  if (scope.providerTurns === 0) return null;
  const pricingKnown = usage.pricing.status !== "unavailable";
  const title =
    scope.threads > 1
      ? usage.tree
        ? gt`This thread and all under it, ${{ threads: formatCount(scope.threads) }} threads`
        : gt`Lineage, ${{ threads: formatCount(scope.threads) }} threads`
      : gt`This thread`;
  const tokens = formatTokens(inputTokens(scope) + scope.totals.outputTokens);
  const turns = formatCount(scope.providerTurns);
  const active = formatActive(scope.activeMs);
  const activity = <ActivityLines scope={scope} now={now} title={title} />;

  return (
    <ThreadDetailsSection
      headingId="thread-details-cost-heading"
      title={gt`Cost and activity`}
      showHeading={false}
    >
      <div className="flex min-h-6 flex-wrap items-center px-1 text-xs font-medium text-muted-foreground tabular-nums">
        <CostSegment
          label={gt({ context: "thread cost at API list prices" })`Cost`}
          scope={scope}
          usage={usage}
          title={title}
          nested={shell?.lineage.parentThreadId != null}
          pricingKnown={pricingKnown}
        />
        <Separator />
        <Segment
          label={gt`Tokens`}
          value={tokens}
          ariaValue={gt`${{ tokens }} tokens`}
          tooltip={<TokenBreakdown scope={scope} title={title} />}
        />
        <Separator />
        <Segment
          label={gt({ context: "agent turns in a thread" })`Turns`}
          value={
            <>
              <MessagesSquareIcon aria-hidden className="size-3.5" />
              {turns}
            </>
          }
          ariaValue={turns}
          tooltip={activity}
        />
        <Separator />
        <Segment
          label={gt({ context: "time an agent spent working" })`Active`}
          value={active}
          ariaValue={active}
          tooltip={activity}
        />
      </div>
    </ThreadDetailsSection>
  );
}

const inputTokens = (scope: ThreadUsageScope) =>
  scope.totals.uncachedInputTokens +
  scope.totals.cachedInputTokens +
  scope.totals.cacheCreationTokens;

function formatActive(ms: number) {
  return ms < 60_000 ? `${Math.round(ms / 1000)}s` : formatDuration(ms);
}

function CostSegment({
  label,
  scope,
  usage,
  title,
  nested,
  pricingKnown,
}: {
  readonly label: string;
  readonly scope: ThreadUsageScope;
  readonly usage: ThreadUsage;
  readonly title: string;
  readonly nested: boolean;
  readonly pricingKnown: boolean;
}) {
  const gt = useGT();
  const measured = scope.providerTurns - scope.unmeasuredTurns;
  const priced = pricingKnown && measured > scope.unpricedTurns;
  const cost = formatUsd(scope.costUsd);
  const uncounted = usage.uncounted ?? [];
  const partial = uncounted.length > 0 || scope.unpricedTurns > 0 || scope.unmeasuredTurns > 0;
  const largest = (usage.largest ?? []).slice(0, LARGEST_SHOWN);
  return (
    <Segment
      label={label}
      value={
        priced ? (
          <span className="text-foreground">
            {formatCompactUsd(scope.costUsd)}
            {partial ? "+" : ""}
          </span>
        ) : (
          <Unmeasured />
        )
      }
      ariaValue={priced ? gt`about ${{ cost }}` : gt`no price available`}
      tooltip={
        <>
          <span className="text-foreground">
            {priced
              ? gt`${{ label }}: about ${{ cost }} at API list prices`
              : gt`${{ label }}: no price`}
          </span>
          {scope.threads > 1 ? <span className="text-muted-foreground">{title}</span> : null}
          {priced && scope.threads > 1 ? (
            <CostRow label={gt`This thread alone`} costUsd={usage.thread.costUsd} />
          ) : null}
          {priced && nested && usage.tree ? (
            <CostRow
              label={gt`Its whole lineage on this machine`}
              costUsd={usage.lineage.costUsd}
            />
          ) : null}
          {priced && usage.launched ? (
            <CostRow
              label={gt`${plural({ threads: usage.launched.threads }, { one: part`${{ threads: usage.launched.threads }} thread started on its own, not included`, other: part`${{ threads: usage.launched.threads }} threads started on their own, not included` })}`}
              costUsd={usage.launched.costUsd}
              partial={usage.launchedPartial === true}
            />
          ) : null}
          {uncounted.map((machine) => (
            <span key={machine.environmentId} className="text-muted-foreground">
              {gt`${plural({ threads: machine.threads }, { one: part`${{ threads: machine.threads }} thread on ${{ machine: machine.label }} could not be counted`, other: part`${{ threads: machine.threads }} threads on ${{ machine: machine.label }} could not be counted` })}`}
            </span>
          ))}
          {priced && scope.threads > 1 && largest.length > 0 ? (
            <>
              <span className="mt-1 text-foreground">{gt`Most expensive threads`}</span>
              {largest.map((thread) => (
                <CostRow
                  key={`${thread.environmentId}:${thread.threadId}`}
                  label={thread.title}
                  costUsd={thread.costUsd}
                />
              ))}
            </>
          ) : null}
          {scope.threads > 1 && scope.models.length > 0 ? (
            <span className="mt-1 text-foreground">{gt`By model`}</span>
          ) : null}
          {scope.models.map((model) => (
            <span
              key={model.model}
              className="flex justify-between gap-4 text-muted-foreground tabular-nums"
            >
              <span className="font-mono">{model.model}</span>
              <span className="text-foreground">
                {model.costUsd === null ? gt`unpriced` : formatUsd(model.costUsd)}
              </span>
            </span>
          ))}
          {scope.unpricedTurns > 0 ? (
            <span className="text-muted-foreground">
              {gt`${{ turns: formatCount(scope.unpricedTurns) }} turns from unpriced models are not counted`}
            </span>
          ) : null}
          {scope.unmeasuredTurns > 0 ? (
            <span className="text-muted-foreground">
              {gt`${{ turns: formatCount(scope.unmeasuredTurns) }} turns reported no token counts`}
            </span>
          ) : null}
          <span className="text-muted-foreground">
            {gt`Subscriptions bill differently; this is what the tokens would cost on the API.`}
          </span>
        </>
      }
    />
  );
}

function CostRow({
  label,
  costUsd,
  partial = false,
}: {
  readonly label: string;
  readonly costUsd: number;
  readonly partial?: boolean;
}) {
  return (
    <span className="flex justify-between gap-4 text-muted-foreground tabular-nums">
      <span className="min-w-0 truncate">{label}</span>
      <span className="shrink-0 text-foreground">
        {formatUsd(costUsd)}
        {partial ? "+" : ""}
      </span>
    </span>
  );
}

/** One hoverable value in the single-line cost strip; its label lives in the tooltip. */
function Segment({
  label,
  value,
  ariaValue,
  tooltip,
}: {
  readonly label: string;
  readonly value: ReactNode;
  readonly ariaValue: string;
  readonly tooltip: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            aria-label={`${label}: ${ariaValue}`}
            className="flex h-6 cursor-default items-center gap-1 whitespace-nowrap rounded-lg px-1.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]"
          />
        }
      >
        {value}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <div className="flex flex-col gap-0.5">{tooltip}</div>
      </TooltipPopup>
    </Tooltip>
  );
}

function Separator() {
  return (
    <span aria-hidden className="text-muted-foreground/50">
      ·
    </span>
  );
}

function TokenBreakdown({
  scope,
  title,
}: {
  readonly scope: ThreadUsageScope;
  readonly title: string;
}) {
  const gt = useGT();
  const { totals } = scope;
  return (
    <>
      <span className="text-foreground">
        {gt`${{ title }}: ${{ tokens: formatTokens(inputTokens(scope) + totals.outputTokens) }} tokens`}
      </span>
      <span className="text-muted-foreground tabular-nums">
        {gt`Input ${{ count: formatCount(totals.uncachedInputTokens) }}`}
      </span>
      <span className="text-muted-foreground tabular-nums">
        {gt`Cache read ${{ count: formatCount(totals.cachedInputTokens) }}`}
      </span>
      <span className="text-muted-foreground tabular-nums">
        {gt`Cache write ${{ count: formatCount(totals.cacheCreationTokens) }}`}
      </span>
      <span className="text-muted-foreground tabular-nums">
        {totals.reasoningTokens > 0
          ? gt`Output ${{ count: formatCount(totals.outputTokens) }} (${{ reasoning: formatCount(totals.reasoningTokens) }} reasoning)`
          : gt`Output ${{ count: formatCount(totals.outputTokens) }}`}
      </span>
    </>
  );
}

function ActivityLines({
  scope,
  now,
  title,
}: {
  readonly scope: ThreadUsageScope;
  readonly now: number;
  readonly title: string;
}) {
  const gt = useGT();
  return (
    <>
      <span className="text-foreground">
        {gt`${{ title }}: ${{ turns: formatCount(scope.providerTurns) }} turns, ${{ toolCalls: formatCount(scope.toolCalls) }} tool calls`}
      </span>
      <span className="text-muted-foreground">
        {gt`${{ active: formatActive(scope.activeMs) }} active in total`}
      </span>
      {scope.firstActivityAt ? (
        <span className="text-muted-foreground">
          {scope.lastActivityAt
            ? gt`First turn ${{ first: formatRelativeTimeLabel(scope.firstActivityAt, now) }}, last ${{ last: formatRelativeTimeLabel(scope.lastActivityAt, now) }}`
            : gt`First turn ${{ first: formatRelativeTimeLabel(scope.firstActivityAt, now) }}`}
        </span>
      ) : null}
    </>
  );
}
