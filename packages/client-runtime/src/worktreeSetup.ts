import type {
  ComputeBindingStatus,
  OrchestrationV2Run,
  WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import type { ThreadStructureTurnItem } from "./state/models.ts";
import * as DateTime from "effect/DateTime";

type SetupRun = Pick<
  OrchestrationV2Run,
  "startedAt" | "status" | "userMessageId" | "requestedAt" | "place" | "workspacePreparation"
>;

/** The run that waits for a sandbox, or whose sandbox was never made. */
export function sandboxStartRun<
  Run extends Pick<SetupRun, "startedAt" | "status" | "place" | "workspacePreparation">,
>(runs: ReadonlyArray<Run>): Run | null {
  const latest = runs.findLast((run) => run.status !== "queued");
  return latest?.place === "sandbox" &&
    latest.workspacePreparation !== undefined &&
    latest.startedAt === null &&
    (latest.status === "preparing" || latest.status === "failed" || latest.status === "interrupted")
    ? latest
    : null;
}

export const ACTIVE_RUN = new Set<SetupRun["status"]>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/**
 * Whether nothing of the thread is on its machine: it is in a sandbox, or its message waits for
 * one. `status` is null until the server has answered.
 */
export function threadInSandbox(
  status: Pick<ComputeBindingStatus, "binding" | "revision"> | null,
  runs: ReadonlyArray<Pick<SetupRun, "startedAt" | "status" | "place">>,
): boolean {
  if (status === null) return runs.some((run) => run.place === "sandbox");
  if (status.binding !== null) return true;
  const latest = runs.findLast((run) => run.status !== "queued");
  if (latest?.place !== "sandbox") return false;
  // One that returned to its machine has a later revision.
  return ACTIVE_RUN.has(latest.status) || (latest.startedAt === null && status.revision === 0);
}

const SANDBOX_STAGES = (["fetch", "checkout", "agent"] as const).map((id) => ({
  id,
  status: "pending" as const,
  startedAt: null,
  endedAt: null,
  percent: null,
  detail: null,
  tail: [],
}));

/** The card of a sandbox start as its run tells it, for a client without a live snapshot. */
export function recordedSandboxStart(
  runs: ReadonlyArray<OrchestrationV2Run>,
  items: ReadonlyArray<ThreadStructureTurnItem>,
): WorktreeSetupSnapshot | null {
  const run = sandboxStartRun(runs);
  if (run === null) return null;
  const waiting = run.status === "preparing";
  const item = items.findLast(
    (candidate) =>
      candidate.runId === run.id &&
      candidate.type === "error" &&
      candidate.failure.sandbox !== undefined,
  );
  const failure = item?.type === "error" ? item.failure : null;
  const { workspacePreparation: strategy } = run;
  return {
    threadId: run.threadId,
    phase: waiting ? "running" : run.status === "failed" ? "failed" : "cancelled",
    startedAt: DateTime.formatIso(run.requestedAt),
    endedAt: waiting ? null : DateTime.formatIso(run.completedAt ?? run.requestedAt),
    branch: null,
    baseRef: (strategy?.type === "worktree" ? strategy.baseRef : strategy?.branch) ?? null,
    worktreePath: null,
    setupScript: null,
    stages: waiting ? SANDBOX_STAGES : [],
    error: failure?.message ?? null,
    sequence: 0,
    sandbox: failure?.sandbox ?? (run.continuesSandbox ? { continues: true } : {}),
  };
}

export function resolveVisibleWorktreeSetup(input: {
  live: WorktreeSetupSnapshot | null;
  recorded: WorktreeSetupSnapshot | null;
  runs: ReadonlyArray<SetupRun>;
  /** User messages the client shows or has submitted, including optimistic and steering sends. */
  userMessages: ReadonlyArray<{ readonly id: string; readonly createdAt: string }>;
}): WorktreeSetupSnapshot | null {
  // One that began before the newest sandbox start was asked for is an earlier message's.
  const snapshot =
    input.live &&
    (!input.recorded || Date.parse(input.live.startedAt) >= Date.parse(input.recorded.startedAt))
      ? input.live
      : input.recorded;
  if (!snapshot) return null;
  if (snapshot.phase === "running") return snapshot;
  // Its run is the thread's newest, and starting that on the machine takes the card away.
  if (snapshot.sandbox !== undefined) {
    const latest = input.runs.findLast((run) => run.status !== "queued");
    if (latest === undefined) return snapshot;
    return (snapshot.phase === "done" ? latest.place === "sandbox" : sandboxStartRun([latest]))
      ? snapshot
      : null;
  }
  const sentAt = new Map(input.userMessages.map((message) => [message.id, message.createdAt]));
  for (const run of input.runs) {
    // Queued follow-ups live in the queue, not the transcript.
    if (run.status === "queued" && !sentAt.has(run.userMessageId)) {
      sentAt.set(run.userMessageId, DateTime.formatIso(run.requestedAt));
    }
  }
  const latestFollowUp =
    sentAt.size > 1 ? Math.max(...[...sentAt.values()].map((at) => Date.parse(at))) : null;
  if (latestFollowUp !== null && !worktreeSetupSettledAfter(snapshot, latestFollowUp)) return null;
  if (snapshot.phase !== "done") return snapshot;
  if (!input.runs.some((run) => run.startedAt !== null)) return snapshot;
  return snapshot.stages.some((stage) => stage.status === "failed") ? snapshot : null;
}

/**
 * The follow-up turn (index into `userMessagesSentAt`, oldest first) that a handed-off setup
 * settled in, or -1 when it settled during the first turn.
 */
export function worktreeSetupSettledTurn(
  snapshot: WorktreeSetupSnapshot,
  userMessagesSentAt: ReadonlyArray<string>,
): number {
  return userMessagesSentAt.findLastIndex(
    (sentAt, turn) => turn > 0 && worktreeSetupSettledAfter(snapshot, sentAt),
  );
}

/** The message (index into `userMessagesSentAt`, oldest first) whose turn waits for the sandbox. */
export const sandboxStartMessage = (
  snapshot: WorktreeSetupSnapshot,
  userMessagesSentAt: ReadonlyArray<string>,
): number =>
  worktreeSetupAgentStarted(snapshot)
    ? Math.max(0, worktreeSetupSettledTurn(snapshot, userMessagesSentAt))
    : userMessagesSentAt.length - 1;

function worktreeSetupSettledAfter(
  snapshot: WorktreeSetupSnapshot,
  sentAt: string | number,
): boolean {
  const sent = typeof sentAt === "number" ? sentAt : Date.parse(sentAt);
  return snapshot.endedAt !== null && Date.parse(snapshot.endedAt) > sent;
}

export function worktreeSetupAgentStarted(snapshot: WorktreeSetupSnapshot): boolean {
  return snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "done");
}

export interface HeldWorktreeSetup {
  readonly snapshot: WorktreeSetupSnapshot;
  readonly released: boolean;
}

// The tracker restarts sequences once it drops a finished setup, so sequences only order
// snapshots of the same attempt.
export function holdWorktreeSetupSnapshot(
  held: HeldWorktreeSetup | null,
  latest: WorktreeSetupSnapshot | null,
): HeldWorktreeSetup | null {
  if (latest === null) {
    // The server only drops a snapshot after setup ends, so a held running one is stale.
    if (!held || held.snapshot.phase === "running") return null;
    return held.released ? held : { ...held, released: true };
  }
  if (held?.snapshot === latest && !held.released) return held;
  return held &&
    !held.released &&
    held.snapshot.threadId === latest.threadId &&
    held.snapshot.attemptId === latest.attemptId &&
    held.snapshot.sequence > latest.sequence
    ? held
    : { snapshot: latest, released: false };
}
