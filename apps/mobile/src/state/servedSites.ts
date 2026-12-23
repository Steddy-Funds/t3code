import { useAtomValue } from "@effect/atom-react";
import {
  createServedSitesEnvironmentAtoms,
  NO_THREAD_SITES,
  servedSiteUrl,
  type ThreadSites,
  threadSites,
} from "@t3tools/client-runtime/state/servedSites";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

export const servedSitesEnvironment = createServedSitesEnvironmentAtoms(connectionAtomRuntime);

export { servedSiteUrl };

/** The thread's sites; empty when its server cannot serve sites. */
export function useThreadSites(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ThreadSites {
  const config = useAtomValue(serverEnvironment.configValueAtom(input.environmentId));
  const supported = config?.environment.capabilities.servedSites !== undefined;
  const { data } = useEnvironmentQuery(
    supported
      ? servedSitesEnvironment.list({ environmentId: input.environmentId, input: {} })
      : null,
  );
  return data === null ? NO_THREAD_SITES : threadSites(data, input.threadId);
}
