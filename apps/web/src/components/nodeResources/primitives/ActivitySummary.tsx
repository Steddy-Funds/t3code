import { part, plural, useGT } from "gt-react";

import { BurnRateValue } from "../../sidebar/SidebarBurnRate";

/** Tokens per minute and running agents. Draws nothing while idle, unless `showIdle`. */
export function ActivitySummary({
  tokensPerMinute,
  agents,
  showIdle = false,
}: {
  readonly tokensPerMinute: number;
  readonly agents: number;
  readonly showIdle?: boolean;
}) {
  const gt = useGT();
  if (!showIdle && tokensPerMinute === 0 && agents === 0) return null;
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs whitespace-nowrap tabular-nums">
      {tokensPerMinute > 0 ? <BurnRateValue tokensPerMinute={tokensPerMinute} /> : null}
      {showIdle || agents > 0 ? (
        <bdi>
          {gt`${plural({ agents }, { one: part`${{ agents }} agent`, other: part`${{ agents }} agents` })}`}
        </bdi>
      ) : null}
    </span>
  );
}
