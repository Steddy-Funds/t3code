import type { OrchestrationV2RunStatus, RunId } from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { mSource, msg } from "gt-react";

import { RELEASED_COMPLETION_GRACE_MS } from "@t3tools/client-runtime/state/thread-notifications";
import { agentsHoldThread, planAwaitsUser } from "@t3tools/client-runtime/state/thread-status";
import type { MessageResolver } from "../i18n/messages";
import type { SidebarThreadSummary } from "../types";
import {
  runOutcomeText,
  THREAD_STATUS_TEXT,
} from "@t3tools/client-runtime/state/thread-activity-announcement";

export interface BackgroundThreadSnapshot {
  readonly key: string;
  readonly title: string;
  readonly request: "approval" | "input" | "plan" | null;
  /** A subagent's request is keyed by the child's own request id, never the parent's. */
  readonly requestId: string | null;
  /** Names one ask that can leave the thread and come back: an agent's, or a plan. */
  readonly returningRequest: string | null;
  readonly runId: RunId | null;
  readonly runStatus: OrchestrationV2RunStatus | null;
  /** The run doing work now, which can be older than a queued run cancelled while it ran. */
  readonly activeRunId: RunId | null;
  /** Whether an agent on another machine still works is not known yet. */
  readonly unconfirmed: boolean;
  /** A snoozed thread stays hidden until its timer, so it stays quiet too. */
  readonly snoozed: boolean;
}

/** Another agent often starts right after the last one, so Done waits as long as a notification's does. */
export function createReleasedCompletionGrace() {
  const heldUntil = new Map<string, number>();
  return {
    settle(
      key: string,
      thread: {
        readonly held: boolean;
        readonly runStatus: OrchestrationV2RunStatus | null;
      },
      nowMs: number,
    ): { readonly runStatus: OrchestrationV2RunStatus | null; readonly checkAt: number | null } {
      if (thread.held) heldUntil.set(key, nowMs + RELEASED_COMPLETION_GRACE_MS);
      const until = heldUntil.get(key) ?? 0;
      if (thread.runStatus === "completed" && until > nowMs) {
        return { runStatus: null, checkAt: until };
      }
      if (!thread.held) heldUntil.delete(key);
      return { runStatus: thread.runStatus, checkAt: null };
    },
  };
}

/** Suppresses Done announcements for stopped or quiet runs, agents at work below, awaited background work, and monitor wakes. */
export function resolveBackgroundThreadRunStatus(
  thread: Pick<
    SidebarThreadSummary,
    | "agentsWorking"
    | "hasActionableProposedPlan"
    | "interactionMode"
    | "latestRun"
    | "pendingBackgroundTasks"
    | "planReadyAt"
    | "settledOverride"
    | "runtime"
    | "unreachableAgentCount"
  > & {
    readonly source: Pick<
      SidebarThreadSummary["source"],
      | "latestRunBackgroundWake"
      | "latestRunQuiet"
      | "latestRunStopRequested"
      | "pendingBackgroundTasks"
    >;
  },
): OrchestrationV2RunStatus | null {
  const status = thread.latestRun?.status ?? null;
  if (
    status === "completed" &&
    (thread.source.latestRunStopRequested === true ||
      thread.source.latestRunQuiet === true ||
      (!planAwaitsUser(thread) &&
        (agentsHoldThread(thread) ||
          backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks))) ||
      monitorHoldsWakeCompletion(thread.source))
  ) {
    return null;
  }
  return status;
}

interface BackgroundThreadMemoryEntry {
  readonly request: BackgroundThreadSnapshot["request"];
  readonly requestId: string | null;
  /** The returning requests it had so far, so none is told twice. */
  readonly asked: ReadonlySet<string>;
  /** The last run whose ending is known, so each run's ending is announced once. */
  readonly settledRunId: RunId | null;
}

const NOTHING_ASKED: ReadonlySet<string> = new Set();

export type BackgroundThreadMemory = ReadonlyMap<string, BackgroundThreadMemoryEntry>;

/**
 * Only live environments supply threads. First sightings establish a silent baseline
 * so opening the app or reconnecting does not read out every thread.
 */
export function nextBackgroundThreadAnnouncement(
  previous: BackgroundThreadMemory,
  threads: ReadonlyArray<BackgroundThreadSnapshot>,
  openThreadKey: string | null,
  resolve: MessageResolver = mSource,
): { readonly memory: BackgroundThreadMemory; readonly announcement: string | null } {
  const memory = new Map<string, BackgroundThreadMemoryEntry>();
  const announcements: string[] = [];
  for (const thread of threads) {
    const before = previous.get(thread.key);
    // Its first sighting counts once every machine it has an agent on has answered.
    if (before === undefined && thread.unconfirmed) continue;
    const asked = before?.asked ?? NOTHING_ASKED;
    const known = thread.returningRequest === null || asked.has(thread.returningRequest);
    const outcome = runOutcomeText(thread.runStatus, resolve);
    const settled = outcome !== null || thread.runStatus === "rolled_back";
    memory.set(thread.key, {
      request: thread.request,
      requestId: thread.requestId,
      asked: known ? asked : new Set(asked).add(thread.returningRequest!),
      settledRunId: settled ? thread.runId : (before?.settledRunId ?? null),
    });
    if (before === undefined || thread.key === openThreadKey || thread.snoozed) continue;
    if (
      thread.request !== null &&
      (thread.returningRequest === null || !known) &&
      (thread.request !== before.request || thread.requestId !== before.requestId)
    ) {
      announcements.push(
        resolve(
          msg`${{ status: resolve(THREAD_STATUS_TEXT[thread.request]) }}: ${{ title: thread.title }}`,
        ),
      );
    }
    // While another run still works, the latest run's ending (a queued message
    // cancelled before it started) isn't the thread finishing. The shell then
    // only reports the latest run, so the working run's own ending stays quiet.
    const anotherRunWorking = thread.activeRunId !== null && thread.activeRunId !== thread.runId;
    // The run that ended on a plan is told as the plan.
    const planned = thread.request === "plan" && thread.runStatus === "completed";
    if (outcome !== null && !planned && thread.runId !== before.settledRunId && !anotherRunWorking) {
      announcements.push(resolve(msg`${{ status: outcome }}: ${{ title: thread.title }}`));
    }
  }
  return {
    memory,
    announcement: announcements.length === 0 ? null : announcements.join(". "),
  };
}
