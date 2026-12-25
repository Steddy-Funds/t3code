import { RuntimeRequestId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { resolveBackgroundThreadRequest } from "@t3tools/client-runtime/state/thread-notifications";
import { resolveBackgroundThreadRunStatus } from "./backgroundThreadAnnouncement";
import { RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type BackgroundThreadMemory,
  type BackgroundThreadSnapshot,
  createReleasedCompletionGrace,
  nextBackgroundThreadAnnouncement,
} from "./backgroundThreadAnnouncement";

const firstRun = RunId.make("run-1");
const secondRun = RunId.make("run-2");

function thread(
  key: string,
  title: string,
  state: Partial<Omit<BackgroundThreadSnapshot, "key" | "title">> = {},
): BackgroundThreadSnapshot {
  return {
    key,
    title,
    request: null,
    requestId: null,
    agentRequest: null,
    runId: firstRun,
    runStatus: "running",
    activeRunId: null,
    unconfirmed: false,
    snoozed: false,
    ...state,
  };
}
const login = (state?: Partial<BackgroundThreadSnapshot>) =>
  thread("env:login", "Fix login redirect", state);
const docs = (state?: Partial<BackgroundThreadSnapshot>) =>
  thread("env:docs", "Update docs", state);

function speak(
  frames: ReadonlyArray<{
    readonly threads: ReadonlyArray<BackgroundThreadSnapshot>;
    readonly open?: string;
  }>,
) {
  let memory: BackgroundThreadMemory = new Map();
  const spoken: string[] = [];
  for (const frame of frames) {
    const result = nextBackgroundThreadAnnouncement(memory, frame.threads, frame.open ?? null);
    memory = result.memory;
    if (result.announcement !== null) spoken.push(result.announcement);
  }
  return spoken;
}

describe("nextBackgroundThreadAnnouncement", () => {
  it("names the thread with the same words the open thread uses", () => {
    expect(
      speak([
        { threads: [login()] },
        { threads: [login({ request: "approval" })] },
        { threads: [login()] },
        { threads: [login({ request: "input" })] },
        { threads: [login({ runStatus: "completed" })] },
        { threads: [login({ runId: secondRun, runStatus: "failed" })] },
        { threads: [login({ runId: RunId.make("run-3"), runStatus: "interrupted" })] },
      ]),
    ).toEqual([
      "Needs approval: Fix login redirect",
      "Needs your input: Fix login redirect",
      "Done: Fix login redirect",
      "Failed: Fix login redirect",
      "Stopped: Fix login redirect",
    ]);
  });

  it("announces each run's ending once", () => {
    expect(
      speak([
        { threads: [login()] },
        { threads: [login({ runStatus: "completed" })] },
        // Marking the thread unread or renaming it changes nothing about the run.
        { threads: [login({ runStatus: "completed", title: "Fix the login redirect" })] },
        // The next run can finish between two updates, so it never looks busy here.
        { threads: [login({ runId: secondRun, runStatus: "completed" })] },
        { threads: [login({ runId: RunId.make("run-3"), runStatus: "rolled_back" })] },
      ]),
    ).toEqual(["Done: Fix login redirect", "Done: Fix login redirect"]);
  });

  it("stays quiet for threads it sees for the first time, like on launch or reconnect", () => {
    expect(
      speak([
        { threads: [login({ runStatus: "completed" }), docs({ request: "approval" })] },
        { threads: [login({ runStatus: "completed" }), docs({ request: "approval" })] },
        // The environment drops out while it resyncs, then comes back changed.
        { threads: [] },
        {
          threads: [
            login({ runId: secondRun, runStatus: "failed" }),
            docs({ runStatus: "completed" }),
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("leaves the open thread to its own announcer", () => {
    expect(
      speak([
        { threads: [login(), docs()], open: "env:login" },
        { threads: [login({ runStatus: "completed" }), docs()], open: "env:login" },
        // Switching away from a thread doesn't replay its ending.
        { threads: [login({ runStatus: "completed" }), docs()], open: "env:docs" },
        {
          threads: [login({ runStatus: "completed" }), docs({ request: "input" })],
          open: "env:login",
        },
      ]),
    ).toEqual(["Needs your input: Update docs"]);
  });

  it("keeps a snoozed thread quiet, even after it wakes", () => {
    expect(
      speak([
        { threads: [login({ snoozed: true })] },
        { threads: [login({ snoozed: true, runStatus: "completed" })] },
        { threads: [login({ runStatus: "completed" })] },
      ]),
    ).toEqual([]);
  });

  it("speaks threads that change together in one announcement", () => {
    expect(
      speak([
        { threads: [login(), docs()] },
        { threads: [login({ runStatus: "completed" }), docs({ request: "approval" })] },
      ]),
    ).toEqual(["Done: Fix login redirect. Needs approval: Update docs"]);
  });
});

describe("resolveBackgroundThreadRequest", () => {
  const question = (id: string) => ({
    id: RuntimeRequestId.make(id),
    kind: "user_input" as const,
    createdAt: DateTime.makeUnsafe(0),
  });
  const childApproval = (parentQuestion: string | null, childRequest = "child-request") =>
    resolveBackgroundThreadRequest({
      hasPendingApprovals: false,
      hasPendingUserInput: parentQuestion !== null,
      pendingSubagentRequest: {
        kind: "approval",
        id: RuntimeRequestId.make(childRequest),
        createdAt: "2026-04-10T09:00:00.000Z",
      },
      source: { pendingRuntimeRequest: parentQuestion === null ? null : question(parentQuestion) },
    });

  it("raises a subagent's request on the parent by the child's own request id", () => {
    expect(childApproval(null)).toMatchObject({ request: "approval", requestId: "child-request" });
    // A run of the parent hides it while that run may answer, which doesn't make it a new one.
    expect(
      speak([
        { threads: [login()] },
        { threads: [login(childApproval(null))] },
        { threads: [login()] },
        { threads: [login(childApproval(null))] },
        { threads: [login(childApproval(null, "next-request"))] },
      ]),
    ).toEqual(["Needs approval: Fix login redirect", "Needs approval: Fix login redirect"]);
    // The parent's own questions come and go while the child's approval waits.
    expect(
      speak([
        { threads: [login()] },
        { threads: [login(childApproval(null))] },
        { threads: [login(childApproval("question-1"))] },
        { threads: [login(childApproval("question-2"))] },
        { threads: [login(childApproval(null))] },
      ]),
    ).toEqual(["Needs approval: Fix login redirect"]);
  });

  it("announces a second child's approval during the same parent run", () => {
    expect(
      speak([
        { threads: [login()] },
        { threads: [login(childApproval(null, "child-1"))] },
        { threads: [login(childApproval(null, "child-2"))] },
      ]),
    ).toEqual(["Needs approval: Fix login redirect", "Needs approval: Fix login redirect"]);
  });
});

describe("a finished thread held by its agents", () => {
  it("is done a grace after the last one, not between one agent and the next", () => {
    const grace = createReleasedCompletionGrace();
    const at = (nowMs: number, held: boolean) =>
      grace.settle("env:login", { held, runStatus: held ? null : "completed" }, nowMs);
    expect(at(0, true).runStatus).toBeNull();
    expect(at(1_000, false)).toEqual({ runStatus: null, checkAt: 5_000 });
    expect(at(2_000, true).runStatus).toBeNull();
    expect(at(6_000, false)).toEqual({ runStatus: null, checkAt: 7_000 });
    expect(at(7_000, false)).toEqual({ runStatus: "completed", checkAt: null });
  });

  it("is judged once every machine has answered", () => {
    const unconfirmed = login({ runStatus: null, unconfirmed: true });
    const over = login({ runStatus: "completed" });
    expect(speak([{ threads: [unconfirmed] }, { threads: [over] }])).toEqual([]);
    const held = login({ runStatus: null });
    expect(speak([{ threads: [unconfirmed] }, { threads: [held] }, { threads: [over] }])).toEqual([
      "Done: Fix login redirect",
    ]);
  });
});

describe("resolveBackgroundThreadRunStatus", () => {
  const threadStatus = (overrides?: {
    readonly status?: "completed" | "failed" | "interrupted";
    readonly pendingBackgroundTasks?: ReadonlyArray<{
      readonly taskId: string;
      readonly kind: "command" | "monitor" | "subagent" | "background_task";
      readonly awaited?: true;
    }>;
    readonly latestRunBackgroundWake?: boolean;
    readonly latestRunStopRequested?: boolean;
    readonly agentsWorking?: boolean;
    readonly unreachableAgentCount?: number;
    readonly planToApprove?: boolean;
  }) => {
    const pendingBackgroundTasks = overrides?.pendingBackgroundTasks ?? [];
    return resolveBackgroundThreadRunStatus({
      latestRun: {
        runId: firstRun,
        status: overrides?.status ?? "completed",
        assistantMessageId: null,
        requestedAt: "2026-03-09T10:00:00.000Z",
        startedAt: "2026-03-09T10:00:00.000Z",
        completedAt: "2026-03-09T10:05:00.000Z",
      },
      runtime: null,
      interactionMode: overrides?.planToApprove ? "plan" : "default",
      hasActionableProposedPlan: overrides?.planToApprove ?? false,
      pendingBackgroundTasks,
      agentsWorking: overrides?.agentsWorking,
      unreachableAgentCount: overrides?.unreachableAgentCount,
      source: {
        pendingBackgroundTasks,
        latestRunBackgroundWake: overrides?.latestRunBackgroundWake ?? false,
        latestRunStopRequested: overrides?.latestRunStopRequested ?? false,
      },
    });
  };

  it("suppresses Done while an agent below, awaited background work or a monitor wake holds completion, or when stop was requested", () => {
    const heldCases = [
      { latestRunStopRequested: true },
      { agentsWorking: true },
      { unreachableAgentCount: 1 },
      { pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" as const }] },
      {
        pendingBackgroundTasks: [
          { taskId: "cmd-1", kind: "command" as const, awaited: true as const },
        ],
      },
      {
        latestRunBackgroundWake: true,
        pendingBackgroundTasks: [{ taskId: "mon-1", kind: "monitor" as const }],
      },
    ];
    for (const input of heldCases) {
      expect(threadStatus(input)).toBeNull();
    }
  });

  it("keeps Done for a plan to approve, unawaited background work and non-completed outcomes", () => {
    expect(threadStatus({ planToApprove: true, agentsWorking: true })).toBe("completed");
    expect(
      threadStatus({
        pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" }],
      }),
    ).toBe("completed");
    expect(
      threadStatus({
        latestRunBackgroundWake: false,
        pendingBackgroundTasks: [{ taskId: "mon-1", kind: "monitor" }],
      }),
    ).toBe("completed");
    expect(
      threadStatus({
        status: "failed",
        agentsWorking: true,
        pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" }],
      }),
    ).toBe("failed");
    expect(
      threadStatus({
        status: "interrupted",
        latestRunStopRequested: true,
      }),
    ).toBe("interrupted");
  });
});
