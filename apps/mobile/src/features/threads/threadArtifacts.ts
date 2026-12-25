import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ScopedThreadRef,
  ThreadArtifactReadError,
  type ThreadArtifactHistory,
  type ThreadArtifactsOverview,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { isMarkdownPreviewFile } from "../files/filePath";

const KEPT_PREFIX = "keep/";
const NO_THREAD_ATOM = Atom.make(false).pipe(Atom.withLabel("mobile:thread-has-artifacts:none"));

const isArtifactReadError = Schema.is(ThreadArtifactReadError);

export const isRemovedArtifact = (error: unknown) =>
  isArtifactReadError(error) && error.reason === "notFound";

const shownArtifact = <A>(result: AsyncResult.AsyncResult<A, unknown>): A | null =>
  result._tag === "Failure" && isRemovedArtifact(Cause.squash(result.cause))
    ? null
    : AsyncResult.getOrElse(result, () => null);

const hasArtifacts = (overview: ThreadArtifactsOverview) =>
  overview.record !== null || overview.notes.length > 0;

const threadHasArtifactsAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const ref = parseScopedThreadKey(threadKey);
    if (ref === null) return false;
    const config = get(serverEnvironment.configValueAtom(ref.environmentId));
    if (config?.environment.capabilities.threadArtifacts !== true) return false;
    const overview = get(
      serverEnvironment.threadArtifacts({
        environmentId: ref.environmentId,
        input: { threadId: ref.threadId },
      }),
    );
    return AsyncResult.getOrElse(AsyncResult.map(overview, hasArtifacts), () => false);
  }).pipe(Atom.withLabel(`mobile:thread-has-artifacts:${threadKey}`)),
);

export function useThreadHasArtifacts(ref: ScopedThreadRef | null): boolean {
  return useAtomValue(
    ref === null
      ? NO_THREAD_ATOM
      : threadHasArtifactsAtom(scopedThreadKey(ref.environmentId, ref.threadId)),
  );
}

export function groupArtifactNotes(names: ReadonlyArray<string>) {
  return {
    saved: names.filter((name) => !name.startsWith(KEPT_PREFIX)),
    kept: names.filter((name) => name.startsWith(KEPT_PREFIX)),
  };
}

export const artifactNoteLabel = (name: string) =>
  name.startsWith(KEPT_PREFIX) ? name.slice(KEPT_PREFIX.length) : name;

export const artifactLabel = (note: string | null, resolve: MessageResolver) =>
  note === null
    ? resolve(msg({ context: "noun, what T3 wrote down about a thread" })`Record`)
    : artifactNoteLabel(note);

export function artifactNoteTitle(name: string) {
  const label = artifactNoteLabel(name);
  const slash = label.lastIndexOf("/");
  return { title: label.slice(slash + 1), folder: label.slice(0, Math.max(0, slash)) };
}

export function isMarkdownArtifact(note: string | undefined): boolean {
  if (note === undefined) return true;
  const { title } = artifactNoteTitle(note);
  return !title.includes(".") || isMarkdownPreviewFile(title);
}

export function artifactFailureText(failure: unknown, resolve: MessageResolver): string | null {
  if (!isArtifactReadError(failure)) return null;
  switch (failure.reason) {
    case "notFound":
      return resolve(msg("This artifact is no longer there."));
    case "preparing":
      return resolve(msg("The history is being put together. Try again in a minute."));
    case "off":
      return resolve(
        msg(
          "The history is put together once thread records are on again. Turn them on in Settings → Threads, on the web or desktop.",
        ),
      );
    case "storage":
      return resolve(msg("The artifact could not be read."));
  }
}

export function artifactExists(
  overview: ThreadArtifactsOverview | null,
  note: string | null | undefined,
): boolean {
  if (overview === null) return true;
  return note == null ? overview.record !== null : overview.notes.includes(note);
}

export function currentVersions(
  changes: ThreadArtifactHistory["changes"],
  overview: ThreadArtifactsOverview | null,
  behind: boolean,
): ReadonlySet<ThreadArtifactHistory["changes"][number]> {
  if (behind) return new Set();
  const newest = new Map<string | null, ThreadArtifactHistory["changes"][number]>();
  for (const change of changes) if (!newest.has(change.note)) newest.set(change.note, change);
  return new Set([...newest.values()].filter(({ note }) => artifactExists(overview, note)));
}

export interface ArtifactHistoryScope {
  readonly note?: string;
  readonly all?: true;
}

export function useThreadArtifactHistory(
  ref: ScopedThreadRef,
  { note, all }: ArtifactHistoryScope,
  updatedAt: string | undefined,
) {
  const resolve = useMessages();
  const { environmentId, threadId } = ref;
  const [pageCount, setPageCount] = useState(1);
  const pagesAtom = useMemo(
    () =>
      Atom.make((get) => {
        const readPage = (cursor: string | null) => {
          const atom = serverEnvironment.threadArtifactHistory(
            {
              environmentId,
              input: {
                threadId,
                ...(note === undefined ? {} : { note }),
                ...(all === undefined ? {} : { all }),
                ...(cursor === null ? {} : { cursor }),
              },
            },
            updatedAt,
          );
          const result = get(atom);
          return { atom, result, page: shownArtifact(result) };
        };
        const pages = [readPage(null)];
        while (pages.length < pageCount) {
          const cursor = pages.at(-1)?.page?.nextCursor ?? null;
          if (cursor === null) break;
          pages.push(readPage(cursor));
        }
        return pages;
      }),
    [all, environmentId, note, pageCount, threadId, updatedAt],
  );
  const pages = useAtomValue(pagesAtom);
  const first = pages[0];
  const last = pages.at(-1);
  const failure =
    last?.page === null && last.result._tag === "Failure" && !last.result.waiting
      ? last.result
      : null;
  return {
    changes: [
      ...new Map(
        pages.flatMap(({ page }) =>
          (page?.changes ?? []).map(
            (change) => [`${change.version}:${change.note ?? ""}`, change] as const,
          ),
        ),
      ).values(),
    ],
    behind: first?.page?.behind === true,
    loaded: first !== undefined && first.page !== null,
    loading: last?.page === null && failure === null,
    error:
      failure === null
        ? null
        : (artifactFailureText(Cause.squash(failure.cause), resolve) ??
          formatEnvironmentQueryError(failure.cause, resolve)),
    retry: () => {
      if (last !== undefined) appAtomRegistry.refresh(last.atom);
    },
    hasMore: last?.page != null && last.page.nextCursor !== null,
    loadMore: () => setPageCount(pages.length + 1),
  };
}
