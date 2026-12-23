import {
  type HostedSite,
  type ServedSite,
  type ServedSitesSnapshot,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export const servedSiteUrl = (site: ServedSite) =>
  site.visibility === "public" ? (site.publicUrl ?? site.tailnetUrl) : site.tailnetUrl;

export interface ThreadSites {
  readonly served: ReadonlyArray<ServedSite>;
  /** Pages and pods on the user's own host. */
  readonly hosted: ReadonlyArray<HostedSite>;
}

export const NO_THREAD_SITES: ThreadSites = { served: [], hosted: [] };

export function threadSites(snapshot: ServedSitesSnapshot | null, threadId: ThreadId): ThreadSites {
  const served = snapshot?.sites.filter((site) => site.threadId === threadId) ?? [];
  const hosted = snapshot?.hosted?.filter((site) => site.threadId === threadId) ?? [];
  return served.length + hosted.length === 0 ? NO_THREAD_SITES : { served, hosted };
}

/** Null for a live one, which needs no word. */
export function hostedSiteStatusLabel(site: HostedSite, resolve: M): string | null {
  switch (site.status) {
    case "live":
      return null;
    case "asleep":
      return resolve(msg({ context: "status of a stopped development machine" })`Asleep`);
    case "starting":
      return resolve(msg({ context: "status of a page or development machine" })`Starting`);
    case "gone":
      return resolve(msg({ context: "status of a page or development machine" })`Gone`);
  }
}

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
