import {
  createServedSitesEnvironmentAtoms,
  NO_THREAD_SITES,
  servedSiteUrl as siteUrl,
  type ThreadSites,
  threadSites,
} from "@t3tools/client-runtime/state/servedSites";
import { type EnvironmentId, isServedSiteTearingDown, type ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironment } from "./environments";
import { useEnvironmentQuery } from "./query";

export const servedSitesEnvironment = createServedSitesEnvironmentAtoms(connectionAtomRuntime);

export { siteUrl };

/** The thread's sites; empty when its server cannot serve sites. */
export function useThreadSites(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ThreadSites {
  const supported =
    useEnvironment(input.environmentId)?.serverConfig?.environment.capabilities.servedSites !==
    undefined;
  const { data } = useEnvironmentQuery(
    supported
      ? servedSitesEnvironment.list({ environmentId: input.environmentId, input: {} })
      : null,
  );
  return data === null ? NO_THREAD_SITES : threadSites(data, input.threadId);
}

const NO_LINES: ReadonlyArray<string> = [];
const NO_LINES_ATOM = Atom.make(NO_LINES).pipe(Atom.withLabel("served-sites-live-lines:none"));

const sameLines = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((line, index) => line === b[index]);

// Keyed by `environmentId\0threadId`; reuses the previous array so sidebar rows skip re-rendering.
const liveSiteLinesAtom = Atom.family((key: string) => {
  const [environmentId, threadId] = key.split("\u0000") as [EnvironmentId, ThreadId];
  return Atom.make((get) => {
    const result = get(servedSitesEnvironment.list({ environmentId, input: {} }));
    const { served, hosted } = threadSites(
      AsyncResult.getOrElse(result, () => null),
      threadId,
    );
    const next = served.flatMap((site) => {
      const url = site.status === "live" && !isServedSiteTearingDown(site) ? siteUrl(site) : null;
      return url === null ? [] : [`${site.name}: ${url}`];
    });
    for (const site of hosted) {
      if (site.status === "live") next.push(`${site.name}: ${site.url}`);
    }
    if (next.length === 0) return NO_LINES;
    const previous = Option.getOrNull(get.self<ReadonlyArray<string>>());
    return previous !== null && sameLines(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("served-sites-live-lines"));
});

/** `name: url` for each of the thread's live sites. */
export function useThreadLiveSiteLines(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): ReadonlyArray<string> {
  const supported =
    useEnvironment(input.environmentId)?.serverConfig?.environment.capabilities.servedSites !==
    undefined;
  return useAtomValue(
    supported ? liveSiteLinesAtom(`${input.environmentId}\u0000${input.threadId}`) : NO_LINES_ATOM,
  );
}
