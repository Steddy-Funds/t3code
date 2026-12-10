import { useAtomValue } from "@effect/atom-react";
import {
  createServedSitesEnvironmentAtoms,
  servedSiteUrl,
} from "@t3tools/client-runtime/state/servedSites";
import type { EnvironmentId, ServedSite, ThreadId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

export const servedSitesEnvironment = createServedSitesEnvironmentAtoms(connectionAtomRuntime);

export { servedSiteUrl };

const NO_SITES: ReadonlyArray<ServedSite> = [];

/** The thread's served sites; empty when its server cannot serve sites. */
export function useThreadServedSites(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ReadonlyArray<ServedSite> {
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const supported = config?.environment.capabilities.servedSites !== undefined;
  const { data } = useEnvironmentQuery(
    supported
      ? servedSitesEnvironment.list({ environmentId: input.environmentId, input: {} })
      : null,
  );
  if (data === null) return NO_SITES;
  const sites = data.sites.filter((site) => site.threadId === input.threadId);
  return sites.length === 0 ? NO_SITES : sites;
}
