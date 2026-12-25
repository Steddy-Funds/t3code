import {
  formatScoreNumber,
  formatScoreUnit,
  type IsoCalendarDate,
  type ProgressStatus,
  type RoadmapInitiativeId,
  type RoadmapInitiativeStatus,
  type RoadmapInitiativeSummary,
  type ThreadId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, Link2Icon, PencilIcon, Trash2Icon } from "lucide-react";
import { useState, type RefObject } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  buildGanttTimelineGeometry,
  computeBarPlacement,
  computeCheckpointDotOffsets,
  formatShortCalendarDate,
  type GanttZoomLevel,
} from "./ganttMath";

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
}) {
  const gt = useGT();
  const [confirmDeleteId, setConfirmDeleteId] = useState<RoadmapInitiativeId | null>(null);
  const geometry = buildGanttTimelineGeometry({
    initiatives,
    todayIso,
    zoom,
  });

  return (
    <div
      ref={scrollContainerRef}
      data-testid="roadmap-gantt-scroll"
      data-today-offset={geometry.todayOffsetPx}
      className="min-h-0 flex-1 overflow-auto bg-background [--gantt-label-w:15rem] sm:[--gantt-label-w:18rem] lg:[--gantt-label-w:20rem]"
    >
      <div
        className="relative flex min-w-full flex-col"
        style={{ width: `calc(var(--gantt-label-w) + ${geometry.totalWidthPx}px)` }}
      >
        <div className="sticky top-0 z-30 flex border-b border-border/80 bg-background/95 backdrop-blur-xs">
          <div className="sticky left-0 z-40 flex w-(--gantt-label-w) shrink-0 items-end justify-between border-r border-border/80 bg-background px-4 py-2.5">
            <span className="text-xs font-medium text-muted-foreground">
              <T>Initiatives & Threads</T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>Score</T>
            </span>
          </div>
          <div
            className="relative shrink-0 select-none"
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

          {initiatives.map((initiative) => {
            const collapsed = collapsedIds.has(initiative.id);
            const unit = formatScoreUnit(initiative.scoreLabel);
            const initBar = computeBarPlacement(
              geometry,
              initiative.startDate,
              initiative.targetDate,
            );
            const completedText = formatScoreNumber(initiative.pointsCompleted);
            const totalText = formatScoreNumber(initiative.pointsTotal);

            return (
              <div key={initiative.id} data-testid={`roadmap-initiative-${initiative.id}`}>
                <div className="group/init-row flex h-12 border-b border-border/70 bg-muted/20">
                  <div className="sticky left-0 z-20 flex w-(--gantt-label-w) shrink-0 items-center gap-1.5 border-r border-border/80 bg-background px-2.5">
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
                            {formatShortCalendarDate(initiative.startDate)} →{" "}
                            {formatShortCalendarDate(initiative.targetDate)}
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
                    className="relative shrink-0"
                    style={{ width: `${geometry.totalWidthPx}px` }}
                  >
                    <button
                      type="button"
                      onClick={() => onToggleCollapse(initiative.id)}
                      data-testid={`roadmap-initiative-bar-${initiative.id}`}
                      data-clipped-start={initBar.clippedStart ? "true" : undefined}
                      data-clipped-end={initBar.clippedEnd ? "true" : undefined}
                      className={cn(
                        "absolute top-2 bottom-2 flex cursor-pointer items-center overflow-hidden rounded-md border px-2 text-left transition-colors hover:brightness-95 dark:hover:brightness-110",
                        initiativeBarTrackClass(initiative.status),
                        initBar.clippedStart && "rounded-s-none border-dashed",
                        initBar.clippedEnd && "rounded-e-none border-dashed",
                      )}
                      style={{ left: `${initBar.leftPx}px`, width: `${initBar.widthPx}px` }}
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
                  </div>
                </div>

                {!collapsed ? (
                  initiative.threads.length === 0 ? (
                    <div className="flex h-9 border-b border-border/40">
                      <div className="sticky left-0 z-20 flex w-(--gantt-label-w) shrink-0 items-center justify-between border-r border-border/80 bg-background ps-9 pe-3 text-xs text-muted-foreground">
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
                    initiative.threads.map((thread) => {
                      const threadBar = computeBarPlacement(
                        geometry,
                        thread.startDate,
                        thread.targetDate,
                      );
                      const threadUnit = formatScoreUnit(thread.scoreLabel);
                      const dotOffsets = computeCheckpointDotOffsets(
                        thread.checkpoints,
                        threadBar.widthPx,
                      );
                      const indentPx = 28 + Math.min(thread.depth, 3) * 16;

                      return (
                        <div
                          key={`${initiative.id}:${thread.threadId}`}
                          data-testid={`roadmap-thread-row-${thread.threadId}`}
                          className="group/thread-row flex h-10 border-b border-border/40 transition-colors hover:bg-accent/25"
                        >
                          <div
                            className="sticky left-0 z-20 flex w-(--gantt-label-w) shrink-0 items-center justify-between gap-2 border-r border-border/80 bg-background pe-3 group-hover/thread-row:bg-accent/20"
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
                            className="relative shrink-0"
                            style={{ width: `${geometry.totalWidthPx}px` }}
                          >
                            <div
                              data-testid={`roadmap-thread-bar-${thread.threadId}`}
                              data-clipped-start={threadBar.clippedStart ? "true" : undefined}
                              data-clipped-end={threadBar.clippedEnd ? "true" : undefined}
                              className={cn(
                                "absolute top-2 bottom-2 flex items-center rounded-sm border",
                                threadBarTrackClass(thread.status),
                                threadBar.clippedStart && "rounded-s-none border-dashed",
                                threadBar.clippedEnd && "rounded-e-none border-dashed",
                              )}
                              style={{
                                left: `${threadBar.leftPx}px`,
                                width: `${threadBar.widthPx}px`,
                              }}
                            >
                              <button
                                type="button"
                                aria-label={gt`Open thread ${{ title: thread.title }}`}
                                onClick={() => onOpenThread(thread.threadId)}
                                className="relative flex size-full cursor-pointer items-center overflow-hidden rounded-[inherit] text-left"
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
                            </div>
                            <span
                              aria-hidden
                              className="pointer-events-none absolute top-1/2 -translate-y-1/2 text-2xs font-medium text-muted-foreground tabular-nums whitespace-nowrap"
                              style={{ left: `${threadBar.leftPx + threadBar.widthPx + 8}px` }}
                            >
                              {thread.percent}%
                            </span>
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
