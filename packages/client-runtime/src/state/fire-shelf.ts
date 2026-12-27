import {
  isOlderSettledThreadShell,
  ORCHESTRATION_V2_WS_METHODS,
  type ServerConfig,
  type EnvironmentId,
  type OrchestrationV2GetOlderSettledThreadsInput,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2OlderSettledThreadsPage,
  type OrchestrationV2ThreadShell,
  type ThreadFired,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopedThreadKey } from "../environment/scoped.ts";
import { arrayElementsEqual } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import type { OlderSettledScope } from "./olderSettledThreads.ts";
import { createEnvironmentRpcQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { threadFamilyRead } from "./threadFamilies.ts";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "./threadList.ts";
import { toSortableTimestamp } from "./threadSort.ts";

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
          key: `fire:${scopedThreadKey({ environmentId, threadId: source.id })}`,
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
      (a, b) =>
        (toSortableTimestamp(b.fired.firedAt) ?? 0) - (toSortableTimestamp(a.fired.firedAt) ?? 0) ||
        a.key.localeCompare(b.key),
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

export function createFireShelfAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly navigationThreadShellsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
    readonly shellStateValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentShellState>;
    readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly revisionAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  },
) {
  const liveFiresAtom = threadListShells(input.navigationThreadShellsAtom, "fired");

  type HistorySource = Pick<FireHistory, "before" | "removedAt"> & {
    readonly generation: number;
    readonly revision: number;
    readonly capable: boolean;
    readonly live: boolean;
  };

  const historySourceAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const state = get(input.shellStateValueAtom(environmentId));
      const capable =
        get(input.configValueAtom(environmentId))?.environment.capabilities.fire === true;
      return {
        before: Option.getOrNull(state.snapshot)?.olderSettled?.before,
        generation: state.generation,
        revision: get(input.revisionAtom(environmentId)),
        capable,
        live: state.status === "live" && state.generation > 0,
        removedAt: state.removedAt,
      };
    }).pipe(
      Atom.withEquality<HistorySource>(
        (a, b) =>
          a.before === b.before &&
          a.generation === b.generation &&
          a.revision === b.revision &&
          a.capable === b.capable &&
          a.live === b.live &&
          a.removedAt === b.removedAt,
      ),
    ),
  );

  const readFireHistory = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:fire-and-forget:older",
    tag: ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 0,
    refreshTrigger: ({ environmentId }) => historySourceAtom(environmentId),
  });

  const shelfAtom = Atom.family((key: string) => {
    const [scopes, visible] = JSON.parse(key) as [ReadonlyArray<OlderSettledScope>, number];
    return Atom.make((get) => {
      const failed: ReturnType<typeof readFireHistory>[] = [];
      const live = scopes.length ? get(liveFiresAtom) : [];
      const histories = scopes.map((scope): FireHistory => {
        const { environmentId, projectIds } = scope;
        const source = get(historySourceAtom(environmentId));
        const { before, removedAt } = source;
        const pages: OrchestrationV2OlderSettledThreadsPage[] = [];
        const history = { scope, before, removedAt, pages, count: 0 };
        if (!source.capable || !before) return { ...history, state: "ready" };
        if (!source.live) return { ...history, state: "offline" };

        let state: FireHistory["state"] = "ready";
        const read = (cursor: OrchestrationV2OlderSettledCursor, countOnly: boolean) => {
          const atom = readFireHistory({
            environmentId,
            input: fireHistoryRequest(scope, cursor, countOnly),
          });
          const result = get(atom);
          if (threadFamilyRead(result) === "failed") {
            failed.push(atom);
            state = "failed";
          } else if (result.waiting) state = "loading";
          const page = selectEnvironmentQueryData(result);
          if (!page && state === "ready") state = "loading";
          return page;
        };
        const counts = read({ settledAt: before }, true)?.counts ?? [];
        const count = counts.reduce(
          (sum, entry) =>
            !projectIds || projectIds.includes(entry.projectId) ? sum + entry.count : sum,
          0,
        );
        let cursor: OrchestrationV2OlderSettledCursor | null = { settledAt: before };
        for (
          let readCount = 0;
          cursor && readCount < Math.min(visible, count);
          readCount += THREAD_LIST_SETTLED_PAGE_COUNT
        ) {
          const page = read(cursor, false);
          if (!page) break;
          pages.push(page);
          cursor = nextFireCursor(page);
        }
        return { ...history, count, state };
      });
      return { items: fireShelfItems(live, histories, visible), failed };
    }).pipe(Atom.withLabel("environment-data:fire-and-forget:shelf"));
  });

  return { liveFiresAtom, shelfAtom };
}
