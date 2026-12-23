import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as HostedSites from "../servedSites/HostedSites.ts";
import * as ServedSites from "../servedSites/ServedSites.ts";
import { handlerGroup } from "./handlerGroup.ts";

export const servedSitesHandlers = Effect.gen(function* () {
  const servedSites = yield* ServedSites.ServedSites;
  const hostedSites = yield* HostedSites.HostedSites;

  return handlerGroup<`servedSites.${string}`>()({
    [WS_METHODS.servedSitesSubscribe]: (_input) => servedSites.changes,
    [WS_METHODS.servedSitesStop]: (input) =>
      Effect.annotateCurrentSpan({ "served_site.id": input.siteId }).pipe(
        Effect.andThen(servedSites.stop(input)),
        Effect.asVoid,
      ),
    [WS_METHODS.servedSitesDismiss]: (input) =>
      Effect.annotateCurrentSpan({ "served_site.id": input.siteId }).pipe(
        Effect.andThen(servedSites.dismiss(input)),
      ),
    [WS_METHODS.servedSitesTakeDown]: (input) =>
      Effect.annotateCurrentSpan({ "hosted_site.name": input.name }).pipe(
        Effect.andThen(hostedSites.takeDown({ ...input, by: "user" })),
        Effect.asVoid,
      ),
  });
});
