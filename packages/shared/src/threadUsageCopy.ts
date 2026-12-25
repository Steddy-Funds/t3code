import type { ThreadUsage, ThreadUsageScope } from "@t3tools/contracts";
import { msg, part, plural, type Msg } from "gt-i18n";

import { formatCount } from "./usageFormat.ts";

/** Why a cost leaves something out, a line per reason. A cost is marked partial when there is one. */
export function threadUsageGaps(
  scope: ThreadUsageScope,
  uncounted: ThreadUsage["uncounted"] = [],
): ReadonlyArray<string | Msg> {
  const { unpricedTurns, unmeasuredTurns } = scope;
  return [
    ...uncounted.map(
      (machine) =>
        msg`${plural({ threads: machine.threads }, { one: part`${{ threads: machine.threads }} thread on ${{ machine: machine.label }} could not be counted`, other: part`${{ threads: machine.threads }} threads on ${{ machine: machine.label }} could not be counted` })}`,
    ),
    ...(unpricedTurns > 0
      ? [
          msg`${plural({ count: unpricedTurns }, { one: part`${{ turns: formatCount(unpricedTurns) }} turn from an unpriced model is not counted`, other: part`${{ turns: formatCount(unpricedTurns) }} turns from unpriced models are not counted` })}`,
        ]
      : []),
    ...(unmeasuredTurns > 0
      ? [
          msg`${plural({ count: unmeasuredTurns }, { one: part`${{ turns: formatCount(unmeasuredTurns) }} turn reported no token counts`, other: part`${{ turns: formatCount(unmeasuredTurns) }} turns reported no token counts` })}`,
        ]
      : []),
  ];
}
