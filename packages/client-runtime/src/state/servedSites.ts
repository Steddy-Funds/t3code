import { type ServedSite, WS_METHODS } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export const servedSiteUrl = (site: ServedSite) =>
  site.visibility === "public" ? (site.publicUrl ?? site.tailnetUrl) : site.tailnetUrl;

export function createServedSitesEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    list: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:served-sites:list",
      tag: WS_METHODS.servedSitesSubscribe,
    }),
    stop: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:served-sites:stop",
      tag: WS_METHODS.servedSitesStop,
    }),
    dismiss: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:served-sites:dismiss",
      tag: WS_METHODS.servedSitesDismiss,
    }),
    takeDown: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:served-sites:take-down",
      tag: WS_METHODS.servedSitesTakeDown,
    }),
  };
}
