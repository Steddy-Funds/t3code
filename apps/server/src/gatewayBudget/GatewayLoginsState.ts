import {
  GatewayDashboardUrl,
  type GatewayLogin,
  type GatewayLogins,
  type IsoDateTime,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { GatewayBudgetsOn } from "./GatewayBudgetApi.ts";

type Known = { readonly url: string; readonly gatewayLogins: GatewayLogins } | null;

export class GatewayLoginsState extends Context.Service<
  GatewayLoginsState,
  {
    readonly changes: Stream.Stream<GatewayLogins | null>;
    readonly learn: (url: string, budgets: GatewayBudgetsOn) => Effect.Effect<void>;
    readonly forget: Effect.Effect<void>;
    readonly forgetOtherThan: (url: string) => Effect.Effect<void>;
  }
>()("t3/gatewayBudget/GatewayLoginsState") {}

const isDashboardUrl = Schema.is(GatewayDashboardUrl);

const isoOf = (time: DateTime.Utc): IsoDateTime => DateTime.formatIso(time);

const reportedLogins = ({ providers }: GatewayBudgetsOn) =>
  providers.flatMap(({ provider, logins }) =>
    logins.flatMap((login) =>
      login.sign_in_needed_since === undefined && login.provider_hold === undefined
        ? []
        : [{ vendor: provider, login }],
    ),
  );

export function gatewayLoginsOf(url: string, budgets: GatewayBudgetsOn): GatewayLogins | null {
  const reported = reportedLogins(budgets);
  if (reported.length === 0) return null;
  const { dashboard_url: dashboardUrl } = budgets;
  return {
    host: new URL(url).host,
    ...(isDashboardUrl(dashboardUrl) ? { dashboardUrl } : {}),
    needingUser: reported.flatMap(({ vendor, login }): ReadonlyArray<GatewayLogin> => {
      const { sign_in_needed_since: signedOut, provider_hold: hold } = login;
      if (!signedOut && !hold) return [];
      return [
        {
          vendor,
          maskedLogin: login.login,
          index: login.index,
          ...(signedOut ? { signInNeededSince: isoOf(signedOut) } : {}),
          ...(hold
            ? {
                hold: {
                  reason: hold.reason === "terms" ? "terms" : "account_on_hold",
                  since: isoOf(hold.since),
                },
              }
            : {}),
          ...(login.enabled ? {} : { switchedOff: true }),
        },
      ];
    }),
  };
}

const make = Effect.gen(function* () {
  const known = yield* SubscriptionRef.make<Known>(null);
  const forgetIf = (outdated: (before: NonNullable<Known>) => boolean) =>
    SubscriptionRef.update(known, (before) =>
      before !== null && outdated(before) ? null : before,
    );
  return GatewayLoginsState.of({
    changes: SubscriptionRef.changes(known).pipe(
      Stream.map((state): GatewayLogins | null => state?.gatewayLogins ?? null),
      Stream.dropWhile((gatewayLogins) => gatewayLogins === null),
      Stream.changesWith((before, now) => Equal.equals(before, now)),
    ),
    learn: Effect.fn("GatewayLoginsState.learn")((url, budgets) => {
      const gatewayLogins = gatewayLoginsOf(url, budgets);
      return SubscriptionRef.set(known, gatewayLogins === null ? null : { url, gatewayLogins });
    }),
    forget: forgetIf(() => true),
    forgetOtherThan: Effect.fn("GatewayLoginsState.forgetOtherThan")((url) =>
      forgetIf((before) => before.url !== url),
    ),
  });
});

export const layer = Layer.effect(GatewayLoginsState, make);
