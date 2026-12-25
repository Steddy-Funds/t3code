import {
  THREAD_USAGE_SHELL_APP,
  type ThreadUsage,
  type ThreadUsageScope,
} from "@t3tools/contracts";
import { msg, part, plural, type Msg } from "gt-i18n";

import { formatCount } from "./usageFormat.ts";

const APPS_SHOWN = 3;

interface ThreadUsageAppRow {
  readonly key: string;
  readonly label: string | Msg;
  readonly costUsd: number;
}

export function threadUsageAppRows(scope: ThreadUsageScope): ReadonlyArray<ThreadUsageAppRow> {
  const apps = (scope.apps ?? []).filter((app) => app.usd > 0);
  const shown = apps.length > APPS_SHOWN + 1 ? apps.slice(0, APPS_SHOWN) : apps;
  const others = apps.slice(shown.length);
  return [
    ...shown.map((app) => ({
      key: `app:${app.label}`,
      label:
        app.label === THREAD_USAGE_SHELL_APP
          ? msg("App calls")
          : msg`App calls: ${{ label: app.label }}`,
      costUsd: app.usd,
    })),
    ...(others.length > 0
      ? [
          {
            key: "others",
            label: msg("Other app calls"),
            costUsd: others.reduce((sum, app) => sum + app.usd, 0),
          },
        ]
      : []),
  ];
}

export function isThreadUsagePriced(usage: ThreadUsage, scope: ThreadUsageScope): boolean {
  const measuredTurns = scope.providerTurns - scope.unmeasuredTurns;
  return (
    threadUsageAppRows(scope).length > 0 ||
    (usage.pricing.status !== "unavailable" && measuredTurns > scope.unpricedTurns)
  );
}

/** Why a cost leaves something out, a line per reason. A cost is marked partial when there is one. */
export function threadUsageGaps(
  scope: ThreadUsageScope,
  uncounted: ThreadUsage["uncounted"] = [],
): ReadonlyArray<string | Msg> {
  const { unpricedTurns, unmeasuredTurns } = scope;
  const unpricedApps = new Set((scope.apps ?? []).flatMap((app) => app.unpricedModels));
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
    ...[...unpricedApps].map((model) => msg`App calls to ${{ model }} have no price`),
  ];
}
