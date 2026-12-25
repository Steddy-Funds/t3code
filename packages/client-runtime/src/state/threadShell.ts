import { mSource, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import {
  isListedAppThread,
  isPromotableAppThread,
  type ThreadWithLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ArchivedSnapshotEntry } from "./archivedThreads.ts";
import { sameData, sameDataIgnoring } from "./sameData.ts";
import { getShellArrayReplacementIndex } from "./shellReducer.ts";

import type { EnvironmentThreadShell, PendingSubagentRequest, ThreadAgents } from "./models.ts";
import {
  delegatedChildIsWorking,
  environmentIsUnreachable,
  laterStamp,
  NO_THREAD_AGENTS,
  presentThreadShell,
  shellRuntime,
  threadFollowsConnection,
  threadRuntimeIsActive,
} from "./models.ts";
import { createListedThreadGroupsCache } from "./threadGroups.ts";
import { hiddenThreadKeys, NO_HIDDEN_THREADS } from "./threadTagFilter.ts";
import {
  type AgentEnvironmentState,
  type AgentTree,
  buildAgentTree,
  sameAgentTree,
} from "./threadRelationships.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellState } from "./shell.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_SCOPED_THREAD_REFS: ReadonlyArray<ScopedThreadRef> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();
const EMPTY_SIDE_CHATS_BY_PARENT: ReadonlyMap<
  ThreadId,
  ReadonlyArray<OrchestrationV2ThreadShell>
> = new Map();
const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);

interface AgentWork {
  /** By thread key, for threads whose agents say something. */
  readonly agents: ReadonlyMap<string, ThreadAgents>;
  readonly unreachable: ReadonlySet<EnvironmentId>;
}

const NO_AGENT_WORK: AgentWork = { agents: new Map(), unreachable: new Set() };

/** An agent that was deleted or archived on its own machine, and the thread that still names it. */
export interface GoneAgent {
  readonly parent: ScopedThreadRef;
  readonly agent: ScopedThreadRef;
}
export type GoneAgents = ReadonlyMap<string, GoneAgent>;
const NO_GONE_AGENTS: GoneAgents = new Map();

/** `ThreadAgents` while it is gathered: the offline agents by thread key, so none counts twice. */
type AgentsBelow = Omit<ThreadAgents, "offline"> & { readonly offline: ReadonlySet<string> };

/** Adds what an agent says to a thread above it; false when the thread had all of it. */
function addAgentsBelow(agents: Map<string, AgentsBelow>, key: string, below: AgentsBelow) {
  const before = agents.get(key);
  const next: AgentsBelow = {
    working: below.working || before?.working === true,
    offline: new Set([...(before?.offline ?? []), ...below.offline]),
    endedAt: laterStamp(before?.endedAt ?? null, below.endedAt),
    unconfirmed: below.unconfirmed || before?.unconfirmed === true,
  };
  if (
    next.working === (before?.working ?? false) &&
    next.offline.size === (before?.offline.size ?? 0) &&
    next.endedAt === (before?.endedAt ?? null) &&
    next.unconfirmed === (before?.unconfirmed ?? false)
  ) {
    return false;
  }
  agents.set(key, next);
  return true;
}

/** When the agent or one below it last finished, by its own machine's word. */
function agentEndedAt(thread: OrchestrationV2ThreadShell): string | null {
  const { status } = thread;
  const ended =
    status === "completed" ||
    status === "failed" ||
    status === "idle" ||
    // One that was asked to stop is no news.
    ((status === "interrupted" || status === "cancelled") &&
      thread.latestRunStopRequested !== true);
  const own = ended ? (thread.latestRunCompletedAt ?? null) : null;
  return laterStamp(
    own === null ? null : DateTime.formatIso(own),
    thread.agentsEndedAt === undefined ? null : DateTime.formatIso(thread.agentsEndedAt),
  );
}

/** The thread an agent or side chat is counted under, on whichever machine that one runs. */
export function agentParentRef(
  environmentId: EnvironmentId,
  thread: Pick<OrchestrationV2ThreadShell, "lineage" | "delegatedFrom">,
): ScopedThreadRef | null {
  const { parentThreadId, relationshipToParent, sideChat } = thread.lineage;
  return parentThreadId !== null && (relationshipToParent === "subagent" || sideChat === true)
    ? { environmentId, threadId: parentThreadId }
    : (thread.delegatedFrom ?? null);
}

function sameMembers<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  return left.size === right.size && [...left].every((member) => right.has(member));
}

export interface AgentLineageNode {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  /** Its environment is out of reach, so `thread` is the last state seen. */
  readonly unreachable: boolean;
  readonly thread: OrchestrationV2ThreadShell;
}

export interface AgentTreeSummary {
  /** Live agents in the tree, the thread itself included. */
  readonly live: number;
  /** Every agent in the tree, the thread itself included. */
  readonly size: number;
  /** Live agents below the thread. */
  readonly descendantsLive: number;
  /** Agents last seen at work in an environment this client cannot reach, not counted as live. */
  readonly unreachable: number;
}

/** How long a dropped connection keeps the last state of its agents. */
const BRIEF_RECONNECT_MS = 5_000;
/** How long a connected machine has to send its thread list before it counts as out of reach. */
const THREAD_LIST_WAIT_MS = 30_000;

const EMPTY_AGENT_TREE_SUMMARY: AgentTreeSummary = {
  live: 0,
  size: 0,
  descendantsLive: 0,
  unreachable: 0,
};
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Promoted children always have their own row. An unpromoted remote task also keeps its
 * row when this client cannot list the parent that delegated it.
 */
export function isShownUnderParent(
  ref: ScopedThreadRef,
  thread: ThreadWithLineage,
  delegatedUnderParent: ReadonlySet<string>,
): boolean {
  return !isListedAppThread(
    thread,
    delegatedUnderParent.size > 0 && delegatedUnderParent.has(threadKey(ref)),
  );
}

/**
 * Keys of the copies that moved threads left behind, where this client also lists the thread
 * they continue as. The two are one conversation, so lists show only where it continues. A copy
 * whose continuation the client cannot list stays, and opening it follows the move, unless
 * `movedCopyKeysAtom` dropped it because the continuation was archived or deleted.
 */
export function movedThreadCopyKeys(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
      readonly handoff?: EnvironmentThreadShell["handoff"];
    }
  >,
): ReadonlySet<string> {
  const departed: Array<{ readonly key: string; readonly continuesAs: string }> = [];
  for (const thread of threads) {
    if (thread.handoff?.state === "departed") {
      departed.push({
        key: threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        continuesAs: threadKey({
          environmentId: thread.handoff.environmentId,
          threadId: thread.handoff.threadId,
        }),
      });
    }
  }
  if (departed.length === 0) return new Set();
  const listed = new Set(
    threads.map((thread) =>
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  return new Set(departed.flatMap((copy) => (listed.has(copy.continuesAs) ? [copy.key] : [])));
}

export function threadPromotionAction(
  thread: ThreadWithLineage & {
    readonly archivedAt: OrchestrationV2ThreadShell["archivedAt"] | string;
  },
  supported: boolean | undefined,
  resolve: M = mSource,
) {
  if (supported !== true || thread.archivedAt != null || !isPromotableAppThread(thread))
    return null;
  return thread.promotedAt == null
    ? { id: "promote" as const, label: resolve(msg("Show as top-level thread")) }
    : { id: "demote" as const, label: resolve(msg("Show under parent")) };
}

/** Mirror the server's local cascade, including nested subagents and side chats but stopping at forks. */
export function threadDeletionCascadeIds(
  targets: Iterable<ThreadId>,
  threads: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id" | "lineage">>,
): ReadonlySet<ThreadId> {
  const children = new Map<ThreadId, ThreadId[]>();
  for (const { id, lineage } of threads) {
    const parent = lineage.parentThreadId;
    if (parent === null || (lineage.relationshipToParent !== "subagent" && !lineage.sideChat))
      continue;
    const siblings = children.get(parent);
    if (siblings) siblings.push(id);
    else children.set(parent, [id]);
  }
  const deleted = new Set(targets);
  for (const parent of deleted) {
    for (const child of children.get(parent) ?? []) deleted.add(child);
  }
  return deleted;
}

export function threadDeletionMessage(
  message: string,
  targets: ReadonlyArray<ScopedThreadRef | Pick<EnvironmentThreadShell, "environmentId" | "id">>,
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "lineage" | "title" | "promotedAt">
  >,
  resolve: M = mSource,
  archives: ReadonlyArray<ArchivedSnapshotEntry> = [],
): string {
  const selections = new Map<EnvironmentId, Set<ThreadId>>();
  for (const target of targets) {
    const id = "threadId" in target ? target.threadId : target.id;
    const selected = selections.get(target.environmentId);
    if (selected) selected.add(id);
    else selections.set(target.environmentId, new Set([id]));
  }
  const titles: string[] = [];
  for (const [environmentId, selected] of selections) {
    const archived = archives.find((entry) => entry.environmentId === environmentId);
    const local = [
      ...threads.filter((thread) => thread.environmentId === environmentId),
      ...(archived?.snapshot.threads ?? []),
    ];
    const promoted = local.filter(
      (thread) => thread.promotedAt != null && !selected.has(thread.id),
    );
    if (promoted.length === 0) continue;
    const cascade = threadDeletionCascadeIds(selected, local);
    for (const thread of promoted) {
      if (cascade.has(thread.id)) titles.push(`• ${thread.title}`);
    }
  }
  return titles.length === 0
    ? message
    : [message, resolve(msg("Promoted threads that will also be deleted")), ...titles].join("\n");
}

export function lineageParentRef(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "lineage" | "delegatedFrom">,
): ScopedThreadRef | null {
  if (thread.delegatedFrom != null) {
    const { environmentId, threadId } = thread.delegatedFrom;
    return { environmentId, threadId };
  }
  const threadId = thread.lineage.parentThreadId;
  return threadId === null ? null : { environmentId: thread.environmentId, threadId };
}

// A child without its own row is represented by its nearest listed ancestor. A broken chain
// (missing or archived parent, cycle) resolves to the thread itself, which then matches no row.
export function resolveListedAncestorThreadRef(
  ref: ScopedThreadRef,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "promotedAt" | "archivedAt"
  >[],
): ScopedThreadRef {
  const findThread = (target: ScopedThreadRef) =>
    threads.find(
      (thread) => thread.id === target.threadId && thread.environmentId === target.environmentId,
    );
  const visited = new Set<string>();
  let current = ref;
  let thread = findThread(current);
  while (thread !== undefined) {
    if (isListedAppThread(thread)) return current;
    const parent = lineageParentRef(thread);
    if (parent === null) return ref;
    // Mirrors delegatedUnderParent: a task whose parent is not listed keeps its own row.
    if (thread.delegatedFrom != null && findThread(parent)?.archivedAt !== null) return current;
    if (visited.has(threadKey(current))) return ref;
    visited.add(threadKey(current));
    current = parent;
    thread = findThread(current);
  }
  return ref;
}

function childRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const request = thread.pendingRuntimeRequest;
  if (request === null || request.kind === "auth_refresh") return null;
  return {
    kind: request.kind === "user_input" ? "user_input" : "approval",
    id: request.id,
    createdAt: DateTime.formatIso(request.createdAt),
  };
}

/** Provider-native
    subagents ask on their parent, so they are skipped. */
function waitingRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const wait = thread.pendingBackgroundTasks?.find((task) => task.needsUserAction);
  return wait
    ? {
        kind: "user_input",
        id: wait.taskId,
        createdAt: wait.needsUserActionAt ?? DateTime.formatIso(thread.updatedAt),
      }
    : null;
}

export function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  if (
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread)
  ) {
    return null;
  }
  // A link card still asks the user after the run that posted it ends.
  return (
    (isChildRunLive(thread) || thread.pendingRuntimeRequest?.userOnly === true
      ? childRequest(thread)
      : null) ?? waitingRequest(thread)
  );
}

/** A user-only card keeps its mark through roll-ups; clients see it as user_input. */
type RolledUpRequest = Omit<PendingSubagentRequest, "kind"> & {
  readonly kind: PendingSubagentRequest["kind"] | "user_only_input";
};

const REQUEST_RANK = { user_input: 0, user_only_input: 1, approval: 2 } as const;

const stronger = <B extends RolledUpRequest | null>(a: RolledUpRequest | null | undefined, b: B) =>
  a == null || (b !== null && outranks(b, a)) ? b : a;

const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: PendingSubagentRequest | null,
): RolledUpRequest | null =>
  request?.kind === "user_input" &&
  (thread.pendingRuntimeRequest?.userOnly === true ||
    backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? []))
    ? { ...request, kind: "user_only_input" }
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
function sideChatRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  return thread.lineage.sideChat === true ? (childRequest(thread) ?? waitingRequest(thread)) : null;
}

/** An approval wins over a question; among equals the newest shows, so a visit marks what it saw. */
function outranks(next: RolledUpRequest, current: RolledUpRequest | undefined): boolean {
  if (current === undefined) return true;
  if (next.kind !== current.kind) return REQUEST_RANK[next.kind] > REQUEST_RANK[current.kind];
  return Date.parse(next.createdAt) > Date.parse(current.createdAt);
}

const sameRequest = (left: RolledUpRequest | undefined, right: RolledUpRequest) =>
  left !== undefined && left.kind === right.kind && left.id === right.id;

const asksParent = (thread: OrchestrationV2ThreadShell) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

/**
 * The threads to flag for a subagent's live approval, up its
 * subagent chain and through a side chat to its parent. `delegated` are tasks this
 * environment's threads delegated to linked environments, with what each one, or its
 * own subagents, asks.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  const threadOf = (threadId: ThreadId) =>
    (byId ??= new Map(threads.map((thread) => [thread.id, thread] as const))).get(threadId);
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = threadOf(parentId);
      // A live coordinator can answer child questions. An idle one is woken for it, but the user is
      // asked at once: that run can take minutes, and often leaves the question to them.
      if (request.kind === "user_input" && (parent === undefined || isChildRunLive(parent))) return;
      requests.set(parentId, stronger(requests.get(parentId), request));
      parentId =
        parent?.promotedAt == null &&
        (parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true)
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null) {
        requests.set(parentId, stronger(requests.get(parentId), request));
      }
      continue;
    }
    if (child.promotedAt != null || child.lineage.relationshipToParent !== "subagent") continue;
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request === null) continue;
    flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

const sameRequests = (
  left: ReadonlyMap<ThreadId, RolledUpRequest>,
  right: ReadonlyMap<ThreadId, RolledUpRequest>,
): boolean => {
  if (left.size !== right.size) return false;
  for (const [threadId, request] of right) {
    if (!sameRequest(left.get(threadId), request)) return false;
  }
  return true;
};

export function childThreadInputsTitle(
  children: ReadonlyArray<Pick<EnvironmentThreadShell, "hasPendingApprovals" | "lineage">>,
  resolve: M = mSource,
): string {
  const approvals = children.filter((child) => child.hasPendingApprovals).length;
  const need = approvals === 0 ? "input" : approvals === children.length ? "approval" : "you";
  const sideChats = children.filter((child) => child.lineage.sideChat === true).length;
  const kind = sideChats === children.length ? "sideChat" : sideChats === 0 ? "subagent" : "thread";
  const count = children.length;
  if (count === 1) {
    return resolve(
      msg`${select(
        { kind },
        {
          sideChat: part`${select(
            { need },
            {
              input: "Side chat needs input",
              approval: "Side chat needs approval",
              other: "Side chat needs you",
            },
          )}`,
          other: part`${select(
            { need },
            {
              input: "Subagent needs input",
              approval: "Subagent needs approval",
              other: "Subagent needs you",
            },
          )}`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${select(
      { kind },
      {
        sideChat: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} side chats need input`,
            approval: part`${{ count: String(count) }} side chats need approval`,
            other: part`${{ count: String(count) }} side chats need you`,
          },
        )}`,
        subagent: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} subagents need input`,
            approval: part`${{ count: String(count) }} subagents need approval`,
            other: part`${{ count: String(count) }} subagents need you`,
          },
        )}`,
        other: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} threads need input`,
            approval: part`${{ count: String(count) }} threads need approval`,
            other: part`${{ count: String(count) }} threads need you`,
          },
        )}`,
      },
    )}`,
  );
}

// Quiet shells hold through recorded opens (which only rank search, read from live
// shells) and, while a run streams, through timestamps, item counts and latest message.
// Only the zero crossing of the counts says whether a running thread has started. Once
// the run stops every other field counts again, so snooze wakes and failure times update.
function sameQuietThreadShell(
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
): boolean {
  return (
    previous.environmentId === next.environmentId &&
    previous.connectionPhase === next.connectionPhase &&
    previous.pendingSubagentRequest === next.pendingSubagentRequest &&
    previous.agentsWorking === next.agentsWorking &&
    previous.unreachableAgentCount === next.unreachableAgentCount &&
    previous.agentsEndedAt === next.agentsEndedAt &&
    sameQuietThread(previous.source, next.source, threadRuntimeIsActive(next.runtime))
  );
}

// Subscribe to the list once. Keeping its live rows alongside the quiet ones lets us
// skip rows whose last change was an open or a streaming tick.
function quietRows<Row>(
  source: Atom.Atom<ReadonlyArray<Row>>,
  key: (row: Row) => string,
  same: (held: Row, live: Row) => boolean,
) {
  const rows = Atom.make((get) => {
    const live = get(source);
    const previous = Option.getOrNull(get.self<{ live: typeof live; quiet: typeof live }>());
    if (!previous?.live.length) return { live, quiet: live };
    let byKey: Map<string, Row> | undefined;
    const quiet = live.map((row, index) => {
      let held = previous.quiet[index];
      if (held !== undefined && previous.live[index] === row) return held;
      // A family can insert or remove rows ahead of another family's streaming thread.
      if (held === undefined && byKey === undefined) return row;
      if (held === undefined || key(held) !== key(row)) {
        byKey ??= new Map(previous.quiet.map((item) => [key(item), item]));
        held = byKey.get(key(row));
      }
      return held !== undefined && held !== row && same(held, row) ? held : row;
    });
    return { live, quiet };
  });
  return Atom.make((get) => get(rows).quiet).pipe(Atom.withEquality(arrayElementsEqual<Row>));
}

const shellKey = (thread: EnvironmentThreadShell) =>
  threadKey({ environmentId: thread.environmentId, threadId: thread.id });

const sameQuietThreadShellAndOpens = (
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
) => sameData(previous.source.opens, next.source.opens) && sameQuietThreadShell(previous, next);

/**
 * A quiet list of its own over `source`. It starts from live rows each time a reader mounts it,
 * so a picker that opens mid-run sorts by current timestamps rather than ones the shared list held.
 * `followOpens` is for a list that ranks by recorded opens, so a pick on another client moves it.
 */
export function quietThreadShellList(
  source: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>,
  options?: { readonly followOpens?: boolean },
) {
  return quietRows(
    source,
    shellKey,
    options?.followOpens === true ? sameQuietThreadShellAndOpens : sameQuietThreadShell,
  );
}

/** The server's side of `sameQuietThreadShell`. `running`: the run of `after` is active. */
export interface ThreadWorkspace {
  readonly projectId: OrchestrationV2ThreadShell["projectId"];
  readonly worktreePath: OrchestrationV2ThreadShell["worktreePath"];
}

const QUIET_IDLE_IGNORED_KEYS: ReadonlySet<string> = new Set(["opens"]);
const QUIET_RUNNING_IGNORED_KEYS: ReadonlySet<string> = new Set([
  "opens",
  "updatedAt",
  "itemCount",
  "visibleItemCount",
  "latestVisibleMessage",
]);

export function sameQuietThread(
  before: OrchestrationV2ThreadShell,
  after: OrchestrationV2ThreadShell,
  running: boolean,
): boolean {
  if (!running) {
    return sameDataIgnoring(before, after, QUIET_IDLE_IGNORED_KEYS);
  }
  return (
    before.itemCount > 0 === after.itemCount > 0 &&
    before.visibleItemCount > 0 === after.visibleItemCount > 0 &&
    sameDataIgnoring(before, after, QUIET_RUNNING_IGNORED_KEYS)
  );
}

const threadShellIndexes = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>
>();
const presentedThreadShells = new WeakMap<
  OrchestrationV2ThreadShell,
  Map<EnvironmentId, EnvironmentThreadShell>
>();

/**
 * One thread's presented shell row from its environment's snapshot, or null while the snapshot
 * lacks it. The row keeps its identity while the source row is unchanged, whoever reads it.
 */
export function selectThreadShell(
  snapshot: OrchestrationV2ShellSnapshot | null,
  ref: ScopedThreadRef,
): EnvironmentThreadShell | null {
  if (snapshot === null) return null;
  let index = threadShellIndexes.get(snapshot.threads);
  if (index === undefined) {
    index = new Map(snapshot.threads.map((thread) => [thread.id, thread] as const));
    threadShellIndexes.set(snapshot.threads, index);
  }
  const source = index.get(ref.threadId);
  if (source === undefined) return null;
  let byEnvironment = presentedThreadShells.get(source);
  if (byEnvironment === undefined) {
    byEnvironment = new Map();
    presentedThreadShells.set(source, byEnvironment);
  }
  let row = byEnvironment.get(ref.environmentId);
  if (row === undefined) {
    row = presentThreadShell(ref.environmentId, source);
    byEnvironment.set(ref.environmentId, row);
  }
  return row;
}

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /** Whether the environment's shell is live, and the threads it saw removed this generation. */
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<EnvironmentShellState, "status" | "removedAt">>;
  /** The current shell generation's family read for a thread (`createThreadFamilyAtoms`). */
  readonly threadFamilyAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>;
  /** Tags whose threads display lists leave out; null while the filter is off. */
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** The environment's Thread groups setting. While off, its threads read as having no group. */
  readonly threadGroupsEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  // Point reads and aggregate lists share values without keeping an atom alive
  // for every listed thread. Replaced source objects can be collected.
  // One presented shell per environment, replaced when the request it shows changes.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Map<string, EnvironmentThreadShell>
  >();
  const scopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
    connectionPhase: EnvironmentConnectionPhase | undefined,
    agentWork: AgentWork = NO_AGENT_WORK,
  ) => {
    let byEnvironment = scopedThreads.get(thread);
    if (byEnvironment === undefined) {
      byEnvironment = new Map();
      scopedThreads.set(thread, byEnvironment);
    }
    const request = subagentRequests.get(thread.id) ?? null;
    const agents =
      agentWork.agents.size === 0
        ? NO_THREAD_AGENTS
        : (agentWork.agents.get(threadKey({ environmentId, threadId: thread.id })) ??
          NO_THREAD_AGENTS);
    const key = `${environmentId}:${request?.kind ?? ""}:${agents.working}:${agents.offline}:${agents.endedAt}`;
    let value = byEnvironment.get(key);
    if (value === undefined || value.pendingSubagentRequest !== request) {
      value = presentThreadShell(environmentId, thread, request, agents);
      byEnvironment.set(key, value);
    }
    // A reconnect flips the phase of every environment at once. Idle rows keep their
    // identity, or each flip rebuilds every list holding them once per row.
    if (connectionPhase === undefined || !threadFollowsConnection(value)) return value;
    const phasedKey = `${key}:${connectionPhase}`;
    let phased = byEnvironment.get(phasedKey);
    if (phased === undefined || phased.pendingSubagentRequest !== request) {
      phased = { ...value, connectionPhase };
      byEnvironment.set(phasedKey, phased);
    }
    return phased;
  };

  // One copy for each thread, so rows keep their identity between snapshots.
  const ungrouped = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      let threads = get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS;
      if (
        !get(input.threadGroupsEnabledAtom(environmentId)) &&
        threads.some((thread) => thread.group)
      ) {
        threads = threads.map((thread) => {
          if (!thread.group) return thread;
          let copy = ungrouped.get(thread);
          if (!copy) ungrouped.set(thread, (copy = { ...thread, group: null }));
          return copy;
        });
      }
      // A family changes the list and its visibility filter together. Publish inside
      // the batch so subscribers never see new children with the old hidden keys.
      Atom.batch(() => get.setSelf(threads));
      return threads;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`)),
  );

  const shellIsLiveAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(input.shellStateAtom(environmentId)).status === "live").pipe(
      Atom.withLabel(`environment-shell-is-live:${environmentId}`),
    ),
  );

  // A socket drops for a moment often, and its agents work on meanwhile. Only a connection that
  // stays away takes them out of the counts, or one that never sends its threads, and only one
  // that sent them puts them in again.
  const unreachableAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): boolean => {
      const phase = get(input.connectionPhaseAtom(environmentId));
      const before = Option.getOrUndefined(get.self<boolean>());
      if (phase === "connecting") return before ?? false;
      const silent = phase === "connected" && !get(shellIsLiveAtom(environmentId));
      if (silent && before === true) return true;
      if (!silent && (phase !== "reconnecting" || before !== false)) {
        return environmentIsUnreachable(phase);
      }
      const patience = silent ? THREAD_LIST_WAIT_MS : BRIEF_RECONNECT_MS;
      // oxlint-disable-next-line effecttsgo/global-timers -- Atoms compute outside an Effect runtime.
      const timer = setTimeout(() => get.setSelf(true), patience);
      get.addFinalizer(() => clearTimeout(timer));
      return false;
    }).pipe(Atom.withLabel(`environment-unreachable:${environmentId}`)),
  );

  // What the agents below each thread say about it. A side chat answers on the side: neither it nor
  // its agents keep the thread it was opened from going.
  let previousAgentWork: AgentWork = NO_AGENT_WORK;
  const agentWorkAtom = Atom.make((get): AgentWork => {
    const environments = new Map<EnvironmentId, "live" | "settling" | "unreachable">();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      environments.set(
        environmentId,
        get(unreachableAtom(environmentId))
          ? "unreachable"
          : get(shellIsLiveAtom(environmentId))
            ? "live"
            : "settling",
      );
    }
    const agents = new Map<string, AgentsBelow>();
    const isOffline = ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
      environments.get(environmentId) === "unreachable";
    for (const [environmentId, reach] of environments) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (thread.archivedAt !== null || thread.lineage.sideChat === true) continue;
        const own = threadKey({ environmentId, threadId: thread.id });
        const offline = new Set<string>();
        let unconfirmed = false;
        for (const agent of thread.remoteAgents ?? []) {
          if (isOffline(agent)) {
            if (agent.working) offline.add(threadKey(agent));
          } else if (environments.get(agent.environmentId) === "settling") {
            unconfirmed = true;
          }
        }
        if (offline.size > 0 || unconfirmed) {
          addAgentsBelow(agents, own, { working: false, offline, endedAt: null, unconfirmed });
        }
        let parent = agentParentRef(environmentId, thread);
        if (parent === null) continue;
        const atWork =
          delegatedChildIsWorking(thread) ||
          backgroundWorkHoldsCompletion(
            (thread.pendingBackgroundTasks ?? []).filter(
              (task) =>
                task.kind !== "subagent" ||
                task.remoteChild === undefined ||
                !isOffline(task.remoteChild),
            ),
          );
        if (atWork && reach === "unreachable") offline.add(own);
        const elsewhere = thread.delegatedFrom != null;
        // A parent's server says when its own agents ended, unless it is too old to count them.
        const unsaid =
          elsewhere ||
          get(environmentThreadIndexAtom(environmentId)).get(parent.threadId)?.agentCount ===
            undefined;
        const below: AgentsBelow = {
          working: atWork && reach !== "unreachable",
          offline,
          endedAt: unsaid ? agentEndedAt(thread) : null,
          unconfirmed: unconfirmed || (elsewhere && reach === "settling"),
        };
        while (parent !== null) {
          // A thread that has all of it passed it on to the ones above already.
          if (!addAgentsBelow(agents, threadKey(parent), below)) break;
          const above: OrchestrationV2ThreadShell | undefined = environments.has(
            parent.environmentId,
          )
            ? get(environmentThreadIndexAtom(parent.environmentId)).get(parent.threadId)
            : undefined;
          parent =
            above === undefined || above.lineage.sideChat === true
              ? null
              : agentParentRef(parent.environmentId, above);
        }
      }
    }
    const next = new Map<string, ThreadAgents>();
    let changed = agents.size !== previousAgentWork.agents.size;
    for (const [key, { offline, ...rest }] of agents) {
      const before = previousAgentWork.agents.get(key);
      const value = { ...rest, offline: offline.size };
      const same = before !== undefined && sameData(before, value);
      next.set(key, same ? before : value);
      changed ||= !same;
    }
    const unreachable = new Set(
      [...environments].flatMap(([id, reach]) => (reach === "unreachable" ? [id] : [])),
    );
    if (changed || !sameMembers(previousAgentWork.unreachable, unreachable)) {
      previousAgentWork = {
        agents: changed ? next : previousAgentWork.agents,
        unreachable: sameMembers(previousAgentWork.unreachable, unreachable)
          ? previousAgentWork.unreachable
          : unreachable,
      };
    }
    return previousAgentWork;
  }).pipe(Atom.withLabel("environment-agent-work"));

  /** What the agents below the environment's threads say, for readers of its raw shells. */
  const threadAgentsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, ThreadAgents> => {
      const agents = new Map<ThreadId, ThreadAgents>();
      for (const [key, value] of get(agentWorkAtom).agents) {
        const ref = parseThreadKey(key);
        if (ref.environmentId === environmentId) agents.set(ref.threadId, value);
      }
      const previous = Option.getOrUndefined(get.self<ReadonlyMap<ThreadId, ThreadAgents>>());
      return previous !== undefined &&
        previous.size === agents.size &&
        [...agents].every(([id, value]) => previous.get(id) === value)
        ? previous
        : agents;
    }).pipe(Atom.withLabel(`environment-thread-agents:${environmentId}`)),
  );

  /** Environments whose agents show as offline. */
  const unreachableEnvironmentsAtom = Atom.make((get) => get(agentWorkAtom).unreachable).pipe(
    Atom.withLabel("unreachable-environments"),
  );

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (threads.length === 0) {
        return EMPTY_THREAD_INDEX;
      }
      const index = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        index.set(thread.id, thread);
      }
      return index;
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`)),
  );

  // Side chats by parent, built once per change for every parent's row. Without side chats
  // it stays the same empty map, so those rows do no work.
  const environmentSideChatsByParentAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<
      ThreadId,
      ReadonlyArray<OrchestrationV2ThreadShell>
    > = EMPTY_SIDE_CHATS_BY_PARENT;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.lineage.sideChat !== true &&
          threads[replacedIndex]?.lineage.sideChat !== true
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      let byParent: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
      for (const thread of threads) {
        const parentId = thread.lineage.parentThreadId;
        if (thread.lineage.sideChat !== true || parentId === null) continue;
        byParent ??= new Map();
        const siblings = byParent.get(parentId);
        if (siblings) siblings.push(thread);
        else byParent.set(parentId, [thread]);
      }
      if (byParent === undefined) {
        previous = EMPTY_SIDE_CHATS_BY_PARENT;
        return previous;
      }
      let sameMap = byParent.size === previous.size;
      for (const [parentId, siblings] of byParent) {
        const prior = previous.get(parentId);
        if (prior !== undefined && prior.length === siblings.length) {
          let sameSiblings = true;
          for (let index = 0; index < prior.length; index += 1) {
            if (prior[index] !== siblings[index]) {
              sameSiblings = false;
              break;
            }
          }
          if (sameSiblings) {
            byParent.set(parentId, prior as OrchestrationV2ThreadShell[]);
            continue;
          }
        }
        sameMap = false;
      }
      if (sameMap) return previous;
      previous = byParent;
      return previous;
    }).pipe(Atom.withLabel(`environment-side-chats-by-parent:${environmentId}`));
  });

  // What an environment's own subagents ask. Kept apart from the tasks other
  // environments run for it, so two environments delegating to each other
  // never read each other's totals.
  const localSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, RolledUpRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const next = pendingSubagentRequestsByThread(get(environmentThreadsAtom(environmentId)));
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-local-subagent-requests:${environmentId}`));
  });

  // Flags for environments whose threads delegated tasks, counting what each task
  // or anything it delegated on asks. Each pass settles one more hop of a chain;
  // flags only grow, so environments delegating to each other settle too.
  const EMPTY_DELEGATED_REQUESTS: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<ThreadId, RolledUpRequest>
  > = new Map();
  let previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
  const delegatedSubagentRequestsAtom = Atom.make((get) => {
    const tasksByDelegator = new Map<
      EnvironmentId,
      Array<{
        readonly runsIn: EnvironmentId;
        readonly thread: OrchestrationV2ThreadShell;
        readonly parentThreadId: ThreadId;
      }>
    >();
    for (const runsIn of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(runsIn))) {
        const from = thread.delegatedFrom;
        if (thread.promotedAt != null || from == null || from.environmentId === runsIn) continue;
        const task = { runsIn, thread, parentThreadId: from.threadId };
        const tasks = tasksByDelegator.get(from.environmentId);
        if (tasks === undefined) tasksByDelegator.set(from.environmentId, [task]);
        else tasks.push(task);
      }
    }
    if (tasksByDelegator.size === 0) {
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
    }
    let flags = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    const requestsOf = (environmentId: EnvironmentId) =>
      flags.get(environmentId) ?? get(localSubagentRequestsAtom(environmentId));
    for (let changed = true; changed;) {
      changed = false;
      const next = new Map(flags);
      for (const [environmentId, tasks] of tasksByDelegator) {
        const delegated = tasks.flatMap(({ runsIn, thread, parentThreadId }) => {
          const request = stronger(
            requestsOf(runsIn).get(thread.id),
            rolledUpRequest(thread, subagentRequest(thread)),
          );
          return request === null ? [] : [{ parentThreadId, request }];
        });
        if (delegated.length === 0) continue;
        const requests = pendingSubagentRequestsByThread(
          get(environmentThreadsAtom(environmentId)),
          delegated,
        );
        if (sameRequests(requestsOf(environmentId), requests)) continue;
        next.set(environmentId, requests);
        changed = true;
      }
      flags = next;
    }
    if (flags.size === 0) {
      previousDelegatedRequests = EMPTY_DELEGATED_REQUESTS;
      return previousDelegatedRequests;
    }
    if (flags.size === previousDelegatedRequests.size) {
      let unchanged = true;
      for (const [envId, reqs] of flags) {
        const prior = previousDelegatedRequests.get(envId);
        if (prior === undefined || !sameRequests(prior, reqs)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return previousDelegatedRequests;
    }
    previousDelegatedRequests = flags;
    return flags;
  }).pipe(Atom.withLabel("environment-delegated-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, PendingSubagentRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const rolledUp =
        get(delegatedSubagentRequestsAtom).get(environmentId) ??
        get(localSubagentRequestsAtom(environmentId));
      if (rolledUp.size === 0) {
        previous = EMPTY_SUBAGENT_REQUESTS;
        return previous;
      }
      const next = new Map<ThreadId, PendingSubagentRequest>();
      for (const [threadId, request] of rolledUp) {
        const shown: PendingSubagentRequest = {
          ...request,
          kind: request.kind === "user_only_input" ? "user_input" : request.kind,
        };
        const kept = previous.get(threadId);
        // Kept identity lets shells and notification state skip unchanged threads.
        next.set(threadId, kept !== undefined && sameRequest(kept, shown) ? kept : shown);
      }
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      if (
        previous.length === threads.length &&
        threads.every((thread, index) => previous[index]!.threadId === thread.id)
      ) {
        return previous;
      }
      const next = threads.map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previousThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (previousThreads !== undefined) {
        const replacedIndex = getShellArrayReplacementIndex(previousThreads, threads);
        if (
          replacedIndex !== undefined &&
          previousThreads[replacedIndex]?.id === threads[replacedIndex]?.id &&
          previousThreads[replacedIndex]?.projectId === threads[replacedIndex]?.projectId
        ) {
          previousThreads = threads;
          return previous;
        }
      }
      previousThreads = threads;
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of threads) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      if (next.size === previous.size) {
        const previousEntries = previous.entries();
        let unchanged = true;
        for (const [projectId, refs] of next) {
          const priorEntry = previousEntries.next().value;
          if (priorEntry === undefined || priorEntry[0] !== projectId || priorEntry[1] !== refs) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  // A removed environment's snapshot outlives it while a screen still reads it.
  const environmentRemovedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const catalog = get(input.catalogValueAtom);
      return catalog.isReady && !catalog.entries.has(environmentId);
    }).pipe(Atom.withLabel(`environment-removed:${environmentId}`)),
  );

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      if (get(environmentRemovedAtom(ref.environmentId))) return null;
      const source = get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId) ?? null;
      return source === null
        ? null
        : scopedThread(
            ref.environmentId,
            source,
            get(pendingSubagentRequestsAtom(ref.environmentId)),
            get(input.connectionPhaseAtom(ref.environmentId)),
            get(agentWorkAtom),
          );
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  // Keeps the previous shell while only recorded opens or (during a run) streaming
  // ticks changed; anything that needs live opens or counts reads threadShellAtom.
  const quietThreadShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const next = get(threadShellAtomFamily(key));
      if (previous !== null && next !== null && sameQuietThreadShell(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-quiet-thread-shell:${key}`));
  });

  // Workspace pickers read only where the thread's files live, so runs, visits and
  // status changes leave them alone.
  const threadWorkspaceAtomFamily = Atom.family((key: string) => {
    let previous: ThreadWorkspace | null = null;
    return Atom.make((get) => {
      const shell = get(threadShellAtomFamily(key));
      if (shell === null) return (previous = null);
      if (previous?.projectId === shell.projectId && previous.worktreePath === shell.worktreePath) {
        return previous;
      }
      previous = { projectId: shell.projectId, worktreePath: shell.worktreePath };
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-workspace:${key}`));
  });

  const hasChildThreadInputsAtom = Atom.make((get) => {
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (get(environmentThreadsAtom(environmentId)).some(asksParent)) return true;
    }
    return false;
  }).pipe(Atom.withLabel("environment-has-child-thread-inputs"));

  const childrenByParentKeyAtom = Atom.make((get) => {
    const children = new Map<
      string,
      Array<{ readonly environmentId: EnvironmentId; readonly thread: OrchestrationV2ThreadShell }>
    >();
    const addChild = (
      parent: ScopedThreadRef,
      environmentId: EnvironmentId,
      thread: OrchestrationV2ThreadShell,
    ) => {
      const parentKey = threadKey(parent);
      const siblings = children.get(parentKey);
      if (siblings) siblings.push({ environmentId, thread });
      else children.set(parentKey, [{ environmentId, thread }]);
    };
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parent = agentParentRef(environmentId, thread);
        if (parent !== null) addChild(parent, environmentId, thread);
      }
    }
    return children;
  }).pipe(Atom.withLabel("environment-children-by-parent-key"));

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      if (!get(hasChildThreadInputsAtom)) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const children = get(childrenByParentKeyAtom);
      const seen = new Set<string>([key]);
      const pending = [key];
      const next: EnvironmentThreadShell[] = [];
      for (const parent of pending) {
        for (const { environmentId, thread } of children.get(parent) ?? []) {
          const childKey = threadKey({ environmentId, threadId: thread.id });
          if (thread.promotedAt != null || seen.has(childKey)) continue;
          seen.add(childKey);
          pending.push(childKey);
          if (asksParent(thread)) {
            next.push(
              scopedThread(
                environmentId,
                thread,
                get(pendingSubagentRequestsAtom(environmentId)),
                get(input.connectionPhaseAtom(environmentId)),
              ),
            );
          }
        }
      }
      // Indicators read only ids, titles and the request kind, so other shell
      // updates keep the old array.
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.environmentId === next[index]?.environmentId &&
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`));
  });

  const agentEnvironmentStateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AgentEnvironmentState => {
      const entry = get(input.catalogValueAtom).entries.get(environmentId);
      if (entry === undefined || !entry.enabled || entry.unsupportedReason !== undefined) {
        return "unknown";
      }
      if (get(unreachableAtom(environmentId))) {
        return "unreachable";
      }
      const snapshot = get(input.snapshotAtom(environmentId));
      return snapshot === null ||
        (snapshot.olderSettled !== undefined && snapshot.olderSettled.keepsDelegated !== true)
        ? "unknown"
        : "reachable";
    }).pipe(Atom.withLabel(`agent-environment-state:${environmentId}`)),
  );

  // The machine that started an agent isn't told when it is deleted. This client saw it go, so it
  // remembers while that agent's machine can't say so itself.
  const goneAgentsAtom = Atom.make((get): GoneAgents => {
    const previous = Option.getOrElse(get.self<GoneAgents>(), () => NO_GONE_AGENTS);
    const gone = new Map<string, GoneAgent>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        for (const agent of thread.remoteAgents ?? []) {
          if (agent.working) continue;
          const parent = { environmentId, threadId: thread.id };
          const key = `${threadKey(parent)}>${threadKey(agent)}`;
          const before = previous.get(key);
          const isGone =
            get(agentEnvironmentStateAtom(agent.environmentId)) === "reachable" &&
            get(input.shellStateAtom(agent.environmentId)).status === "live"
              ? !get(environmentThreadIndexAtom(agent.environmentId)).has(agent.threadId)
              : before !== undefined;
          if (!isGone) continue;
          gone.set(
            key,
            before ?? {
              parent,
              agent: { environmentId: agent.environmentId, threadId: agent.threadId },
            },
          );
        }
      }
    }
    return gone.size === previous.size && [...gone.keys()].every((key) => previous.has(key))
      ? previous
      : gone;
  }).pipe(Atom.withLabel("gone-agents"));

  const agentTreeAtomFamily = Atom.family((key: string) =>
    Atom.make((get): AgentTree<AgentLineageNode> | null => {
      const ref = parseThreadKey(key);
      const thread = get(environmentThreadIndexAtom(ref.environmentId)).get(ref.threadId);
      if (thread === undefined) return null;
      const children = get(childrenByParentKeyAtom);
      const goneKeys = new Set(
        [...get(goneAgentsAtom).values()].map(({ agent }) => threadKey(agent)),
      );
      const node = (environmentId: EnvironmentId, child: OrchestrationV2ThreadShell) => ({
        key: threadKey({ environmentId, threadId: child.id }),
        environmentId,
        unreachable: get(unreachableAtom(environmentId)),
        thread: child,
      });
      return buildAgentTree(
        node(ref.environmentId, thread),
        (parent) =>
          (children.get(parent.key) ?? []).map((child) => node(child.environmentId, child.thread)),
        (environmentId) => get(agentEnvironmentStateAtom(environmentId)),
        (agent) => goneKeys.has(threadKey(agent)),
      );
    }).pipe(
      Atom.withEquality<AgentTree<AgentLineageNode> | null>(
        (left, right) =>
          left === right || (left !== null && right !== null && sameAgentTree(left, right)),
      ),
      Atom.withLabel(`environment-agent-tree:${key}`),
    ),
  );

  // Counts only, kept by identity while they hold, so a row re-renders only when one changes.
  const agentTreeSummaryAtomFamily = Atom.family((key: string) => {
    let previous: AgentTreeSummary = EMPTY_AGENT_TREE_SUMMARY;
    return Atom.make((get) => {
      const tree = get(agentTreeAtomFamily(key));
      const next: AgentTreeSummary =
        tree === null
          ? EMPTY_AGENT_TREE_SUMMARY
          : {
              live: tree.live,
              size: tree.size,
              descendantsLive: tree.live - (tree.working ? 1 : 0),
              unreachable: tree.unreachable,
            };
      if (
        previous.live === next.live &&
        previous.size === next.size &&
        previous.unreachable === next.unreachable &&
        previous.descendantsLive === next.descendantsLive
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-agent-tree-summary:${key}`));
  });

  // A parent's side chats. Rows read only ids, titles and whether one needs the user, so
  // streaming updates keep the old array.
  const sideChatsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_THREAD_SHELLS;
    return Atom.make((get) => {
      const sideChats = get(environmentSideChatsByParentAtom(ref.environmentId)).get(ref.threadId);
      if (sideChats === undefined) {
        previous = EMPTY_THREAD_SHELLS;
        return previous;
      }
      const subagentRequests = get(pendingSubagentRequestsAtom(ref.environmentId));
      const next = sideChats.map((thread) =>
        scopedThread(
          ref.environmentId,
          thread,
          subagentRequests,
          get(input.connectionPhaseAtom(ref.environmentId)),
        ),
      );
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals &&
            thread.hasPendingUserInput === next[index]?.hasPendingUserInput &&
            thread.pendingGuestMessageCount === next[index]?.pendingGuestMessageCount &&
            thread.pendingSubagentRequest === next[index]?.pendingSubagentRequest,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      const remote = get(agentWorkAtom);
      const seen = new Set<string>();
      for (const projectRef of projectRefs) {
        const refs =
          get(environmentThreadRefsByProjectAtom(projectRef.environmentId)).get(
            projectRef.projectId,
          ) ?? EMPTY_SCOPED_THREAD_REFS;
        if (refs.length === 0) continue;
        const threads = get(environmentThreadIndexAtom(projectRef.environmentId));
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        const connectionPhase = get(input.connectionPhaseAtom(projectRef.environmentId));
        for (const ref of refs) {
          const key = threadKey(ref);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          const thread = threads.get(ref.threadId);
          if (thread !== undefined) {
            next.push(
              scopedThread(ref.environmentId, thread, subagentRequests, connectionPhase, remote),
            );
          }
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  const threadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const next: EnvironmentThreadShell[] = [];
    const remote = get(agentWorkAtom);
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const subagentRequests = get(pendingSubagentRequestsAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        next.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
      }
    }
    return next;
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-thread-shell-list"),
  );

  // Point reads and threadShellsAtom stay complete, so code that asks whether a thread
  // exists (outboxes, drafts, removals) never mistakes a hidden thread for a missing one.
  let previousHiddenThreadKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const hiddenThreadKeysAtom = Atom.make((get) => {
    const environments = Array.from(
      enabledEnvironmentIds(get(input.catalogValueAtom)),
      (environmentId) => ({
        environmentId,
        hiddenTags: get(input.hiddenThreadTagsAtom(environmentId)),
      }),
    );
    // Read shells only while some environment hides tags, so streaming ticks cost nothing otherwise.
    if (!environments.some((environment) => environment.hiddenTags !== null)) {
      previousHiddenThreadKeys = NO_HIDDEN_THREADS;
      return NO_HIDDEN_THREADS;
    }
    const next = hiddenThreadKeys(
      environments.map((environment) => ({
        ...environment,
        threads: get(environmentThreadsAtom(environment.environmentId)),
      })),
    );
    if (
      next.size === previousHiddenThreadKeys.size &&
      [...next].every((key) => previousHiddenThreadKeys.has(key))
    ) {
      return previousHiddenThreadKeys;
    }
    previousHiddenThreadKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-hidden-thread-keys"));

  // A copy whose continuation is listed is left to `movedThreadCopyKeys`, which honours scopes.
  // Shells leave out older settled threads, so a missing continuation hides its copy only while
  // the destination is live and either removed it this generation or reads its family without
  // it. Otherwise the copy stays listed, so the conversation stays reachable.
  const continuationGoneAtom = Atom.family((key: string) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return Atom.make((get) => {
      const shell = get(input.shellStateAtom(environmentId));
      if (shell.status !== "live") return false;
      if (shell.removedAt.has(threadId)) return true;
      const family = get(input.threadFamilyAtom(environmentId, threadId));
      return (
        !family.waiting &&
        AsyncResult.isSuccess(family) &&
        !family.value.threads.some((thread) => thread.id === threadId)
      );
    });
  });
  let previousMovedCopyKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const movedCopyKeysAtom = Atom.make((get) => {
    const next = new Set<string>();
    const enabled = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
    for (const environmentId of enabled) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const handoff = thread.handoff;
        if (
          handoff?.state === "departed" &&
          enabled.has(handoff.environmentId) &&
          !get(environmentThreadIndexAtom(handoff.environmentId)).has(handoff.threadId) &&
          get(
            continuationGoneAtom(
              threadKey({ environmentId: handoff.environmentId, threadId: handoff.threadId }),
            ),
          )
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    if (
      next.size === previousMovedCopyKeys.size &&
      [...next].every((key) => previousMovedCopyKeys.has(key))
    ) {
      return previousMovedCopyKeys;
    }
    previousMovedCopyKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-moved-copy-keys"));

  const anyEnvironmentHidingAtom = Atom.make((get) =>
    Array.from(enabledEnvironmentIds(get(input.catalogValueAtom))).some(
      (environmentId) => get(input.hiddenThreadTagsAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel("environment-any-hiding-thread-tags"));

  /**
   * threadShellsAtom without the threads the tag filter hides or moved copies whose continuation
   * was archived or deleted, for pickers and palettes.
   */
  const visibleThreadShellsAtom = Atom.make((get) => {
    const threads = get(threadShellsAtom);
    const hidden = get(hiddenThreadKeysAtom);
    const movedCopies = get(movedCopyKeysAtom);
    if (hidden.size === 0 && movedCopies.size === 0) return threads;
    return threads.filter((thread) => {
      const key = shellKey(thread);
      return !hidden.has(key) && !movedCopies.has(key);
    });
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-visible-thread-shell-list"),
  );

  const quietThreadShellsAtom = quietRows(
    visibleThreadShellsAtom,
    shellKey,
    sameQuietThreadShell,
  ).pipe(Atom.withLabel("environment-quiet-thread-shell-list"));

  let previousDelegatedUnderParent: ReadonlySet<string> = new Set();
  const delegatedUnderParentAtom = Atom.make((get) => {
    const environmentIds = new Set(enabledEnvironmentIds(get(input.catalogValueAtom)));
    const next = new Set<string>();
    for (const environmentId of environmentIds) {
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        const parent = thread.delegatedFrom;
        if (
          parent !== undefined &&
          environmentIds.has(parent.environmentId) &&
          // An archived parent leaves navigation; its task there stays listed on its own.
          get(environmentThreadIndexAtom(parent.environmentId)).get(parent.threadId)?.archivedAt ===
            null
        ) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    if (
      next.size === previousDelegatedUnderParent.size &&
      [...next].every((key) => previousDelegatedUnderParent.has(key))
    ) {
      return previousDelegatedUnderParent;
    }
    previousDelegatedUnderParent = next;
    return next;
  }).pipe(Atom.withLabel("environment-delegated-under-parent"));

  // Lists that arrange threads read navigationThreadShellsAtom; search paths read
  // liveNavigationThreadShellsAtom so open recency stays current while searching.
  const liveNavigationThreadShellsAtom = Atom.make((get): ReadonlyArray<EnvironmentThreadShell> => {
    const next: EnvironmentThreadShell[] = [];
    const underParent = get(delegatedUnderParentAtom);
    const hidden = get(hiddenThreadKeysAtom);
    const liveDestinationCopies = get(movedCopyKeysAtom);
    const remote = get(agentWorkAtom);
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const subagentRequests = get(pendingSubagentRequestsAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      for (const thread of get(environmentThreadsAtom(environmentId))) {
        if (
          thread.archivedAt !== null ||
          isShownUnderParent({ environmentId, threadId: thread.id }, thread, underParent) ||
          (hidden.size > 0 && hidden.has(threadKey({ environmentId, threadId: thread.id }))) ||
          (liveDestinationCopies.size > 0 &&
            liveDestinationCopies.has(threadKey({ environmentId, threadId: thread.id })))
        ) {
          continue;
        }
        next.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
      }
    }
    const movedCopies = movedThreadCopyKeys(next);
    if (movedCopies.size > 0) {
      const listed = next.filter(
        (thread) =>
          !movedCopies.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
      );
      next.length = 0;
      next.push(...listed);
    }
    return next;
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel("environment-live-navigation-thread-shells"),
  );

  const navigationThreadShellsAtom = quietRows(
    liveNavigationThreadShellsAtom,
    shellKey,
    sameQuietThreadShell,
  ).pipe(Atom.withLabel("environment-navigation-thread-shells"));

  // Hidden members (including older subagents with a group) must not keep a settled group in pickers.
  const readListedGroups = createListedThreadGroupsCache();
  const listedThreadGroupsAtom = Atom.make((get) =>
    readListedGroups(get(navigationThreadShellsAtom)),
  );

  // Quiet subagent children grouped by parent thread; suppresses streaming ticks on running subagents.
  const subagentChildrenByParentAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    const quietThreads = quietRows(
      environmentThreadsAtom(environmentId),
      (thread) => thread.id,
      (before, after) => sameQuietThread(before, after, threadRuntimeIsActive(shellRuntime(after))),
    );
    const grouped = Atom.make((get) => {
      const next = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of get(quietThreads)) {
        if (thread.lineage.relationshipToParent !== "subagent") continue;
        if (thread.lineage.sideChat === true) continue;
        const parentId = thread.lineage.parentThreadId;
        if (parentId === null || parentId === thread.id) continue;
        const existing = next.get(parentId);
        if (existing) existing.push(thread);
        else next.set(parentId, [thread]);
      }
      return next;
    });
    return Atom.withEquality(grouped, (previous, next) => {
      if (next.size !== previous.size) return false;
      for (const [parentId, children] of next) {
        const prevChildren = previous.get(parentId);
        if (prevChildren === undefined || !arrayElementsEqual(prevChildren, children)) return false;
      }
      return true;
    }).pipe(Atom.withLabel(`environment-subagent-children-by-parent:${environmentId}`));
  });

  // Descendant subagent shells under a thread (direct children and nested sub-subagents).
  const descendantSubagentsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const childrenByParent = get(subagentChildrenByParentAtomFamily(ref.environmentId));
      if (!childrenByParent.has(ref.threadId)) return EMPTY_THREADS;
      const seen = new Set<ThreadId>([ref.threadId]);
      const queue: ThreadId[] = [ref.threadId];
      const next: OrchestrationV2ThreadShell[] = [];
      for (const parentId of queue) {
        for (const child of childrenByParent.get(parentId) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          next.push(child);
          queue.push(child.id);
        }
      }
      return next;
    }).pipe(
      Atom.withEquality(arrayElementsEqual<OrchestrationV2ThreadShell>),
      Atom.withLabel(`environment-descendant-subagents:${key}`),
    );
  });

  return {
    environmentThreadsAtom,
    environmentThreadIndexAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    visibleThreadShellsAtom,
    hiddenThreadKeysAtom,
    anyEnvironmentHidingAtom,
    quietThreadShellsAtom,
    liveNavigationThreadShellsAtom,
    navigationThreadShellsAtom,
    listedThreadGroupsAtom,
    delegatedUnderParentAtom,
    pendingSubagentRequestsAtom,
    threadAgentsAtom,
    goneAgentsAtom,
    unreachableEnvironmentsAtom,
    childThreadsByParentAtom: childrenByParentKeyAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    quietThreadShellAtom: (ref: ScopedThreadRef) => quietThreadShellAtomFamily(threadKey(ref)),
    threadWorkspaceAtom: (ref: ScopedThreadRef) => threadWorkspaceAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    agentTreeAtom: (ref: ScopedThreadRef) => agentTreeAtomFamily(threadKey(ref)),
    agentTreeSummaryAtom: (ref: ScopedThreadRef) => agentTreeSummaryAtomFamily(threadKey(ref)),
    descendantSubagentsAtom: (ref: ScopedThreadRef) =>
      descendantSubagentsAtomFamily(threadKey(ref)),
    sideChatsAtom: (ref: ScopedThreadRef) => sideChatsAtomFamily(threadKey(ref)),
  };
}
