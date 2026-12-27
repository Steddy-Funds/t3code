import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import {
  isOlderSettledThreadShell,
  type EnvironmentId,
  type OrchestrationV2GetOlderSettledThreadsInput,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2ThreadShell,
  type ThreadFired,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";

import { scopedThreadKey } from "../lib/scopedEntities";
import { compareTimestamps } from "../lib/time";

export function threadListShells(
  source: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>,
  shelf: "ordinary" | "fired",
): Atom.Atom<ReadonlyArray<EnvironmentThreadShell>> {
  return Atom.map(source, (threads) =>
    threads.filter((thread) => (thread.source.fired !== undefined) === (shelf === "fired")),
  ).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>));
}

export interface FireShelfThread {
  readonly type: "list-fired-thread";
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly source: OrchestrationV2ThreadShell;
  readonly fired: ThreadFired;
}

type FireShelfState = "ready" | "offline" | "loading" | "failed";

export type FireShelfItem =
  | {
      readonly type: "list-fire-shelf";
      readonly key: "list-fire-shelf";
      readonly count: number | null;
      readonly expanded: boolean;
    }
  | FireShelfThread
  | {
      readonly type: "list-fire-more";
      readonly key: "list-fire-more";
      readonly state: FireShelfState;
      readonly hasMore: boolean;
    };

export function fireHistoryRequest(
  scope: OlderSettledScope,
  before: OrchestrationV2OlderSettledCursor,
  countOnly: boolean,
): OrchestrationV2GetOlderSettledThreadsInput {
  return {
    before,
    ...(scope.projectIds === null ? {} : { projectIds: scope.projectIds }),
    limit: countOnly ? 0 : THREAD_LIST_SETTLED_PAGE_COUNT,
    fired: true,
    compactShell: true,
    compactIds: true,
  };
}

export function nextFireCursor(page: OrchestrationV2OlderSettledThreadsPage) {
  const last = page.threads.at(-1);
  return page.threads.length === THREAD_LIST_SETTLED_PAGE_COUNT && last?.settledAt
    ? { settledAt: DateTime.formatIso(last.settledAt), threadId: last.id }
    : null;
}

export interface FireHistory {
  readonly scope: OlderSettledScope;
  readonly before: string | undefined;
  readonly count: number;
  readonly pages: ReadonlyArray<OrchestrationV2OlderSettledThreadsPage>;
  readonly removedAt: ReadonlyMap<ThreadId, number>;
  readonly state: FireShelfState;
}

export function fireShelfItems(
  live: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly source: OrchestrationV2ThreadShell;
  }>,
  histories: ReadonlyArray<FireHistory>,
  visibleCount: number,
): ReadonlyArray<FireShelfItem> {
  const expanded = visibleCount > 0;
  const rows: FireShelfThread[] = [];
  let count = 0;
  let state: FireShelfState = "ready";
  for (const history of histories) {
    const { environmentId, projectIds } = history.scope;
    const before = history.before ? Date.parse(history.before) : null;
    const seen = new Set<ThreadId>();
    let recent = 0;
    let older = 0;
    const add = (source: OrchestrationV2ThreadShell) => {
      if (seen.has(source.id)) return;
      seen.add(source.id);
      if (
        !source.fired ||
        source.archivedAt ||
        source.deletedAt ||
        (projectIds && !projectIds.includes(source.projectId))
      )
        return;
      if (before !== null && isOlderSettledThreadShell(source, before)) older++;
      else recent++;
      if (expanded) {
        rows.push({
          type: "list-fired-thread",
          key: `fire:${scopedThreadKey(environmentId, source.id)}`,
          environmentId,
          source,
          fired: source.fired,
        });
      }
    };
    for (const thread of live) {
      if (thread.environmentId === environmentId) add(thread.source);
    }
    for (const page of history.pages) {
      for (const thread of page.threads) {
        if ((history.removedAt.get(thread.id) ?? -1) <= page.snapshotSequence) add(thread);
      }
    }
    count += recent + Math.max(older, history.count);
    if (
      history.state === "failed" ||
      state === "ready" ||
      (state === "offline" && history.state === "loading")
    ) {
      state = history.state;
    }
  }
  if (count === 0 && (state === "ready" || (!expanded && state === "loading"))) return [];
  const items: FireShelfItem[] = [
    {
      type: "list-fire-shelf",
      key: "list-fire-shelf",
      count: state === "ready" ? count : null,
      expanded,
    },
  ];
  if (expanded) {
    rows.sort(
      (a, b) => compareTimestamps(b.fired.firedAt, a.fired.firedAt) || a.key.localeCompare(b.key),
    );
    items.push(...rows.slice(0, visibleCount));
    if (count > visibleCount || state !== "ready") {
      items.push({
        type: "list-fire-more",
        key: "list-fire-more",
        state,
        hasMore: count > visibleCount,
      });
    }
  }
  return items;
}
