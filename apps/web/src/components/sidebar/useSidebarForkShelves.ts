import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { isBackgroundedThread } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings } from "../../hooks/useSettings";
import { tokenBurnRates } from "../../state/tokenBurnRates";
import {
  type PullRequestShelfFilter,
  pullRequestShelfMatches,
  sortThreadsByBurnRate,
  threadWatchesPullRequest,
  type WorkingShelfSort,
} from "../Sidebar.logic";

type Threads = readonly EnvironmentThreadShell[];

const PullRequestShelfFilterSchema = Schema.Literals(["all", "draft", "open"]);
const WorkingShelfSortSchema = Schema.Literals(["recent", "burn"]);
const NO_BURN_RATES_ATOM = Atom.make<ReadonlyMap<string, number>>(new Map());

const threadKeyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const isBackgrounded = (thread: EnvironmentThreadShell) => isBackgroundedThread(thread.source);

/** Our shelves beside upstream's (PR review, Backgrounded) and the Working shelf's sort. */
export function useSidebarForkShelves() {
  const reviewEnabled = useClientSettings((s) => s.sidebarPullRequestShelfEnabled);
  const backgroundedEnabled = useClientSettings((s) => s.sidebarBackgroundedShelfEnabled);
  const [backgroundedExpanded, setBackgroundedExpanded] = useLocalStorage(
    "t3code:sidebar:backgrounded-expanded",
    false,
    Schema.Boolean,
  );
  const [reviewExpanded, setReviewExpanded] = useLocalStorage(
    "t3code:sidebar:review-expanded",
    true,
    Schema.Boolean,
  );
  const [reviewFilter, setReviewFilter] = useLocalStorage(
    "t3code:sidebar:review-filter",
    "all" as PullRequestShelfFilter,
    PullRequestShelfFilterSchema,
  );
  const [workingSort, setWorkingSort] = useLocalStorage(
    "t3code:sidebar:working-sort",
    "recent" as WorkingShelfSort,
    WorkingShelfSortSchema,
  );
  // Read only while sorting by it, so the minute's new rates re-render nothing otherwise.
  const burnRates = useAtomValue(
    workingSort === "burn" ? tokenBurnRates.treeRatesAtom : NO_BURN_RATES_ATOM,
  );
  return {
    isReview: reviewEnabled ? threadWatchesPullRequest : undefined,
    isBackgrounded: backgroundedEnabled ? isBackgrounded : undefined,
    reviewExpanded,
    toggleReview: () => setReviewExpanded((value) => !value),
    reviewFilter,
    setReviewFilter,
    backgroundedExpanded,
    toggleBackgrounded: () => setBackgroundedExpanded((value) => !value),
    workingSort,
    setWorkingSort,
    sortWorking: (threads: Threads): Threads =>
      workingSort === "burn" ? sortThreadsByBurnRate(threads, burnRates, threadKeyOf) : threads,
    /** Changes when a header click moves rows without changing their order. */
    layoutKey: [reviewExpanded, reviewFilter, workingSort, backgroundedExpanded].join(":"),
  };
}

export type SidebarForkShelves = ReturnType<typeof useSidebarForkShelves>;

/** The rows each of our shelves draws. A collapsed or filtered shelf keeps the open thread's. */
export function visibleForkShelfThreads(
  shelves: Pick<SidebarForkShelves, "reviewExpanded" | "reviewFilter" | "backgroundedExpanded">,
  threads: { readonly review: Threads; readonly backgrounded: Threads },
  route: { readonly threadKey: string | null; readonly parkedThreadKey: string | null },
) {
  return {
    review: threads.review.filter(
      (thread) =>
        (shelves.reviewExpanded && pullRequestShelfMatches(thread, shelves.reviewFilter)) ||
        threadKeyOf(thread) === route.threadKey,
    ),
    backgrounded: threads.backgrounded.filter(
      (thread) => shelves.backgroundedExpanded || threadKeyOf(thread) === route.parkedThreadKey,
    ),
  };
}
