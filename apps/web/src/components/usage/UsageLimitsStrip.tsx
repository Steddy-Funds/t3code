import type { EnvironmentId, UsageProviderKind } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitPool,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import { useAtomValue } from "@effect/atom-react";
import { ArrowRightIcon } from "lucide-react";
import { plural, part, T, useGT, useMessages, Var } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { providerClients } from "../settings/providerDriverMeta";
import { InlineButton } from "../ui/button";
import { limitTone, UsageBar } from "./UsageBar";
import { barColor, visibleLimitPresentations } from "./UsageLimits";
import { PROVIDER_PRESENTATION } from "./usageProviders";

/** The window of each provider with the least left, above cost and tokens. */
export function UsageLimitsStrip({
  selectedEnvironmentIds,
  hiddenProviders,
  now,
  onOpenLimits,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
  readonly onOpenLimits: () => void;
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const pools = collectLimitPools(
    collectLimitAccounts(
      visibleLimitPresentations(presentations, selectedEnvironmentIds, hiddenProviders),
    ),
    now,
  ).filter((pool) => pool.windows.length > 0);
  if (pools.length === 0) return null;
  return (
    <section className="flex flex-col gap-2.5 rounded-xl border bg-card p-3.5">
      <header className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h2 className="text-sm font-semibold text-foreground">
          <T>Limits at a glance</T>
        </h2>
        <p className="text-xs text-muted-foreground max-sm:order-last max-sm:w-full">
          <T>Tightest window per provider</T>
        </p>
        <span className="ms-auto text-xs">
          <InlineButton touchTarget="padded" onClick={onOpenLimits}>
            <T>All pools</T>
            <ArrowRightIcon className="size-3 rtl:rotate-180" aria-hidden />
          </InlineButton>
        </span>
      </header>
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-2.5">
        {pools.map((pool) => (
          <li key={pool.driver} className="min-w-0">
            <LimitTile pool={pool} now={now} onOpen={onOpenLimits} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function LimitTile({
  pool,
  now,
  onOpen,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const window = displayLimitWindows(pool).reduce((tightest, candidate) =>
    candidate.remainingPercent < tightest.remainingPercent ? candidate : tightest,
  );
  const left = window.remainingPercent;
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const tone = limitTone(left);
  const accounts = window.members.length;
  const refill = window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const resetsIn = accounts === 1 ? formatResetsIn(window.members[0]!.window, now, m) : null;
  const presentation = Object.values(PROVIDER_PRESENTATION).find(
    (entry) => entry.driverKind === pool.driver,
  );
  const cursorLabel =
    pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m)?.label : undefined;
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "flex h-full w-full min-w-0 cursor-pointer flex-col gap-2 rounded-lg border px-2.5 py-2 text-start text-xs outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        tone === "warning" && "border-warning/40",
        tone === "error" && "border-error/40",
      )}
    >
      <span className="flex w-full min-w-0 items-baseline gap-1.5">
        <span
          aria-hidden
          className="size-2 shrink-0 self-center rounded-full"
          style={{ backgroundColor: barColor(pool.driver) }}
        />
        <span className="shrink-0 text-sm text-foreground">
          {presentation?.label ?? providerClients.get(pool.driver)?.label ?? String(pool.driver)}
        </span>
        <bdi className="min-w-0 truncate text-muted-foreground">{cursorLabel ?? window.label}</bdi>
        <span
          className={cn(
            "ms-auto shrink-0 text-sm font-semibold tabular-nums",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : "text-foreground",
          )}
        >
          <bdi>
            {showUsed ? gt`${{ used: displayed }}% used` : gt`${{ remaining: left }}% left`}
          </bdi>
        </span>
      </span>
      <UsageBar
        fill={displayed}
        tone={tone}
        color={barColor(pool.driver)}
        tick={
          window.paceRemainingPercent === null
            ? null
            : usageLimitDisplayPercent(window.paceRemainingPercent, showUsed)
        }
      />
      {accounts > 1 || resetsIn ? (
        <span className="flex w-full min-w-0 flex-wrap justify-between gap-x-3 text-muted-foreground tabular-nums">
          {accounts > 1 ? (
            <bdi>
              {gt`${plural(
                { count: accounts },
                {
                  one: part`${{ count: accounts }} account pooled`,
                  other: part`${{ count: accounts }} accounts pooled`,
                },
              )}`}
            </bdi>
          ) : null}
          {accounts > 1 && refill ? (
            <span className="ms-auto">
              <bdi>
                <T context="usage limit refill">
                  <span className="font-medium text-foreground">
                    ↻ +<Var>{refill.restoresPercent}</Var>%
                  </span>{" "}
                  in <Var>{formatDuration(refill.at - now, m)}</Var>
                </T>
              </bdi>
            </span>
          ) : null}
          {resetsIn ? (
            <span className="ms-auto">
              <bdi className="inline-block first-letter:uppercase">{resetsIn}</bdi>
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}
