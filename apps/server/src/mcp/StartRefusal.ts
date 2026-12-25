import {
  type GatewayKeyName,
  isProviderAvailable,
  type ModelSelection,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderOutage,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { DelegateLaunches } from "../orchestration-v2/DelegateLaunches.ts";
import { outageSentence } from "../orchestration-v2/outageWords.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

const LISTED_INSTANCES = 6;

export const outageOf = (
  provider: ServerProvider,
  model: string | undefined,
): ProviderOutage | undefined =>
  provider.outages?.find((outage) => outage.model === undefined || outage.model === model);

const isRunnable = (provider: ServerProvider) =>
  isProviderAvailable(provider) &&
  provider.enabled &&
  provider.installed &&
  provider.status !== "error" &&
  provider.status !== "disabled" &&
  provider.auth.status !== "unauthenticated" &&
  !provider.outages?.some(({ model }) => model === undefined);

export type LimitWait = "never" | "short" | "any";

const isLimit = ({ kind }: ProviderOutage) => kind === "usage_limit" || kind === "key_budget";

export const refuseStartOnOutage = Effect.fn("mcp.refuseStartOnOutage")(function* (
  services: {
    readonly launches: Pick<DelegateLaunches["Service"], "check">;
    readonly threads: Pick<
      ThreadManagementService["Service"],
      "isProviderInstanceEnabledForProject"
    >;
    readonly getProviders: Effect.Effect<ReadonlyArray<ServerProvider>>;
  },
  start: {
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
    readonly gatewayKey: GatewayKeyName;
    readonly limitWait: LimitWait;
  },
): Effect.fn.Return<ProviderOutage | undefined, OrchestratorMcpFailure> {
  const { gatewayKey } = start;
  const { instanceId, model, options } = start.modelSelection;
  const outage = yield* services.launches.check(instanceId, model, options, { gatewayKey });
  if (outage === undefined) return undefined;
  if (
    isLimit(outage) &&
    (start.limitWait === "any" || (start.limitWait === "short" && outage.startsWait))
  )
    return outage;

  const providers = yield* services.getProviders;
  const own = providers.find((provider) => provider.instanceId === instanceId);
  const others = yield* Effect.filter(
    providers.filter((provider) => provider.instanceId !== instanceId && isRunnable(provider)),
    (provider) =>
      services.threads.isProviderInstanceEnabledForProject({
        projectId: start.projectId,
        instanceId: provider.instanceId,
      }),
  );
  const hasOtherModel =
    outage.model !== undefined &&
    own?.models.some(({ slug }) => slug !== outage.model && !outageOf(own, slug));
  const free = [
    ...(hasOtherModel ? [`other models of ${instanceId}`] : []),
    ...others.slice(0, LISTED_INSTANCES).map((provider) => provider.instanceId),
  ];
  return yield* new OrchestratorMcpFailure({
    code: outage.model === undefined ? "provider_unavailable" : "model_unavailable",
    message: [
      outageSentence(outage, { instanceId, auth: own?.auth }),
      "Nothing was started, and T3 Code won't start it later by itself. Don't send the same start again now.",
      free.length > 0
        ? `Not known to be out: ${free.join(", ")}. orchestrator_capabilities lists their models.`
        : "No other provider instance here can run it now.",
      ...(isLimit(outage) && start.limitWait === "short"
        ? [
            "Only for work that no other model can do: send it again with waitForLimit true, and T3 Code starts it by itself when the limit ends.",
          ]
        : []),
    ].join(" "),
  });
});
