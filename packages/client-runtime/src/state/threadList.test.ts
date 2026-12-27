import { EnvironmentId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList } from "./threadList.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("reserves fired threads for their own shelf, even through optimistic section overrides", () => {
    const now = "2026-04-10T12:00:00.000Z";
    const fired = { messageId: MessageId.make("fire"), firedAt: now, deliveries: [] };
    const threads = (["working", "snoozed", "settled"] as const).map((section) => {
      const item = shell(section, null);
      return { ...item, section, source: { ...item.source, fired } };
    });
    const partition = partitionThreadList({
      threads,
      now,
      overrideThread: (thread) => ({ section: thread.section, thread }),
    });
    expect(partition.visibleThreads).toEqual([]);
    expect(partition.workingThreads).toEqual([]);
    expect(partition.snoozedThreads).toEqual([]);
    expect(partition.settledThreads).toEqual([]);
  });

  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });

  it("lists and finds a subagent thread only once it is promoted", () => {
    const parentThreadId = ThreadId.make("parent");
    const child = (id: string): EnvironmentThreadShell => ({
      ...shell(id, null),
      lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: parentThreadId },
    });
    const partition = partitionThreadList({
      threads: [child("hidden"), { ...child("promoted"), promotedAt: "2026-04-10T00:00:00.000Z" }],
      now: "2026-04-10T12:00:00.000Z",
    });
    expect(partition.activeThreads.map((thread) => thread.id)).toEqual(["promoted"]);
    expect(partition.searchableThreads.map((thread) => thread.id)).toEqual(["promoted"]);
  });
});
