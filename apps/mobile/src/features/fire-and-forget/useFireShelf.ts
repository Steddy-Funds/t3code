import {
  createEnvironmentRpcQueryAtomFamily,
  selectEnvironmentQueryData,
} from "@t3tools/client-runtime/state/runtime";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "@t3tools/client-runtime/state/thread-list";
import {
  sortOlderSettledScopes,
  threadFamilyRead,
  type OlderSettledScope,
} from "@t3tools/client-runtime/state/threads";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2OlderSettledThreadsPage,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import {
  threadListShells,
  type FireHistory,
  fireHistoryRequest,
  fireShelfItems,
  nextFireCursor,
} from "../../state/fire-shelf";
import { useAtomValueWhileVisible } from "../home/home-route-visibility";
import { fireHistoryRevisionAtom } from "./fireEnvironment";

const liveFiresAtom = threadListShells(environmentThreadShells.navigationThreadShellsAtom, "fired");

type HistorySource = Pick<FireHistory, "before" | "removedAt"> & {
  readonly generation: number;
  readonly revision: number;
  readonly capable: boolean;
  readonly live: boolean;
};

const historySourceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const state = get(environmentShell.stateValueAtom(environmentId));
    const capable =
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities.fire === true;
    return {
      before: Option.getOrNull(state.snapshot)?.olderSettled?.before,
      generation: state.generation,
      revision: get(fireHistoryRevisionAtom(environmentId)),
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

const readFireHistory = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "mobile:fire-and-forget:older",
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
  }).pipe(Atom.withLabel("mobile:fire-and-forget:shelf"));
});

export function useFireShelf(scopes: ReadonlyArray<OlderSettledScope>, onScreen: boolean) {
  const sorted = sortOlderSettledScopes(scopes);
  const key = JSON.stringify(sorted);
  const [opened, setOpened] = useState({ key, visible: 0 });
  const visible = opened.key === key ? opened.visible : 0;
  const { items, failed } = useAtomValueWhileVisible(
    shelfAtom(JSON.stringify([sorted, visible])),
    onScreen,
  );
  const more = () => setOpened({ key, visible: visible + THREAD_LIST_SETTLED_PAGE_COUNT });
  return {
    items,
    toggle: () => (visible ? setOpened({ key, visible: 0 }) : more()),
    showMore: () => {
      if (failed.length === 0) more();
      else for (const atom of failed) appAtomRegistry.refresh(atom);
    },
  };
}
