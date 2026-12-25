import { ThreadId, type GatewayBudgetCheckResult } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GatewayBudgetClient from "./GatewayBudgetClient.ts";

export type GatewayBudgetConnectionState =
  | { readonly _tag: "NotConfigured" }
  | { readonly _tag: "InvalidAddress" }
  | { readonly _tag: "KeyUnreadable" }
  | {
      readonly _tag: "Ready";
      readonly gateway: GatewayBudgetClient.GatewayBudgetAccess;
      readonly managingThreadId: Option.Option<ThreadId>;
    };

export class GatewayBudgetConnection extends Context.Service<
  GatewayBudgetConnection,
  {
    readonly current: Effect.Effect<GatewayBudgetConnectionState>;
    readonly check: Effect.Effect<GatewayBudgetCheckResult>;
  }
>()("t3/gatewayBudget/GatewayBudgetConnection") {}

const checkFailures = {
  invalid_access: "KeyRejected",
  key_rejected: "KeyRejected",
  unreachable: "Unreachable",
  no_budgets: "NoBudgets",
  unsupported_version: "UnknownAnswer",
  unexpected_answer: "UnknownAnswer",
} as const satisfies Record<
  GatewayBudgetClient.GatewayBudgetUnavailableError["reason"],
  GatewayBudgetCheckResult["_tag"]
>;

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const client = yield* GatewayBudgetClient.GatewayBudgetClient;

  const read = Effect.fnUntraced(function* (options: { readonly freshSecret: boolean }) {
    const saved = yield* settings.getSettings.pipe(
      Effect.map(({ gatewayBudget }) => gatewayBudget),
      Effect.option,
    );
    if (Option.isNone(saved)) return { _tag: "NotConfigured" } as const;
    const { url, key, managingThreadId } = saved.value;
    if (url === "" || key === "") return { _tag: "NotConfigured" } as const;
    if (Option.isNone(GatewayBudgetClient.gatewayBudgetsUrl(url))) {
      return { _tag: "InvalidAddress" } as const;
    }
    if (options.freshSecret && typeof key !== "string") yield* resolver.invalidate([key]);
    const secret = yield* requireSettingsSecret(resolver, key).pipe(Effect.option);
    if (Option.isNone(secret)) return { _tag: "KeyUnreadable" } as const;
    return {
      _tag: "Ready",
      gateway: { url, key: Redacted.make(secret.value) },
      managingThreadId:
        managingThreadId === "" ? Option.none() : Option.some(ThreadId.make(managingThreadId)),
    } as const;
  });

  const check = Effect.gen(function* () {
    const connection = yield* read({ freshSecret: true });
    if (connection._tag !== "Ready") return { _tag: connection._tag } as const;
    return yield* client.status(connection.gateway).pipe(
      Effect.map((status): GatewayBudgetCheckResult => {
        if (!status.enabled) return { _tag: "BudgetsOff" };
        return { _tag: "Accepted", role: status.you.role === "manager" ? "manager" : "reader" };
      }),
      Effect.catch((error) => Effect.succeed({ _tag: checkFailures[error.reason] } as const)),
    );
  }).pipe(Effect.withSpan("GatewayBudgetConnection.check"));

  return GatewayBudgetConnection.of({ current: read({ freshSecret: false }), check });
});

export const layer = Layer.effect(GatewayBudgetConnection, make);
