import {
  addCalendarDays,
  calendarDayDiff,
  formatScoreNumber,
  formatScoreUnit,
  type IsoCalendarDate,
  type ProgressStatus,
  type RoadmapInitiativeId,
  type RoadmapInitiativeStatus,
  type RoadmapInitiativeSummary,
  type RoadmapSlipStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Link2Icon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { useStableCallback } from "../../hooks/useStableCallback";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  applyGanttDateDrag,
  buildGanttDependencyLayout,
  buildGanttTimelineGeometry,
  collectConnectedDependencyNodes,
  computeAutoShiftDaysForSlip,
  computeBarPlacement,
  computeCheckpointDotOffsets,
  computeSnappedDayDelta,
  formatShortCalendarDate,
  GANTT_EMPTY_THREADS_ROW_HEIGHT_PX,
  GANTT_INITIATIVE_ROW_HEIGHT_PX,
  GANTT_THREAD_ROW_HEIGHT_PX,
  recomputeInitiativesSlipForToday,
  type GanttDateRange,
  type GanttDragMode,
  type GanttTimelineGeometry,
  type GanttZoomLevel,
} from "./ganttMath";

interface OptimisticScheduleEntry {
  readonly startDate: IsoCalendarDate;
  readonly targetDate: IsoCalendarDate;
  readonly originStartDate: IsoCalendarDate;
  readonly originTargetDate: IsoCalendarDate;
  readonly token: number;
}

interface ActiveDragState {
  readonly kind: "initiative" | "thread";
  readonly id: string;
  readonly nodeKey: string;
  readonly title: string;
  readonly initiative?: RoadmapInitiativeSummary | undefined;
  readonly mode: GanttDragMode;
  readonly originStartDate: IsoCalendarDate;
  readonly originTargetDate: IsoCalendarDate;
  readonly previewStartDate: IsoCalendarDate;
  readonly previewTargetDate: IsoCalendarDate;
  readonly deltaDays: number;
  readonly pointerStartX: number;
  readonly pointerStartScrollLeft: number;
  readonly lastPointerClientX: number;
  readonly activated: boolean;
  readonly source: "pointer" | "keyboard";
  readonly rowTopPx: number;
  readonly frozenGeometry: GanttTimelineGeometry;
}

function collectServerScheduleDates(
  initiatives: ReadonlyArray<RoadmapInitiativeSummary>,
): Map<string, GanttDateRange> {
  const serverDates = new Map<string, GanttDateRange>();
  for (const initiative of initiatives) {
    serverDates.set(`initiative:${initiative.id}`, {
      startDate: initiative.startDate,
      targetDate: initiative.targetDate,
    });
    for (const thread of initiative.threads) {
      serverDates.set(`thread:${thread.threadId}`, {
        startDate: thread.startDate,
        targetDate: thread.targetDate,
      });
    }
  }
  return serverDates;
}

function initiativeBarTrackClass(status: RoadmapInitiativeStatus): string {
  switch (status) {
    case "completed":
      return "border-success/35 bg-success/12 text-success-foreground";
    case "at_risk":
      return "border-warning/40 bg-warning/12 text-warning-foreground";
    case "paused":
      return "border-border bg-muted/65 text-muted-foreground";
    case "planned":
      return "border-border bg-secondary/75 text-secondary-foreground";
    case "active":
      return "border-primary/35 bg-primary/12 text-foreground";
  }
}

function initiativeBarFillClass(status: RoadmapInitiativeStatus): string {
  switch (status) {
    case "completed":
      return "bg-success/30";
    case "at_risk":
      return "bg-warning/30";
    case "paused":
      return "bg-muted-foreground/25";
    case "planned":
      return "bg-foreground/15";
    case "active":
      return "bg-primary/30";
  }
}

function initiativeStatusDotClass(status: RoadmapInitiativeStatus): string {
  switch (status) {
    case "completed":
      return "bg-success";
    case "at_risk":
      return "bg-warning";
    case "paused":
      return "bg-muted-foreground/60";
    case "planned":
      return "bg-muted-foreground/45";
    case "active":
      return "bg-primary";
  }
}

function threadBarTrackClass(status: ProgressStatus): string {
  switch (status) {
    case "completed":
      return "border-success/35 bg-success/12";
    case "blocked":
      return "border-destructive/40 bg-destructive/12";
    case "in_progress":
      return "border-primary/35 bg-primary/12";
    case "not_started":
      return "border-border/80 bg-muted/60";
  }
}

function threadBarFillClass(status: ProgressStatus): string {
  switch (status) {
    case "completed":
      return "bg-success/32";
    case "blocked":
      return "bg-destructive/30";
    case "in_progress":
      return "bg-primary/32";
    case "not_started":
      return "bg-muted-foreground/20";
  }
}

function threadStatusDotClass(status: ProgressStatus): string {
  switch (status) {
    case "completed":
      return "bg-success";
    case "blocked":
      return "bg-destructive";
    case "in_progress":
      return "bg-primary";
    case "not_started":
      return "bg-muted-foreground/45";
  }
}

function computeGanttRowOffsets(
  initiatives: ReadonlyArray<RoadmapInitiativeSummary>,
  collapsedIds: ReadonlySet<RoadmapInitiativeId>,
) {
  let runningRowTopPx = 0;
  return initiatives.map((initiative) => {
    const initTop = runningRowTopPx;
    runningRowTopPx += GANTT_INITIATIVE_ROW_HEIGHT_PX;
    const threadTops: Array<number> = [];
    if (!collapsedIds.has(initiative.id)) {
      if (initiative.threads.length === 0) {
        runningRowTopPx += GANTT_EMPTY_THREADS_ROW_HEIGHT_PX;
      } else {
        for (let index = 0; index < initiative.threads.length; index += 1) {
          threadTops.push(runningRowTopPx);
          runningRowTopPx += GANTT_THREAD_ROW_HEIGHT_PX;
        }
      }
    }
    return { initiative, initTop, threadTops };
  });
}

function SlipBadgePopover(props: {
  readonly id: string;
  readonly slip: RoadmapSlipStatus;
  readonly canOperate: boolean;
  readonly onAutoShift?: (days: number) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const autoShiftDays = computeAutoShiftDaysForSlip(props.slip);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid={`roadmap-slip-badge-${props.id}`}
            aria-label={gt`At risk: ${{ days: props.slip.maxSlipDays }} day slip`}
            onClick={(event) => {
              event.stopPropagation();
            }}
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-sm border border-warning/50 bg-warning/15 px-1.5 text-3xs font-semibold text-warning-foreground tabular-nums whitespace-nowrap transition-colors hover:bg-warning/25"
          />
        }
      >
        <AlertTriangleIcon aria-hidden className="size-2.5 text-warning" />
        <span>+{props.slip.maxSlipDays}d</span>
      </PopoverTrigger>
      <PopoverPopup align="start" width="sm" padding="default">
        <div
          className="flex flex-col gap-2.5 text-xs"
          data-testid={`roadmap-slip-popover-${props.id}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
              <AlertTriangleIcon aria-hidden className="size-3.5 text-warning" />
              <T>Schedule slip</T>
            </span>
            <Badge size="sm" variant="warning">
              <span className="tabular-nums">+{props.slip.maxSlipDays}d</span>
            </Badge>
          </div>
          <div className="flex flex-col gap-1.5">
            {props.slip.causes.map((cause) => (
              <div
                key={`${cause.predecessorId}:${cause.kind}`}
                className="flex items-center justify-between gap-2 rounded-md bg-muted/50 px-2 py-1.5"
              >
                <span className="min-w-0 truncate text-foreground">
                  {cause.kind === "overlap" ? (
                    <T>
                      Overlaps <Var>{cause.predecessorTitle}</Var>
                    </T>
                  ) : (
                    <T>
                      <Var>{cause.predecessorTitle}</Var> overdue
                    </T>
                  )}
                </span>
                <span className="shrink-0 font-medium text-warning-foreground tabular-nums whitespace-nowrap">
                  +{cause.slipDays}d
                </span>
              </div>
            ))}
          </div>
          {props.canOperate && autoShiftDays > 0 && props.onAutoShift !== undefined ? (
            <Button
              data-testid={`roadmap-autoshift-${props.id}`}
              size="compact"
              variant="outline"
              onClick={() => {
                setOpen(false);
                props.onAutoShift?.(autoShiftDays);
              }}
            >
              <ArrowRightIcon />
              <T>
                Shift forward +<Var>{autoShiftDays}</Var>d
              </T>
            </Button>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function RoadmapGantt({
  initiatives,
  todayIso,
  zoom,
  collapsedIds,
  canOperate,
  scrollContainerRef,
  onToggleCollapse,
  onOpenThread,
  onEditInitiative,
  onDeleteInitiative,
  onRescheduleInitiative,
  onRescheduleThread,
}: {
  readonly initiatives: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly todayIso: IsoCalendarDate;
  readonly zoom: GanttZoomLevel;
  readonly collapsedIds: ReadonlySet<RoadmapInitiativeId>;
  readonly canOperate: boolean;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly onToggleCollapse: (initiativeId: RoadmapInitiativeId) => void;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onEditInitiative: (initiative: RoadmapInitiativeSummary) => void;
  readonly onDeleteInitiative: (initiative: RoadmapInitiativeSummary) => void;
  readonly onRescheduleInitiative?: (
    initiative: RoadmapInitiativeSummary,
    startDate: IsoCalendarDate,
    targetDate: IsoCalendarDate,
  ) => Promise<boolean>;
  readonly onRescheduleThread?: (
    threadId: ThreadId,
    startDate: IsoCalendarDate,
    targetDate: IsoCalendarDate,
  ) => Promise<boolean>;
}) {
  const gt = useGT();
  const [confirmDeleteId, setConfirmDeleteId] = useState<RoadmapInitiativeId | null>(null);
  const [hoveredNodeKey, setHoveredNodeKey] = useState<string | null>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const [optimisticSchedules, setOptimisticSchedules] = useState<
    ReadonlyMap<string, OptimisticScheduleEntry>
  >(() => new Map());
  const [prevInitiatives, setPrevInitiatives] = useState(initiatives);
  const suppressClickNodeRef = useRef<string | null>(null);
  const activeDragRef = useRef<ActiveDragState | null>(null);
  const commitTokenRef = useRef(0);

  if (prevInitiatives !== initiatives) {
    setPrevInitiatives(initiatives);
    if (optimisticSchedules.size > 0) {
      const serverDates = collectServerScheduleDates(initiatives);
      let changed = false;
      const next = new Map<string, OptimisticScheduleEntry>();
      for (const [key, entry] of optimisticSchedules.entries()) {
        const server = serverDates.get(key);
        if (
          server === undefined ||
          (server.startDate === entry.startDate && server.targetDate === entry.targetDate) ||
          server.startDate !== entry.originStartDate ||
          server.targetDate !== entry.originTargetDate
        ) {
          changed = true;
          continue;
        }
        next.set(key, entry);
      }
      if (changed) {
        setOptimisticSchedules(next);
      }
    }
  }

  const displayInitiatives = recomputeInitiativesSlipForToday({
    initiatives,
    todayIso,
  });

  const liveGeometry = buildGanttTimelineGeometry({
    initiatives: displayInitiatives,
    todayIso,
    zoom,
  });

  const geometry = activeDrag?.activated ? activeDrag.frozenGeometry : liveGeometry;

  const previewDates = new Map<string, GanttDateRange>();
  for (const [key, entry] of optimisticSchedules.entries()) {
    previewDates.set(key, { startDate: entry.startDate, targetDate: entry.targetDate });
  }
  if (activeDrag?.activated) {
    previewDates.set(activeDrag.nodeKey, {
      startDate: activeDrag.previewStartDate,
      targetDate: activeDrag.previewTargetDate,
    });
  }

  const dependencyLayout = buildGanttDependencyLayout({
    initiatives: displayInitiatives,
    collapsedIds,
    geometry,
    previewDates,
    todayIso,
  });

  const focusedNodeKey = activeDrag?.activated ? activeDrag.nodeKey : hoveredNodeKey;
  const connectedNodes = collectConnectedDependencyNodes(focusedNodeKey, dependencyLayout.edges);

  const getCurrentServerRange = useStableCallback((nodeKey: string): GanttDateRange | undefined => {
    return collectServerScheduleDates(initiatives).get(nodeKey);
  });

  const commitSchedule = async (input: {
    readonly kind: "initiative" | "thread";
    readonly id: string;
    readonly nodeKey: string;
    readonly initiative?: RoadmapInitiativeSummary | undefined;
    readonly originStartDate: IsoCalendarDate;
    readonly originTargetDate: IsoCalendarDate;
    readonly startDate: IsoCalendarDate;
    readonly targetDate: IsoCalendarDate;
  }) => {
    const token = commitTokenRef.current + 1;
    commitTokenRef.current = token;
    setOptimisticSchedules((current) => {
      const next = new Map(current);
      next.set(input.nodeKey, {
        startDate: input.startDate,
        targetDate: input.targetDate,
        originStartDate: input.originStartDate,
        originTargetDate: input.originTargetDate,
        token,
      });
      return next;
    });

    let ok = true;
    try {
      if (input.kind === "initiative" && input.initiative !== undefined && onRescheduleInitiative) {
        ok = await onRescheduleInitiative(input.initiative, input.startDate, input.targetDate);
      } else if (input.kind === "thread" && onRescheduleThread) {
        ok = await onRescheduleThread(input.id as ThreadId, input.startDate, input.targetDate);
      }
    } catch {
      ok = false;
    }

    const serverAfter = getCurrentServerRange(input.nodeKey);
    const serverMoved =
      serverAfter === undefined ||
      serverAfter.startDate !== input.originStartDate ||
      serverAfter.targetDate !== input.originTargetDate;

    if (!ok || serverMoved) {
      setOptimisticSchedules((current) => {
        const entry = current.get(input.nodeKey);
        if (entry === undefined || entry.token !== token) return current;
        const next = new Map(current);
        next.delete(input.nodeKey);
        return next;
      });
    }
  };

  const commitScheduleStable = useStableCallback(commitSchedule);

  const pointerDragCleanupRef = useRef<(() => void) | null>(null);
  const postEscapeCleanupRef = useRef<(() => void) | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- detaches window pointer drag listeners if the Gantt unmounts mid-drag
  useEffect(
    () => () => {
      pointerDragCleanupRef.current?.();
      pointerDragCleanupRef.current = null;
      postEscapeCleanupRef.current?.();
      postEscapeCleanupRef.current = null;
    },
    [],
  );

  const startPointerDrag = (
    event: ReactPointerEvent<HTMLElement>,
    params: {
      readonly kind: "initiative" | "thread";
      readonly id: string;
      readonly nodeKey: string;
      readonly title: string;
      readonly initiative?: RoadmapInitiativeSummary | undefined;
      readonly mode: GanttDragMode;
      readonly startDate: IsoCalendarDate;
      readonly targetDate: IsoCalendarDate;
      readonly rowTopPx: number;
    },
  ) => {
    if (!canOperate || event.button !== 0) return;
    const canPersist =
      params.kind === "initiative"
        ? onRescheduleInitiative !== undefined
        : onRescheduleThread !== undefined;
    if (!canPersist) return;
    if (params.mode !== "move") {
      event.stopPropagation();
      event.preventDefault();
    }
    pointerDragCleanupRef.current?.();
    postEscapeCleanupRef.current?.();
    postEscapeCleanupRef.current = null;
    suppressClickNodeRef.current = null;

    const scroller = scrollContainerRef.current;
    const startScrollLeft = scroller?.scrollLeft ?? 0;
    const dayWidthPx = geometry.dayWidthPx;
    const initialDrag: ActiveDragState = {
      kind: params.kind,
      id: params.id,
      nodeKey: params.nodeKey,
      title: params.title,
      initiative: params.initiative,
      mode: params.mode,
      originStartDate: params.startDate,
      originTargetDate: params.targetDate,
      previewStartDate: params.startDate,
      previewTargetDate: params.targetDate,
      deltaDays: 0,
      pointerStartX: event.clientX,
      pointerStartScrollLeft: startScrollLeft,
      lastPointerClientX: event.clientX,
      activated: params.mode !== "move",
      source: "pointer",
      rowTopPx: params.rowTopPx,
      frozenGeometry: geometry,
    };
    activeDragRef.current = initialDrag;
    setActiveDrag(initialDrag);

    const updateDragFromClientX = (clientX: number) => {
      const current = activeDragRef.current;
      if (current === null || current.source !== "pointer") return;
      const scrollDeltaPx =
        (scrollContainerRef.current?.scrollLeft ?? current.pointerStartScrollLeft) -
        current.pointerStartScrollLeft;
      const deltaPx = clientX - current.pointerStartX + scrollDeltaPx;
      const activated = current.activated || Math.abs(deltaPx) >= 4;
      if (!activated) {
        if (current.lastPointerClientX !== clientX) {
          activeDragRef.current = { ...current, lastPointerClientX: clientX };
        }
        return;
      }
      const deltaDays = computeSnappedDayDelta(deltaPx, dayWidthPx);
      const nextRange = applyGanttDateDrag({
        startDate: current.originStartDate,
        targetDate: current.originTargetDate,
        mode: current.mode,
        deltaDays,
      });
      if (
        current.activated &&
        current.deltaDays === deltaDays &&
        current.previewStartDate === nextRange.startDate &&
        current.previewTargetDate === nextRange.targetDate
      ) {
        if (current.lastPointerClientX !== clientX) {
          activeDragRef.current = { ...current, lastPointerClientX: clientX };
        }
        return;
      }
      const nextDrag: ActiveDragState = {
        ...current,
        lastPointerClientX: clientX,
        activated: true,
        deltaDays,
        previewStartDate: nextRange.startDate,
        previewTargetDate: nextRange.targetDate,
      };
      activeDragRef.current = nextDrag;
      setActiveDrag(nextDrag);
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      updateDragFromClientX(moveEvent.clientX);
    };

    const handleContainerScroll = () => {
      const current = activeDragRef.current;
      if (current === null || current.source !== "pointer") return;
      updateDragFromClientX(current.lastPointerClientX);
    };

    const finishPointerDrag = (cancelled: boolean, waitForRelease = false) => {
      pointerDragCleanupRef.current?.();
      pointerDragCleanupRef.current = null;
      const current = activeDragRef.current;
      if (current === null || current.source !== "pointer") return;
      activeDragRef.current = null;
      setActiveDrag(null);
      if (current.activated) {
        suppressClickNodeRef.current = current.nodeKey;
        const suppressedNodeKey = current.nodeKey;
        const scheduleClearSuppression = () => {
          window.setTimeout(() => {
            if (suppressClickNodeRef.current === suppressedNodeKey) {
              suppressClickNodeRef.current = null;
            }
          }, 0);
        };
        if (waitForRelease) {
          const onRelease = () => {
            postEscapeCleanupRef.current?.();
            postEscapeCleanupRef.current = null;
            scheduleClearSuppression();
          };
          window.addEventListener("pointerup", onRelease);
          window.addEventListener("pointercancel", onRelease);
          window.addEventListener("blur", onRelease);
          postEscapeCleanupRef.current = () => {
            window.removeEventListener("pointerup", onRelease);
            window.removeEventListener("pointercancel", onRelease);
            window.removeEventListener("blur", onRelease);
          };
        } else {
          scheduleClearSuppression();
        }
      }
      if (
        !cancelled &&
        current.activated &&
        (current.previewStartDate !== current.originStartDate ||
          current.previewTargetDate !== current.originTargetDate)
      ) {
        void commitScheduleStable({
          kind: current.kind,
          id: current.id,
          nodeKey: current.nodeKey,
          initiative: current.initiative,
          originStartDate: current.originStartDate,
          originTargetDate: current.originTargetDate,
          startDate: current.previewStartDate,
          targetDate: current.previewTargetDate,
        });
      }
    };

    const handlePointerUp = () => finishPointerDrag(false, false);
    const handlePointerCancel = () => finishPointerDrag(true, false);
    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        keyEvent.preventDefault();
        finishPointerDrag(true, true);
      }
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("keydown", handleKeyDown);
    scroller?.addEventListener("scroll", handleContainerScroll, { passive: true });
    pointerDragCleanupRef.current = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("keydown", handleKeyDown);
      scroller?.removeEventListener("scroll", handleContainerScroll);
    };
  };

  const handleBarKeyDown = (
    event: ReactKeyboardEvent<HTMLElement>,
    params: {
      readonly kind: "initiative" | "thread";
      readonly id: string;
      readonly nodeKey: string;
      readonly title: string;
      readonly initiative?: RoadmapInitiativeSummary | undefined;
      readonly startDate: IsoCalendarDate;
      readonly targetDate: IsoCalendarDate;
      readonly rowTopPx: number;
    },
  ) => {
    if (!canOperate) return;
    const canPersist =
      params.kind === "initiative"
        ? onRescheduleInitiative !== undefined
        : onRescheduleThread !== undefined;
    if (!canPersist) return;

    const current =
      activeDrag?.nodeKey === params.nodeKey && activeDrag.source === "keyboard"
        ? activeDrag
        : null;

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === "ArrowRight" ? 1 : -1;
      const mode: GanttDragMode = event.shiftKey ? "resize-end" : "move";
      const baseStart = current?.previewStartDate ?? params.startDate;
      const baseTarget = current?.previewTargetDate ?? params.targetDate;
      const nextRange = applyGanttDateDrag({
        startDate: baseStart,
        targetDate: baseTarget,
        mode,
        deltaDays: step,
      });
      const originStart = current?.originStartDate ?? params.startDate;
      const originTarget = current?.originTargetDate ?? params.targetDate;
      const totalDelta = calendarDayDiff(originTarget, nextRange.targetDate);
      const nextDrag: ActiveDragState = {
        kind: params.kind,
        id: params.id,
        nodeKey: params.nodeKey,
        title: params.title,
        initiative: params.initiative,
        mode,
        originStartDate: originStart,
        originTargetDate: originTarget,
        previewStartDate: nextRange.startDate,
        previewTargetDate: nextRange.targetDate,
        deltaDays: totalDelta,
        pointerStartX: 0,
        pointerStartScrollLeft: 0,
        lastPointerClientX: 0,
        activated: true,
        source: "keyboard",
        rowTopPx: params.rowTopPx,
        frozenGeometry: current?.frozenGeometry ?? geometry,
      };
      activeDragRef.current = nextDrag;
      setActiveDrag(nextDrag);
      return;
    }

    if (event.key === "Escape" && current !== null) {
      event.preventDefault();
      event.stopPropagation();
      activeDragRef.current = null;
      setActiveDrag(null);
      return;
    }

    if (event.key === "Enter" && current !== null) {
      event.preventDefault();
      event.stopPropagation();
      activeDragRef.current = null;
      setActiveDrag(null);
      if (
        current.previewStartDate !== current.originStartDate ||
        current.previewTargetDate !== current.originTargetDate
      ) {
        void commitSchedule({
          kind: current.kind,
          id: current.id,
          nodeKey: current.nodeKey,
          initiative: current.initiative,
          originStartDate: current.originStartDate,
          originTargetDate: current.originTargetDate,
          startDate: current.previewStartDate,
          targetDate: current.previewTargetDate,
        });
      }
    }
  };

  const handleBarBlur = (nodeKey: string) => {
    const current = activeDragRef.current;
    if (current === null || current.source !== "keyboard" || current.nodeKey !== nodeKey) return;
    activeDragRef.current = null;
    setActiveDrag(null);
    if (
      current.previewStartDate !== current.originStartDate ||
      current.previewTargetDate !== current.originTargetDate
    ) {
      void commitSchedule({
        kind: current.kind,
        id: current.id,
        nodeKey: current.nodeKey,
        initiative: current.initiative,
        originStartDate: current.originStartDate,
        originTargetDate: current.originTargetDate,
        startDate: current.previewStartDate,
        targetDate: current.previewTargetDate,
      });
    }
  };

  const activeDragPlacement = activeDrag?.activated
    ? computeBarPlacement(geometry, activeDrag.previewStartDate, activeDrag.previewTargetDate)
    : null;

  let activeDragBlockingSlipDays = 0;
  if (activeDrag?.activated) {
    for (const edge of dependencyLayout.edges) {
      if (
        (edge.toNodeKey === activeDrag.nodeKey || edge.fromNodeKey === activeDrag.nodeKey) &&
        edge.isBlocking &&
        edge.slipDays > activeDragBlockingSlipDays
      ) {
        activeDragBlockingSlipDays = edge.slipDays;
      }
    }
  }

  const outgoingNodeKeys = new Set(dependencyLayout.edges.map((edge) => edge.fromNodeKey));
  const rowsWithOffsets = computeGanttRowOffsets(displayInitiatives, collapsedIds);

  return (
    <div
      ref={scrollContainerRef}
      data-testid="roadmap-gantt-scroll"
      data-today-offset={geometry.todayOffsetPx}
      className={cn(
        "isolate min-h-0 flex-1 overflow-auto bg-background [--gantt-label-w:15rem] sm:[--gantt-label-w:18rem] lg:[--gantt-label-w:20rem]",
        activeDrag?.activated && "select-none",
      )}
    >
      <div
        className="relative flex min-w-full flex-col"
        style={{ width: `calc(var(--gantt-label-w) + ${geometry.totalWidthPx}px)` }}
      >
        <div className="sticky top-0 z-50 flex border-b border-border/80 bg-background/95 backdrop-blur-xs">
          <div className="sticky left-0 z-20 flex w-(--gantt-label-w) shrink-0 items-end justify-between border-r border-border/80 bg-background px-4 py-2.5">
            <span className="text-xs font-medium text-muted-foreground">
              <T>Initiatives & Threads</T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>Score</T>
            </span>
          </div>
          <div
            className="relative z-10 shrink-0 select-none"
            style={{ width: `${geometry.totalWidthPx}px` }}
          >
            {zoom !== "months" ? (
              <div className="relative h-6 border-b border-border/50">
                {geometry.monthHeaders.map((month) => (
                  <div
                    key={month.key}
                    className="absolute top-0 bottom-0 flex items-center overflow-hidden border-r border-border/50 px-2 text-2xs font-medium text-muted-foreground whitespace-nowrap"
                    style={{ left: `${month.leftPx}px`, width: `${month.widthPx}px` }}
                  >
                    {month.widthPx >= 48 ? month.label : null}
                  </div>
                ))}
              </div>
            ) : null}
            <div className="relative h-7">
              {geometry.tickColumns.map((column) => {
                const obscuredByToday =
                  Math.abs(column.leftPx + column.widthPx / 2 - geometry.todayOffsetPx) < 34;
                return (
                  <div
                    key={column.key}
                    className={cn(
                      "absolute top-0 bottom-0 flex items-center justify-center gap-1 border-r border-border/40 px-1 text-2xs tabular-nums whitespace-nowrap",
                      column.isWeekend && "bg-muted/35",
                      column.isToday ? "font-semibold text-primary" : "text-muted-foreground",
                    )}
                    style={{ left: `${column.leftPx}px`, width: `${column.widthPx}px` }}
                  >
                    {!obscuredByToday ? (
                      <>
                        <span>{column.label}</span>
                        {column.sublabel && zoom === "days" ? (
                          <span className="text-3xs opacity-65">{column.sublabel[0]}</span>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                );
              })}
              <div
                aria-hidden
                className="pointer-events-none absolute top-1 z-20 -translate-x-1/2 rounded-xs bg-primary px-1.5 py-0.25 text-3xs font-semibold tracking-tight text-primary-foreground whitespace-nowrap"
                style={{ left: `${geometry.todayOffsetPx}px` }}
              >
                <T>Today</T>
              </div>
            </div>
          </div>
        </div>

        <div className="relative flex flex-col">
          <div
            aria-hidden
            data-testid="roadmap-shared-grid"
            className="pointer-events-none absolute top-0 bottom-0 z-0"
            style={{
              left: "var(--gantt-label-w)",
              width: `${geometry.totalWidthPx}px`,
            }}
          >
            {geometry.tickColumns.map((column) => (
              <div
                key={column.key}
                className={cn(
                  "absolute top-0 bottom-0 border-r border-border/25",
                  column.isWeekend && "bg-muted/15",
                )}
                style={{ left: `${column.leftPx}px`, width: `${column.widthPx}px` }}
              />
            ))}
          </div>

          <div
            aria-hidden
            data-testid="roadmap-today-line"
            className="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-primary/70"
            style={{ left: `calc(var(--gantt-label-w) + ${geometry.todayOffsetPx}px)` }}
          />

          {dependencyLayout.edges.length > 0 ? (
            <svg
              aria-hidden
              data-testid="roadmap-dependency-svg"
              className="pointer-events-none absolute top-0 z-10 overflow-visible"
              style={{
                left: "var(--gantt-label-w)",
                width: `${geometry.totalWidthPx}px`,
                height: `${dependencyLayout.totalHeightPx}px`,
              }}
              width={geometry.totalWidthPx}
              height={dependencyLayout.totalHeightPx}
            >
              <defs>
                <marker
                  id="roadmap-arrow-default"
                  viewBox="0 0 8 8"
                  refX="6"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" className="fill-muted-foreground/65" />
                </marker>
                <marker
                  id="roadmap-arrow-active"
                  viewBox="0 0 8 8"
                  refX="6"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" className="fill-primary" />
                </marker>
                <marker
                  id="roadmap-arrow-blocking"
                  viewBox="0 0 8 8"
                  refX="6"
                  refY="4"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto"
                >
                  <path d="M 0 1 L 7 4 L 0 7 z" className="fill-warning" />
                </marker>
              </defs>
              {dependencyLayout.edges.map((edge) => {
                const isConnected =
                  connectedNodes.size > 0 &&
                  connectedNodes.has(edge.fromNodeKey) &&
                  connectedNodes.has(edge.toNodeKey);
                const dimmed = connectedNodes.size > 0 && !isConnected;
                const strokeClass = edge.isBlocking
                  ? "stroke-warning"
                  : isConnected
                    ? "stroke-primary"
                    : "stroke-muted-foreground/50";
                const markerEnd = edge.isBlocking
                  ? "url(#roadmap-arrow-blocking)"
                  : isConnected
                    ? "url(#roadmap-arrow-active)"
                    : "url(#roadmap-arrow-default)";

                return (
                  <path
                    key={edge.key}
                    data-testid={`roadmap-dep-edge-${edge.fromId}-${edge.toId}`}
                    data-blocking={edge.isBlocking ? "true" : "false"}
                    data-highlighted={isConnected ? "true" : "false"}
                    d={edge.path}
                    fill="none"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={isConnected ? 2.25 : edge.isBlocking ? 1.85 : 1.5}
                    markerEnd={markerEnd}
                    className={cn(
                      "transition-opacity duration-150",
                      strokeClass,
                      dimmed ? "opacity-20" : "opacity-95",
                    )}
                  />
                );
              })}
            </svg>
          ) : null}

          {activeDrag?.activated && activeDragPlacement !== null ? (
            <div
              data-testid="roadmap-drag-date-pill"
              className="pointer-events-none absolute z-30 flex items-center gap-1.5 rounded-md border border-border bg-popover px-2 py-1 text-2xs font-medium text-popover-foreground shadow-md tabular-nums whitespace-nowrap"
              style={{
                left: `calc(var(--gantt-label-w) + ${Math.max(8, Math.min(activeDragPlacement.leftPx, Math.max(8, geometry.totalWidthPx - 210)))}px)`,
                top: `${activeDrag.rowTopPx < 34 ? activeDrag.rowTopPx + (activeDrag.kind === "initiative" ? GANTT_INITIATIVE_ROW_HEIGHT_PX : GANTT_THREAD_ROW_HEIGHT_PX) + 4 : activeDrag.rowTopPx - 28}px`,
              }}
            >
              <span data-testid="roadmap-drag-date-range">
                {formatShortCalendarDate(activeDrag.previewStartDate)} →{" "}
                {formatShortCalendarDate(activeDrag.previewTargetDate)}
              </span>
              {activeDrag.deltaDays !== 0 ? (
                <span
                  data-testid="roadmap-drag-date-delta"
                  className="rounded-xs bg-primary/15 px-1 text-primary"
                >
                  {activeDrag.deltaDays > 0
                    ? `+${activeDrag.deltaDays}d`
                    : `${activeDrag.deltaDays}d`}
                </span>
              ) : null}
              {activeDragBlockingSlipDays > 0 ? (
                <span className="inline-flex items-center gap-0.5 rounded-xs bg-warning/20 px-1 text-warning-foreground">
                  <AlertTriangleIcon aria-hidden className="size-2.5 text-warning" />+
                  {activeDragBlockingSlipDays}d
                </span>
              ) : null}
            </div>
          ) : null}

          {rowsWithOffsets.map(({ initiative, initTop, threadTops }) => {
            const collapsed = collapsedIds.has(initiative.id);
            const unit = formatScoreUnit(initiative.scoreLabel);
            const initNodeKey = `initiative:${initiative.id}`;
            const initRange = previewDates.get(initNodeKey) ?? {
              startDate: initiative.startDate,
              targetDate: initiative.targetDate,
            };
            const initBar = computeBarPlacement(
              geometry,
              initRange.startDate,
              initRange.targetDate,
            );
            const completedText = formatScoreNumber(initiative.pointsCompleted);
            const totalText = formatScoreNumber(initiative.pointsTotal);
            const isInitDragging = activeDrag?.activated && activeDrag.nodeKey === initNodeKey;
            const isInitConnected =
              connectedNodes.size > 0 &&
              connectedNodes.has(initNodeKey) &&
              focusedNodeKey !== initNodeKey;
            const canDragInit = canOperate && onRescheduleInitiative !== undefined;

            return (
              <div key={initiative.id} data-testid={`roadmap-initiative-${initiative.id}`}>
                <div className="group/init-row flex h-12 border-b border-border/70 bg-muted/20">
                  <div className="sticky left-0 z-40 flex w-(--gantt-label-w) shrink-0 items-center gap-1.5 border-r border-border/80 bg-background px-2.5">
                    <button
                      type="button"
                      aria-label={
                        collapsed
                          ? gt`Expand ${{ title: initiative.title }}`
                          : gt`Collapse ${{ title: initiative.title }}`
                      }
                      onClick={() => onToggleCollapse(initiative.id)}
                      className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {collapsed ? (
                        <ChevronRightIcon className="size-3.5" />
                      ) : (
                        <ChevronDownIcon className="size-3.5" />
                      )}
                    </button>
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        initiativeStatusDotClass(initiative.status),
                      )}
                    />
                    <SharedTooltipTrigger
                      side="right"
                      label={
                        <div className="flex max-w-64 flex-col gap-1 text-xs">
                          <div className="font-semibold">{initiative.title}</div>
                          {initiative.description ? (
                            <div className="text-muted-foreground">{initiative.description}</div>
                          ) : null}
                          <div className="text-muted-foreground tabular-nums">
                            {formatShortCalendarDate(initRange.startDate)} →{" "}
                            {formatShortCalendarDate(initRange.targetDate)}
                          </div>
                        </div>
                      }
                      render={
                        <button
                          type="button"
                          onClick={() => onToggleCollapse(initiative.id)}
                          className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm font-medium text-foreground"
                        />
                      }
                    >
                      {initiative.title}
                    </SharedTooltipTrigger>

                    <div
                      className={cn(
                        "absolute right-2.5 z-10 flex items-center gap-0.5 rounded-sm bg-background/95 ps-1 transition-opacity",
                        confirmDeleteId === initiative.id
                          ? "pointer-events-auto opacity-100"
                          : "pointer-events-none opacity-0 group-hover/init-row:pointer-events-auto group-hover/init-row:opacity-100 group-focus-within/init-row:pointer-events-auto group-focus-within/init-row:opacity-100",
                      )}
                    >
                      {canOperate ? (
                        confirmDeleteId === initiative.id ? (
                          <>
                            <Button
                              aria-label={gt`Confirm delete ${{ title: initiative.title }}`}
                              size="micro"
                              variant="destructive"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDeleteInitiative(initiative);
                              }}
                            >
                              <T>Delete</T>
                            </Button>
                            <Button
                              aria-label={gt`Cancel delete ${{ title: initiative.title }}`}
                              size="micro"
                              variant="ghost"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              <T>Cancel</T>
                            </Button>
                          </>
                        ) : (
                          <>
                            <SharedTooltipTrigger
                              label={<T>Manage threads</T>}
                              render={
                                <Button
                                  aria-label={gt`Manage threads for ${{ title: initiative.title }}`}
                                  size="icon-micro"
                                  variant="ghost-muted"
                                  onClick={() => onEditInitiative(initiative)}
                                />
                              }
                            >
                              <Link2Icon />
                            </SharedTooltipTrigger>
                            <SharedTooltipTrigger
                              label={<T>Edit initiative</T>}
                              render={
                                <Button
                                  aria-label={gt`Edit ${{ title: initiative.title }}`}
                                  size="icon-micro"
                                  variant="ghost-muted"
                                  onClick={() => onEditInitiative(initiative)}
                                />
                              }
                            >
                              <PencilIcon />
                            </SharedTooltipTrigger>
                            <SharedTooltipTrigger
                              label={<T>Delete initiative</T>}
                              render={
                                <Button
                                  aria-label={gt`Delete ${{ title: initiative.title }}`}
                                  size="icon-micro"
                                  variant="ghost-destructive"
                                  onClick={() => setConfirmDeleteId(initiative.id)}
                                />
                              }
                            >
                              <Trash2Icon />
                            </SharedTooltipTrigger>
                          </>
                        )
                      ) : null}
                    </div>

                    <Badge size="sm" variant="secondary">
                      <span className="tabular-nums">
                        {completedText}/{totalText} {unit}
                      </span>
                    </Badge>
                  </div>

                  <div
                    className="relative z-20 shrink-0"
                    style={{ width: `${geometry.totalWidthPx}px` }}
                  >
                    <div
                      data-testid={`roadmap-initiative-bar-${initiative.id}`}
                      data-start-date={initRange.startDate}
                      data-target-date={initRange.targetDate}
                      data-dragging={isInitDragging ? "true" : undefined}
                      data-slip={initiative.slip !== null ? "true" : undefined}
                      data-clipped-start={initBar.clippedStart ? "true" : undefined}
                      data-clipped-end={initBar.clippedEnd ? "true" : undefined}
                      onMouseEnter={() => setHoveredNodeKey(initNodeKey)}
                      onMouseLeave={() =>
                        setHoveredNodeKey((current) => (current === initNodeKey ? null : current))
                      }
                      onPointerDown={(event) =>
                        startPointerDrag(event, {
                          kind: "initiative",
                          id: initiative.id,
                          nodeKey: initNodeKey,
                          title: initiative.title,
                          initiative,
                          mode: "move",
                          startDate: initRange.startDate,
                          targetDate: initRange.targetDate,
                          rowTopPx: initTop,
                        })
                      }
                      className={cn(
                        "group/init-bar absolute top-2 bottom-2 z-10 flex items-center rounded-md border transition-shadow",
                        initiativeBarTrackClass(initiative.status),
                        initBar.clippedStart && "rounded-s-none border-dashed",
                        initBar.clippedEnd && "rounded-e-none border-dashed",
                        canDragInit &&
                          (isInitDragging
                            ? "cursor-grabbing shadow-md ring-2 ring-primary/60"
                            : "cursor-grab"),
                        initiative.slip !== null &&
                          !isInitDragging &&
                          "border-warning/75 ring-1 ring-warning/50",
                        isInitConnected && !isInitDragging && "ring-2 ring-primary/50",
                      )}
                      style={{ left: `${initBar.leftPx}px`, width: `${initBar.widthPx}px` }}
                    >
                      <button
                        type="button"
                        aria-label={gt`Initiative ${{ title: initiative.title }}`}
                        onClick={() => {
                          if (suppressClickNodeRef.current === initNodeKey) return;
                          onToggleCollapse(initiative.id);
                        }}
                        onKeyDown={(event) =>
                          handleBarKeyDown(event, {
                            kind: "initiative",
                            id: initiative.id,
                            nodeKey: initNodeKey,
                            title: initiative.title,
                            initiative,
                            startDate: initRange.startDate,
                            targetDate: initRange.targetDate,
                            rowTopPx: initTop,
                          })
                        }
                        onBlur={() => handleBarBlur(initNodeKey)}
                        className="relative flex size-full cursor-[inherit] items-center overflow-hidden rounded-[inherit] px-2.5 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "pointer-events-none absolute inset-y-0 left-0",
                            initiativeBarFillClass(initiative.status),
                          )}
                          style={{ width: `${initiative.percent}%` }}
                        />
                        <span className="relative z-10 flex min-w-0 flex-1 items-center justify-between gap-2 text-xs font-medium whitespace-nowrap">
                          <span className="truncate">{initiative.title}</span>
                          <span className="shrink-0 tabular-nums">
                            {initiative.percent}% · {completedText}/{totalText} {unit}
                          </span>
                        </span>
                      </button>

                      {canDragInit ? (
                        <>
                          <div
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={gt`Resize start date for ${{ title: initiative.title }}`}
                            data-testid={`roadmap-resize-start-${initiative.id}`}
                            onPointerDown={(event) =>
                              startPointerDrag(event, {
                                kind: "initiative",
                                id: initiative.id,
                                nodeKey: initNodeKey,
                                title: initiative.title,
                                initiative,
                                mode: "resize-start",
                                startDate: initRange.startDate,
                                targetDate: initRange.targetDate,
                                rowTopPx: initTop,
                              })
                            }
                            className="absolute inset-y-0 left-0 z-30 flex w-2.5 cursor-ew-resize items-center justify-center rounded-s-md"
                          >
                            <span
                              aria-hidden
                              className="h-3.5 w-0.5 rounded-full bg-foreground/45 opacity-0 transition-opacity group-hover/init-bar:opacity-100"
                            />
                          </div>
                          <div
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={gt`Resize target date for ${{ title: initiative.title }}`}
                            data-testid={`roadmap-resize-end-${initiative.id}`}
                            onPointerDown={(event) =>
                              startPointerDrag(event, {
                                kind: "initiative",
                                id: initiative.id,
                                nodeKey: initNodeKey,
                                title: initiative.title,
                                initiative,
                                mode: "resize-end",
                                startDate: initRange.startDate,
                                targetDate: initRange.targetDate,
                                rowTopPx: initTop,
                              })
                            }
                            className="absolute inset-y-0 right-0 z-30 flex w-2.5 cursor-ew-resize items-center justify-center rounded-e-md"
                          >
                            <span
                              aria-hidden
                              className="h-3.5 w-0.5 rounded-full bg-foreground/45 opacity-0 transition-opacity group-hover/init-bar:opacity-100"
                            />
                          </div>
                        </>
                      ) : null}
                    </div>

                    {initiative.slip !== null && !isInitDragging ? (
                      <div
                        className="absolute top-1/2 z-10 -translate-y-1/2"
                        style={{
                          left: `${initBar.leftPx + initBar.widthPx + (outgoingNodeKeys.has(initNodeKey) ? 16 : 8)}px`,
                        }}
                      >
                        <SlipBadgePopover
                          id={initiative.id}
                          slip={initiative.slip}
                          canOperate={canDragInit}
                          onAutoShift={(days) => {
                            void commitSchedule({
                              kind: "initiative",
                              id: initiative.id,
                              nodeKey: initNodeKey,
                              initiative,
                              originStartDate: initRange.startDate,
                              originTargetDate: initRange.targetDate,
                              startDate: addCalendarDays(initRange.startDate, days),
                              targetDate: addCalendarDays(initRange.targetDate, days),
                            });
                          }}
                        />
                      </div>
                    ) : null}
                  </div>
                </div>

                {!collapsed ? (
                  initiative.threads.length === 0 ? (
                    <div className="flex h-9 border-b border-border/40">
                      <div className="sticky left-0 z-40 flex w-(--gantt-label-w) shrink-0 items-center justify-between border-r border-border/80 bg-background ps-9 pe-3 text-xs text-muted-foreground">
                        <span>
                          <T>No threads registered</T>
                        </span>
                        {canOperate ? (
                          <Button
                            size="micro"
                            variant="ghost"
                            onClick={() => onEditInitiative(initiative)}
                          >
                            <T>Register threads</T>
                          </Button>
                        ) : null}
                      </div>
                      <div
                        className="relative shrink-0"
                        style={{ width: `${geometry.totalWidthPx}px` }}
                      />
                    </div>
                  ) : (
                    initiative.threads.map((thread, threadIndex) => {
                      const threadNodeKey = `thread:${thread.threadId}`;
                      const threadRange = previewDates.get(threadNodeKey) ?? {
                        startDate: thread.startDate,
                        targetDate: thread.targetDate,
                      };
                      const threadBar = computeBarPlacement(
                        geometry,
                        threadRange.startDate,
                        threadRange.targetDate,
                      );
                      const threadUnit = formatScoreUnit(thread.scoreLabel);
                      const dotOffsets = computeCheckpointDotOffsets(
                        thread.checkpoints,
                        threadBar.widthPx,
                      );
                      const indentPx = 28 + Math.min(thread.depth, 3) * 16;
                      const isThreadDragging =
                        activeDrag?.activated && activeDrag.nodeKey === threadNodeKey;
                      const isThreadConnected =
                        connectedNodes.size > 0 &&
                        connectedNodes.has(threadNodeKey) &&
                        focusedNodeKey !== threadNodeKey;
                      const canDragThread = canOperate && onRescheduleThread !== undefined;
                      const threadRowTopPx =
                        threadTops[threadIndex] ?? initTop + GANTT_INITIATIVE_ROW_HEIGHT_PX;

                      return (
                        <div
                          key={`${initiative.id}:${thread.threadId}`}
                          data-testid={`roadmap-thread-row-${thread.threadId}`}
                          className="group/thread-row flex h-10 border-b border-border/40 transition-colors hover:bg-accent/25"
                        >
                          <div
                            className="sticky left-0 z-40 flex w-(--gantt-label-w) shrink-0 items-center justify-between gap-2 border-r border-border/80 bg-background pe-3 group-hover/thread-row:bg-accent/20"
                            style={{ paddingLeft: `${indentPx}px` }}
                          >
                            <button
                              type="button"
                              onClick={() => onOpenThread(thread.threadId)}
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-xs text-foreground hover:underline"
                            >
                              <span
                                aria-hidden
                                className={cn(
                                  "size-1.5 shrink-0 rounded-full",
                                  threadStatusDotClass(thread.status),
                                )}
                              />
                              <span className="truncate">{thread.title}</span>
                            </button>
                            <span className="shrink-0 text-2xs text-muted-foreground tabular-nums whitespace-nowrap">
                              {formatScoreNumber(thread.pointsCompleted)}/
                              {formatScoreNumber(thread.pointsTotal)} {threadUnit}
                            </span>
                          </div>

                          <div
                            className="relative z-20 shrink-0"
                            style={{ width: `${geometry.totalWidthPx}px` }}
                          >
                            <div
                              data-testid={`roadmap-thread-bar-${thread.threadId}`}
                              data-start-date={threadRange.startDate}
                              data-target-date={threadRange.targetDate}
                              data-dragging={isThreadDragging ? "true" : undefined}
                              data-slip={thread.slip !== null ? "true" : undefined}
                              data-clipped-start={threadBar.clippedStart ? "true" : undefined}
                              data-clipped-end={threadBar.clippedEnd ? "true" : undefined}
                              onMouseEnter={() => setHoveredNodeKey(threadNodeKey)}
                              onMouseLeave={() =>
                                setHoveredNodeKey((current) =>
                                  current === threadNodeKey ? null : current,
                                )
                              }
                              onPointerDown={(event) =>
                                startPointerDrag(event, {
                                  kind: "thread",
                                  id: thread.threadId,
                                  nodeKey: threadNodeKey,
                                  title: thread.title,
                                  mode: "move",
                                  startDate: threadRange.startDate,
                                  targetDate: threadRange.targetDate,
                                  rowTopPx: threadRowTopPx,
                                })
                              }
                              className={cn(
                                "group/thread-bar absolute top-2 bottom-2 z-10 flex items-center rounded-sm border transition-shadow",
                                threadBarTrackClass(thread.status),
                                threadBar.clippedStart && "rounded-s-none border-dashed",
                                threadBar.clippedEnd && "rounded-e-none border-dashed",
                                canDragThread &&
                                  (isThreadDragging
                                    ? "cursor-grabbing shadow-md ring-2 ring-primary/60"
                                    : "cursor-grab"),
                                thread.slip !== null &&
                                  !isThreadDragging &&
                                  "border-warning/75 ring-1 ring-warning/50",
                                isThreadConnected && !isThreadDragging && "ring-2 ring-primary/50",
                              )}
                              style={{
                                left: `${threadBar.leftPx}px`,
                                width: `${threadBar.widthPx}px`,
                              }}
                            >
                              <button
                                type="button"
                                aria-label={gt`Open thread ${{ title: thread.title }}`}
                                onClick={() => {
                                  if (suppressClickNodeRef.current === threadNodeKey) return;
                                  onOpenThread(thread.threadId);
                                }}
                                onKeyDown={(event) =>
                                  handleBarKeyDown(event, {
                                    kind: "thread",
                                    id: thread.threadId,
                                    nodeKey: threadNodeKey,
                                    title: thread.title,
                                    startDate: threadRange.startDate,
                                    targetDate: threadRange.targetDate,
                                    rowTopPx: threadRowTopPx,
                                  })
                                }
                                onBlur={() => handleBarBlur(threadNodeKey)}
                                className="relative flex size-full cursor-[inherit] items-center overflow-hidden rounded-[inherit] text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              >
                                <span
                                  aria-hidden
                                  className={cn(
                                    "pointer-events-none absolute inset-y-0 left-0",
                                    threadBarFillClass(thread.status),
                                  )}
                                  style={{ width: `${thread.percent}%` }}
                                />
                              </button>

                              {dotOffsets.map(({ checkpoint, leftPercent }) => (
                                <SharedTooltipTrigger
                                  key={checkpoint.id}
                                  side="top"
                                  label={
                                    <div className="flex flex-col gap-0.5 text-xs">
                                      <div className="font-medium">{checkpoint.label}</div>
                                      <div className="text-muted-foreground tabular-nums">
                                        {checkpoint.done ? (
                                          <T>
                                            Done · <Var>{formatScoreNumber(checkpoint.points)}</Var>{" "}
                                            <Var>{threadUnit}</Var>
                                          </T>
                                        ) : (
                                          <T>
                                            Pending ·{" "}
                                            <Var>{formatScoreNumber(checkpoint.points)}</Var>{" "}
                                            <Var>{threadUnit}</Var>
                                          </T>
                                        )}
                                      </div>
                                    </div>
                                  }
                                  render={
                                    <span
                                      aria-label={checkpoint.label}
                                      data-checkpoint-done={checkpoint.done ? "true" : "false"}
                                      onPointerDown={(event) => event.stopPropagation()}
                                      className={cn(
                                        "pointer-events-auto absolute top-1/2 z-20 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border",
                                        checkpoint.done
                                          ? "border-background bg-success shadow-xs"
                                          : "border-foreground/55 bg-background",
                                      )}
                                      style={{ left: `${leftPercent}%` }}
                                    />
                                  }
                                />
                              ))}

                              {canDragThread ? (
                                <>
                                  <div
                                    role="separator"
                                    aria-orientation="vertical"
                                    aria-label={gt`Resize start date for ${{ title: thread.title }}`}
                                    data-testid={`roadmap-resize-start-${thread.threadId}`}
                                    onPointerDown={(event) =>
                                      startPointerDrag(event, {
                                        kind: "thread",
                                        id: thread.threadId,
                                        nodeKey: threadNodeKey,
                                        title: thread.title,
                                        mode: "resize-start",
                                        startDate: threadRange.startDate,
                                        targetDate: threadRange.targetDate,
                                        rowTopPx: threadRowTopPx,
                                      })
                                    }
                                    className="absolute inset-y-0 left-0 z-30 flex w-2 cursor-ew-resize items-center justify-center rounded-s-sm"
                                  >
                                    <span
                                      aria-hidden
                                      className="h-3 w-0.5 rounded-full bg-foreground/45 opacity-0 transition-opacity group-hover/thread-bar:opacity-100"
                                    />
                                  </div>
                                  <div
                                    role="separator"
                                    aria-orientation="vertical"
                                    aria-label={gt`Resize target date for ${{ title: thread.title }}`}
                                    data-testid={`roadmap-resize-end-${thread.threadId}`}
                                    onPointerDown={(event) =>
                                      startPointerDrag(event, {
                                        kind: "thread",
                                        id: thread.threadId,
                                        nodeKey: threadNodeKey,
                                        title: thread.title,
                                        mode: "resize-end",
                                        startDate: threadRange.startDate,
                                        targetDate: threadRange.targetDate,
                                        rowTopPx: threadRowTopPx,
                                      })
                                    }
                                    className="absolute inset-y-0 right-0 z-30 flex w-2 cursor-ew-resize items-center justify-center rounded-e-sm"
                                  >
                                    <span
                                      aria-hidden
                                      className="h-3 w-0.5 rounded-full bg-foreground/45 opacity-0 transition-opacity group-hover/thread-bar:opacity-100"
                                    />
                                  </div>
                                </>
                              ) : null}
                            </div>

                            <div
                              className="absolute top-1/2 z-10 flex -translate-y-1/2 items-center gap-1.5"
                              style={{
                                left: `${threadBar.leftPx + threadBar.widthPx + (outgoingNodeKeys.has(threadNodeKey) ? 16 : 8)}px`,
                              }}
                            >
                              <span
                                aria-hidden
                                className="pointer-events-none text-2xs font-medium text-muted-foreground tabular-nums whitespace-nowrap"
                              >
                                {thread.percent}%
                              </span>
                              {thread.slip !== null && !isThreadDragging ? (
                                <SlipBadgePopover
                                  id={thread.threadId}
                                  slip={thread.slip}
                                  canOperate={canDragThread}
                                  onAutoShift={(days) => {
                                    void commitSchedule({
                                      kind: "thread",
                                      id: thread.threadId,
                                      nodeKey: threadNodeKey,
                                      originStartDate: threadRange.startDate,
                                      originTargetDate: threadRange.targetDate,
                                      startDate: addCalendarDays(threadRange.startDate, days),
                                      targetDate: addCalendarDays(threadRange.targetDate, days),
                                    });
                                  }}
                                />
                              ) : null}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
