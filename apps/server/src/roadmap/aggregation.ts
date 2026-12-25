import {
  calendarDayDiff,
  formatScoreUnit,
  isValidIsoCalendarDate,
  type IsoCalendarDate,
  type IsoDateTime,
  type ProgressStatus,
  type RoadmapInitiativeId,
  type RoadmapInitiativeRecord,
  type RoadmapInitiativeSummary,
  type RoadmapInitiativeThreadBar,
  type RoadmapScoreUnitTotal,
  type RoadmapSlipCause,
  type RoadmapSlipStatus,
  type RoadmapSnapshot,
  type ThreadId,
  type ThreadProgressChildContribution,
  type ThreadProgressRecord,
  type ThreadProgressRollup,
} from "@t3tools/contracts";

import type { ThreadLineageNode } from "../persistence/RoadmapStore.ts";

export interface AggregationInput {
  readonly progressRecords: ReadonlyArray<ThreadProgressRecord>;
  readonly initiatives: ReadonlyArray<RoadmapInitiativeRecord>;
  readonly threadNodes: ReadonlyArray<ThreadLineageNode>;
  readonly nowIso: IsoDateTime;
}

interface SlipPredecessorInfo {
  readonly id: string;
  readonly kind: "thread" | "initiative";
  readonly title: string;
  readonly targetDate: IsoCalendarDate | null;
  readonly completed: boolean;
}

function computeSlipStatus(input: {
  readonly dependentCompleted: boolean;
  readonly dependentStartDate: IsoCalendarDate | null;
  readonly predecessors: ReadonlyArray<SlipPredecessorInfo>;
  readonly todayIso: IsoCalendarDate;
}): RoadmapSlipStatus | null {
  if (input.dependentCompleted || input.predecessors.length === 0) return null;
  const causes: Array<RoadmapSlipCause> = [];
  for (const predecessor of input.predecessors) {
    if (predecessor.completed || predecessor.targetDate === null) continue;
    if (predecessor.targetDate < input.todayIso) {
      causes.push({
        predecessorId: predecessor.id,
        predecessorKind: predecessor.kind,
        predecessorTitle: predecessor.title,
        kind: "overdue_prerequisite",
        slipDays: calendarDayDiff(predecessor.targetDate, input.todayIso),
        predecessorTargetDate: predecessor.targetDate,
      });
    }
    if (input.dependentStartDate !== null && input.dependentStartDate < predecessor.targetDate) {
      causes.push({
        predecessorId: predecessor.id,
        predecessorKind: predecessor.kind,
        predecessorTitle: predecessor.title,
        kind: "overlap",
        slipDays: calendarDayDiff(input.dependentStartDate, predecessor.targetDate),
        predecessorTargetDate: predecessor.targetDate,
      });
    }
  }
  if (causes.length === 0) return null;
  let maxSlipDays = 0;
  const blockingPredecessorIds = new Set<string>();
  for (const cause of causes) {
    if (cause.slipDays > maxSlipDays) maxSlipDays = cause.slipDays;
    blockingPredecessorIds.add(cause.predecessorId);
  }
  return {
    atRisk: true,
    maxSlipDays,
    blockingPredecessorIds: [...blockingPredecessorIds],
    causes,
  };
}

const roundScore = (value: number): number => Math.round(value * 100) / 100;

function computeProgressPercent(
  pointsCompleted: number,
  pointsTotal: number,
  status: ProgressStatus,
): number {
  if (pointsTotal <= 0) {
    return status === "completed" ? 100 : 0;
  }
  if (pointsCompleted <= 0) return 0;
  if (pointsCompleted >= pointsTotal) return 100;
  const raw = Math.round((pointsCompleted / pointsTotal) * 100);
  return Math.max(0, Math.min(99, raw));
}

function isoDatePrefix(iso: string | null | undefined): IsoCalendarDate | null {
  if (!iso) return null;
  const candidate = iso.slice(0, 10);
  return isValidIsoCalendarDate(candidate) ? candidate : null;
}

function minDate(a: IsoCalendarDate | null, b: IsoCalendarDate | null): IsoCalendarDate | null {
  if (a === null) return b;
  if (b === null) return a;
  return a <= b ? a : b;
}

function maxDate(a: IsoCalendarDate | null, b: IsoCalendarDate | null): IsoCalendarDate | null {
  if (a === null) return b;
  if (b === null) return a;
  return a >= b ? a : b;
}

function clampDateRange(
  start: IsoCalendarDate,
  target: IsoCalendarDate,
): { readonly startDate: IsoCalendarDate; readonly targetDate: IsoCalendarDate } {
  return start <= target
    ? { startDate: start, targetDate: target }
    : { startDate: start, targetDate: start };
}

function deriveAggregateStatus(
  ownRecord: ThreadProgressRecord | undefined,
  statuses: ReadonlyArray<ProgressStatus>,
  pointsCompleted: number,
  pointsTotal: number,
): ProgressStatus {
  if (ownRecord?.managed && statuses.length === 0) {
    return ownRecord.status;
  }
  const allStatuses = ownRecord?.managed ? [ownRecord.status, ...statuses] : [...statuses];
  if (allStatuses.length === 0) return "not_started";
  if (allStatuses.some((status) => status === "blocked")) return "blocked";
  if (allStatuses.every((status) => status === "completed")) return "completed";
  if (
    allStatuses.some((status) => status === "in_progress" || status === "completed") ||
    pointsCompleted > 0
  ) {
    return pointsTotal > 0 && pointsCompleted >= pointsTotal ? "completed" : "in_progress";
  }
  return "not_started";
}

function collectSubtreeIds(
  rootId: ThreadId,
  childrenByParent: ReadonlyMap<ThreadId, ReadonlyArray<ThreadId>>,
): ReadonlySet<ThreadId> {
  const visited = new Set<ThreadId>();
  const stack: Array<ThreadId> = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const children = childrenByParent.get(current);
    if (children === undefined) continue;
    for (const childId of children) {
      if (!visited.has(childId)) stack.push(childId);
    }
  }
  return visited;
}

export function computeRoadmapSnapshot(input: AggregationInput): RoadmapSnapshot {
  const todayIso = isoDatePrefix(input.nowIso) ?? "1970-01-01";
  const nodeById = new Map<ThreadId, ThreadLineageNode>();
  for (const node of input.threadNodes) {
    nodeById.set(node.threadId, node);
  }

  const progressById = new Map<ThreadId, ThreadProgressRecord>();
  for (const record of input.progressRecords) {
    if (!nodeById.has(record.threadId)) continue;
    progressById.set(record.threadId, record);
  }

  const childrenByParent = new Map<ThreadId, Array<ThreadId>>();
  for (const node of input.threadNodes) {
    const parentId = node.parentThreadId;
    if (parentId === null || parentId === node.threadId || !nodeById.has(parentId)) continue;
    const list = childrenByParent.get(parentId);
    if (list === undefined) {
      childrenByParent.set(parentId, [node.threadId]);
    } else {
      list.push(node.threadId);
    }
  }

  const initiativesByThreadId = new Map<ThreadId, Array<RoadmapInitiativeId>>();
  const addThreadInitiative = (threadId: ThreadId, initiativeId: RoadmapInitiativeId) => {
    const list = initiativesByThreadId.get(threadId);
    if (list === undefined) {
      initiativesByThreadId.set(threadId, [initiativeId]);
    } else if (!list.includes(initiativeId)) {
      list.push(initiativeId);
    }
  };

  for (const initiative of input.initiatives) {
    for (const registeredId of initiative.registeredThreadIds) {
      if (!nodeById.has(registeredId)) continue;
      const reachable = collectSubtreeIds(registeredId, childrenByParent);
      for (const threadId of reachable) {
        addThreadInitiative(threadId, initiative.id);
      }
    }
  }

  const candidateThreadIds = new Set<ThreadId>();
  for (const record of progressById.values()) {
    candidateThreadIds.add(record.threadId);
    for (const depId of record.dependsOnThreadIds) {
      if (nodeById.has(depId)) candidateThreadIds.add(depId);
    }
    let cursor = nodeById.get(record.threadId)?.parentThreadId ?? null;
    const seenAncestors = new Set<ThreadId>([record.threadId]);
    while (cursor !== null && nodeById.has(cursor) && !seenAncestors.has(cursor)) {
      seenAncestors.add(cursor);
      candidateThreadIds.add(cursor);
      cursor = nodeById.get(cursor)?.parentThreadId ?? null;
    }
  }
  for (const initiative of input.initiatives) {
    for (const registeredId of initiative.registeredThreadIds) {
      if (!nodeById.has(registeredId)) continue;
      for (const threadId of collectSubtreeIds(registeredId, childrenByParent)) {
        candidateThreadIds.add(threadId);
      }
    }
  }

  const subtreeCache = new Map<ThreadId, ReadonlySet<ThreadId>>();
  const getSubtree = (threadId: ThreadId): ReadonlySet<ThreadId> => {
    const cached = subtreeCache.get(threadId);
    if (cached !== undefined) return cached;
    const computed = collectSubtreeIds(threadId, childrenByParent);
    subtreeCache.set(threadId, computed);
    return computed;
  };

  const computeTotalsForSet = (threadIds: ReadonlySet<ThreadId>) => {
    let pointsTotal = 0;
    let pointsCompleted = 0;
    let checkpointsTotal = 0;
    let checkpointsCompleted = 0;
    let managedCount = 0;
    let earliestStart: IsoCalendarDate | null = null;
    let latestTarget: IsoCalendarDate | null = null;
    let latestUpdatedAt = "";
    let sharedScoreLabel: string | null = null;
    let mixedScoreLabel = false;
    const managedStatuses: Array<ProgressStatus> = [];

    for (const id of threadIds) {
      const record = progressById.get(id);
      if (record === undefined) continue;
      if (record.updatedAt > latestUpdatedAt) latestUpdatedAt = record.updatedAt;
      if (!record.managed) continue;

      managedCount += 1;
      pointsTotal += record.pointsTotal;
      pointsCompleted += Math.min(record.pointsCompleted, record.pointsTotal);
      checkpointsTotal += record.checkpoints.length;
      checkpointsCompleted += record.checkpoints.filter((cp) => cp.done).length;
      managedStatuses.push(record.status);
      earliestStart = minDate(earliestStart, record.startDate);
      latestTarget = maxDate(latestTarget, record.targetDate);
      if (record.scoreLabel !== null) {
        if (sharedScoreLabel === null) {
          sharedScoreLabel = record.scoreLabel;
        } else if (sharedScoreLabel !== record.scoreLabel) {
          mixedScoreLabel = true;
        }
      }
    }

    return {
      pointsTotal: roundScore(pointsTotal),
      pointsCompleted: roundScore(pointsCompleted),
      checkpointsTotal,
      checkpointsCompleted,
      managedCount,
      earliestStart,
      latestTarget,
      latestUpdatedAt,
      scoreLabel: mixedScoreLabel ? null : sharedScoreLabel,
      managedStatuses,
    };
  };

  const rollupById = new Map<ThreadId, ThreadProgressRollup>();

  const buildRollup = (threadId: ThreadId): ThreadProgressRollup => {
    const existing = rollupById.get(threadId);
    if (existing !== undefined) return existing;

    const record = progressById.get(threadId);
    const node = nodeById.get(threadId);
    const subtree = getSubtree(threadId);
    const totals = computeTotalsForSet(subtree);

    const directChildren = childrenByParent.get(threadId) ?? [];
    const childContributions: Array<ThreadProgressChildContribution> = [];
    for (const childId of directChildren) {
      if (childId === threadId) continue;
      const childSubtree = getSubtree(childId);
      const childTotals = computeTotalsForSet(childSubtree);
      if (childTotals.managedCount === 0) continue;
      const childRecord = progressById.get(childId);
      const childNode = nodeById.get(childId);
      const childOwnTotal = childRecord?.managed ? childRecord.pointsTotal : 0;
      const childOwnCompleted = childRecord?.managed ? childRecord.pointsCompleted : 0;
      const childStatus = deriveAggregateStatus(
        childRecord,
        childTotals.managedStatuses,
        childTotals.pointsCompleted,
        childTotals.pointsTotal,
      );
      childContributions.push({
        threadId: childId,
        title: childNode?.title ?? childId,
        status: childStatus,
        managed: childRecord?.managed ?? false,
        ownPointsTotal: roundScore(childOwnTotal),
        ownPointsCompleted: roundScore(childOwnCompleted),
        pointsTotal: childTotals.pointsTotal,
        pointsCompleted: childTotals.pointsCompleted,
        percent: computeProgressPercent(
          childTotals.pointsCompleted,
          childTotals.pointsTotal,
          childStatus,
        ),
        scoreLabel: childRecord?.scoreLabel ?? childTotals.scoreLabel,
        checkpointsTotal: childTotals.checkpointsTotal,
        checkpointsCompleted: childTotals.checkpointsCompleted,
        descendantCount: Math.max(0, childSubtree.size - 1),
      });
    }

    const ownPointsTotal = record?.managed ? roundScore(record.pointsTotal) : 0;
    const ownPointsCompleted = record?.managed ? roundScore(record.pointsCompleted) : 0;
    const hasScore = totals.managedCount > 0;
    const descendantStatuses = childContributions.map((child) => child.status);
    const status = deriveAggregateStatus(
      record,
      descendantStatuses,
      totals.pointsCompleted,
      totals.pointsTotal,
    );
    const startDate = record?.startDate ?? totals.earliestStart;
    const targetDate = record?.targetDate ?? totals.latestTarget;
    const updatedAt =
      totals.latestUpdatedAt || record?.updatedAt || node?.updatedAt || input.nowIso;

    const dependsOnThreadIds = (record?.dependsOnThreadIds ?? []).filter(
      (depId) => depId !== threadId && nodeById.has(depId),
    );

    const rollup: ThreadProgressRollup = {
      threadId,
      title: node?.title ?? threadId,
      projectId: node?.projectId ?? null,
      parentThreadId: node?.parentThreadId ?? null,
      managed: record?.managed ?? false,
      hasScore,
      status,
      scoreLabel: record?.scoreLabel ?? totals.scoreLabel,
      ownPointsTotal,
      ownPointsCompleted,
      pointsTotal: totals.pointsTotal,
      pointsCompleted: totals.pointsCompleted,
      percent: computeProgressPercent(totals.pointsCompleted, totals.pointsTotal, status),
      checkpoints: record?.managed ? record.checkpoints : [],
      checkpointsTotal: totals.checkpointsTotal,
      checkpointsCompleted: totals.checkpointsCompleted,
      startDate,
      targetDate,
      dependsOnThreadIds,
      slip: null,
      updatedAt,
      childContributions,
      initiativeIds: initiativesByThreadId.get(threadId) ?? [],
    };
    rollupById.set(threadId, rollup);
    return rollup;
  };

  for (const threadId of candidateThreadIds) {
    buildRollup(threadId);
  }

  for (const [threadId, rollup] of rollupById.entries()) {
    if (rollup.dependsOnThreadIds.length === 0) continue;
    const predecessors: Array<SlipPredecessorInfo> = [];
    for (const depId of rollup.dependsOnThreadIds) {
      const predRollup = rollupById.get(depId) ?? buildRollup(depId);
      predecessors.push({
        id: depId,
        kind: "thread",
        title: predRollup.title,
        targetDate: predRollup.targetDate,
        completed: predRollup.status === "completed",
      });
    }
    const slip = computeSlipStatus({
      dependentCompleted: rollup.status === "completed",
      dependentStartDate: rollup.startDate,
      predecessors,
      todayIso,
    });
    if (slip !== null) {
      rollupById.set(threadId, { ...rollup, slip });
    }
  }

  const threadProgress = [...rollupById.values()]
    .filter(
      (rollup) =>
        rollup.hasScore || rollup.initiativeIds.length > 0 || rollup.dependsOnThreadIds.length > 0,
    )
    .toSorted((a, b) => a.threadId.localeCompare(b.threadId));

  const allInitiativeUnionThreads = new Set<ThreadId>();
  const initiativeFallbackLabelsByThread = new Map<ThreadId, Set<string>>();
  const liveInitiativeIdSet = new Set<RoadmapInitiativeId>(
    input.initiatives.map((item) => item.id),
  );
  const rawBarByThreadId = new Map<ThreadId, RoadmapInitiativeThreadBar>();

  const draftInitiatives: Array<RoadmapInitiativeSummary> = input.initiatives.map((initiative) => {
    const registeredSet = new Set<ThreadId>(
      initiative.registeredThreadIds.filter((id) => nodeById.has(id)),
    );
    const unionThreads = new Set<ThreadId>();
    for (const registeredId of registeredSet) {
      for (const id of getSubtree(registeredId)) {
        unionThreads.add(id);
        allInitiativeUnionThreads.add(id);
        if (initiative.scoreLabel !== null) {
          const labels = initiativeFallbackLabelsByThread.get(id);
          if (labels === undefined) {
            initiativeFallbackLabelsByThread.set(id, new Set([initiative.scoreLabel]));
          } else {
            labels.add(initiative.scoreLabel);
          }
        }
      }
    }

    const totals = computeTotalsForSet(unionThreads);
    const derivedPercent = computeProgressPercent(
      totals.pointsCompleted,
      totals.pointsTotal,
      initiative.status === "completed" ? "completed" : "in_progress",
    );

    const hasRegisteredAncestor = (threadId: ThreadId): boolean => {
      let cursor = nodeById.get(threadId)?.parentThreadId ?? null;
      const seen = new Set<ThreadId>([threadId]);
      while (cursor !== null && !seen.has(cursor)) {
        seen.add(cursor);
        if (registeredSet.has(cursor)) return true;
        cursor = nodeById.get(cursor)?.parentThreadId ?? null;
      }
      return false;
    };

    const topLevelRegistered = [...registeredSet].filter((id) => !hasRegisteredAncestor(id));
    const orderedRoots = topLevelRegistered.length > 0 ? topLevelRegistered : [...registeredSet];

    const bars: Array<RoadmapInitiativeThreadBar> = [];
    const emittedBarIds = new Set<ThreadId>();

    const appendThreadBarTree = (threadId: ThreadId, depth: number) => {
      if (emittedBarIds.has(threadId)) return;
      const rollup = buildRollup(threadId);
      if (depth > 0 && !rollup.hasScore && !registeredSet.has(threadId)) {
        return;
      }
      emittedBarIds.add(threadId);

      const node = nodeById.get(threadId);
      const fallbackStart = isoDatePrefix(node?.createdAt) ?? initiative.startDate;
      const rawStart =
        rollup.startDate ??
        (fallbackStart < initiative.startDate
          ? initiative.startDate
          : fallbackStart > initiative.targetDate
            ? initiative.startDate
            : fallbackStart);
      const rawTarget = rollup.targetDate ?? initiative.targetDate;
      const { startDate, targetDate } = clampDateRange(rawStart, rawTarget);

      const bar: RoadmapInitiativeThreadBar = {
        threadId,
        title: rollup.title,
        projectId: rollup.projectId,
        parentThreadId: rollup.parentThreadId,
        registeredDirectly: registeredSet.has(threadId),
        depth,
        status: rollup.status,
        scoreLabel: rollup.scoreLabel ?? initiative.scoreLabel,
        pointsTotal: rollup.pointsTotal,
        pointsCompleted: rollup.pointsCompleted,
        percent: rollup.percent,
        startDate,
        targetDate,
        checkpoints: rollup.checkpoints,
        checkpointsTotal: rollup.checkpointsTotal,
        checkpointsCompleted: rollup.checkpointsCompleted,
        dependsOnThreadIds: rollup.dependsOnThreadIds,
        slip: null,
      };
      bars.push(bar);
      if (!rawBarByThreadId.has(threadId)) {
        rawBarByThreadId.set(threadId, bar);
      }

      const directChildren = childrenByParent.get(threadId) ?? [];
      for (const childId of directChildren) {
        appendThreadBarTree(childId, depth + 1);
      }
    };

    for (const rootId of orderedRoots) {
      appendThreadBarTree(rootId, 0);
    }

    const dependsOnInitiativeIds = initiative.dependsOnInitiativeIds.filter(
      (depId) => depId !== initiative.id && liveInitiativeIdSet.has(depId),
    );

    return {
      id: initiative.id,
      title: initiative.title,
      description: initiative.description,
      startDate: initiative.startDate,
      targetDate: initiative.targetDate,
      status: initiative.status,
      scoreLabel: initiative.scoreLabel ?? totals.scoreLabel,
      registeredThreadIds: [...registeredSet],
      dependsOnInitiativeIds,
      slip: null,
      pointsTotal: totals.pointsTotal,
      pointsCompleted: totals.pointsCompleted,
      percent: derivedPercent,
      checkpointsTotal: totals.checkpointsTotal,
      checkpointsCompleted: totals.checkpointsCompleted,
      contributingThreadCount: totals.managedCount,
      threads: bars,
      createdAt: initiative.createdAt,
      updatedAt: initiative.updatedAt,
    };
  });

  const draftInitiativeById = new Map(draftInitiatives.map((item) => [item.id, item]));

  const initiatives: Array<RoadmapInitiativeSummary> = draftInitiatives.map((initiative) => {
    const localBarByThreadId = new Map(initiative.threads.map((bar) => [bar.threadId, bar]));
    const threadsWithSlip = initiative.threads.map((bar) => {
      if (bar.dependsOnThreadIds.length === 0) return bar;
      const predecessors: Array<SlipPredecessorInfo> = [];
      for (const depId of bar.dependsOnThreadIds) {
        const predBar = localBarByThreadId.get(depId) ?? rawBarByThreadId.get(depId);
        const predRollup = rollupById.get(depId);
        const predNode = nodeById.get(depId);
        const predTargetDate = predBar?.targetDate ?? predRollup?.targetDate ?? null;
        const predCompleted = (predBar?.status ?? predRollup?.status) === "completed";
        const predTitle = predBar?.title ?? predRollup?.title ?? predNode?.title ?? depId;
        predecessors.push({
          id: depId,
          kind: "thread",
          title: predTitle,
          targetDate: predTargetDate,
          completed: predCompleted,
        });
      }
      const slip = computeSlipStatus({
        dependentCompleted: bar.status === "completed",
        dependentStartDate: bar.startDate,
        predecessors,
        todayIso,
      });
      return slip === null ? bar : { ...bar, slip };
    });

    const initiativePredecessors: Array<SlipPredecessorInfo> = [];
    for (const depId of initiative.dependsOnInitiativeIds) {
      const predInit = draftInitiativeById.get(depId);
      if (predInit === undefined) continue;
      initiativePredecessors.push({
        id: predInit.id,
        kind: "initiative",
        title: predInit.title,
        targetDate: predInit.targetDate,
        completed: predInit.status === "completed",
      });
    }
    const initiativeSlip = computeSlipStatus({
      dependentCompleted: initiative.status === "completed",
      dependentStartDate: initiative.startDate,
      predecessors: initiativePredecessors,
      todayIso,
    });

    return {
      ...initiative,
      slip: initiativeSlip,
      threads: threadsWithSlip,
    };
  });

  const totalsByUnitMap = new Map<
    string,
    { pointsTotal: number; pointsCompleted: number; statuses: Array<ProgressStatus> }
  >();
  for (const threadId of allInitiativeUnionThreads) {
    const record = progressById.get(threadId);
    if (record === undefined || !record.managed) continue;
    const fallbackLabels = initiativeFallbackLabelsByThread.get(threadId);
    const singleFallback =
      fallbackLabels !== undefined && fallbackLabels.size === 1 ? [...fallbackLabels][0]! : null;
    const unit = formatScoreUnit(record.scoreLabel ?? singleFallback);
    const bucket = totalsByUnitMap.get(unit) ?? {
      pointsTotal: 0,
      pointsCompleted: 0,
      statuses: [],
    };
    bucket.pointsTotal += record.pointsTotal;
    bucket.pointsCompleted += Math.min(record.pointsCompleted, record.pointsTotal);
    bucket.statuses.push(record.status);
    totalsByUnitMap.set(unit, bucket);
  }

  const summaryTotals: Array<RoadmapScoreUnitTotal> = [...totalsByUnitMap.entries()]
    .toSorted(([a], [b]) => (a === "pts" ? -1 : b === "pts" ? 1 : a.localeCompare(b)))
    .map(([unit, bucket]) => {
      const pointsTotal = roundScore(bucket.pointsTotal);
      const pointsCompleted = roundScore(bucket.pointsCompleted);
      const status = deriveAggregateStatus(
        undefined,
        bucket.statuses,
        pointsCompleted,
        pointsTotal,
      );
      return {
        unit,
        pointsTotal,
        pointsCompleted,
        percent: computeProgressPercent(pointsCompleted, pointsTotal, status),
      };
    });

  return {
    threadProgress,
    initiatives,
    summaryTotals,
    generatedAt: input.nowIso,
  };
}
