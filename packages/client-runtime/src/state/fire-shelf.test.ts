import { presentThreadShell } from "./shell.ts";
import { THREAD_LIST_SETTLED_PAGE_COUNT } from "./threadList.ts";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  fireHistoryRequest,
  fireShelfItems,
  nextFireCursor,
  threadListShells,
  type FireHistory,
} from "./fire-shelf.ts";

const DEFAULT_TIMESTAMP = "2026-01-01T00:00:00.000Z";

function makeRawThreadShell(
  input: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const id = input.id ?? ThreadId.make("thread-test");
  const providerInstanceId = input.providerInstanceId ?? ProviderInstanceId.make("codex");
  const now = DateTime.makeUnsafe(DEFAULT_TIMESTAMP);
  return {
    id,
    projectId: ProjectId.make("project-test"),
    title: "Thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "mobile",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...input,
  };
}

const environmentId = EnvironmentId.make("server");
const other = EnvironmentId.make("other");
const projectId = ProjectId.make("project");
const before = "2026-01-10T00:00:00.000Z";
const earlier = "2026-01-02T00:00:00.000Z";
const history: FireHistory = {
  scope: { environmentId, projectIds: [projectId] },
  before,
  pages: [],
  count: 0,
  removedAt: new Map(),
  state: "ready",
};
function note(id: string, firedAt = earlier) {
  return makeRawThreadShell({
    id: ThreadId.make(id),
    projectId,
    title: id,
    fired: { messageId: MessageId.make(id), firedAt, deliveries: [] },
    settledAt: DateTime.makeUnsafe(firedAt),
    settledOverride: "settled",
  });
}

it("keeps firing, pinned, snoozed and settled notes out of the ordinary list and its counts", () => {
  const working = {
    ...note("active"),
    status: "running" as const,
    settledAt: null,
    settledOverride: null,
  };
  const source = Atom.make(
    [
      makeRawThreadShell(),
      working,
      { ...working, id: ThreadId.make("pinned"), pinnedAt: DateTime.makeUnsafe(before) },
      { ...working, id: ThreadId.make("snoozed"), snoozedUntil: DateTime.makeUnsafe(before) },
      note("settled"),
    ].map((thread) => presentThreadShell(environmentId, thread)),
  );
  const registry = AtomRegistry.make();
  try {
    const ordinary = threadListShells(source, "ordinary");
    const fired = threadListShells(source, "fired");
    expect(registry.get(ordinary).map((thread) => thread.id)).toEqual(["thread-test"]);
    expect(registry.get(fired).map((thread) => thread.id)).toEqual([
      "active",
      "pinned",
      "snoozed",
      "settled",
    ]);
  } finally {
    registry.dispose();
  }
});

it("counts older notes once, shows the current delivery over an old page and drops removed or unrelated rows", () => {
  const updated = { ...note("first"), title: "Current" };
  const removed = note("removed");
  const live = [
    { environmentId, source: updated },
    { environmentId, source: note("recent", before) },
    { environmentId, source: { ...note("elsewhere"), projectId: ProjectId.make("elsewhere") } },
    { environmentId: other, source: note("first") },
  ];
  const scope = {
    ...history,
    count: 2,
    removedAt: new Map([[removed.id, 5]]),
    pages: [
      {
        snapshotSequence: 4,
        counts: [],
        threads: [note("first"), note("second"), removed, makeRawThreadShell()],
      },
    ],
  };
  expect(fireShelfItems(live, [scope], 0)).toEqual([
    { type: "list-fire-shelf", key: "list-fire-shelf", count: 3, expanded: false },
  ]);
  const rows = fireShelfItems(live, [scope], 25);
  expect(
    rows.flatMap((row) => (row.type === "list-fired-thread" ? [row.source.title] : [])),
  ).toEqual(["recent", "Current", "second"]);
  expect(fireShelfItems(live, [scope], 1).at(-1)).toMatchObject({ state: "ready", hasMore: true });
});

it("requests only fired history and advances past the last id on an equally timed page", () => {
  const start = { settledAt: before };
  expect(fireHistoryRequest(history.scope, start, true)).toMatchObject({
    fired: true,
    limit: 0,
    before: start,
    projectIds: [projectId],
  });
  const threads = Array.from({ length: THREAD_LIST_SETTLED_PAGE_COUNT }, (_, i) => note(String(i)));
  const cursor = nextFireCursor({ snapshotSequence: 3, counts: [], threads });
  expect(cursor).toEqual({ settledAt: earlier, threadId: threads.at(-1)?.id });
  expect(fireHistoryRequest(history.scope, cursor!, false)).toMatchObject({
    fired: true,
    limit: THREAD_LIST_SETTLED_PAGE_COUNT,
    before: cursor,
  });
  expect(nextFireCursor({ snapshotSequence: 3, counts: [], threads: [note("last")] })).toBeNull();
});

it("hides an empty shelf and keeps cached notes accessible while other machines are unreachable", () => {
  expect(fireShelfItems([], [history], 0)).toEqual([]);
  expect(fireShelfItems([], [{ ...history, state: "loading" }], 0)).toEqual([]);
  expect(fireShelfItems([], [{ ...history, state: "loading" }], 25).at(-1)).toMatchObject({
    state: "loading",
  });
  const live = [
    { environmentId, source: note("first") },
    { environmentId, source: note("second") },
  ];
  for (const state of ["offline", "loading", "failed"] as const) {
    const rows = fireShelfItems(live, [{ ...history, state }], 1);
    expect(rows).toMatchObject([
      { type: "list-fire-shelf", count: null },
      { type: "list-fired-thread", source: { id: "first" } },
      { type: "list-fire-more", state, hasMore: true },
    ]);
  }
});
