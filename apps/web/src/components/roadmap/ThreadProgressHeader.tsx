import {
  AuthOrchestrationOperateScope,
  formatScoreNumber,
  formatScoreUnit,
  type EnvironmentId,
  type ProgressCheckpointId,
  type ProgressStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  CalendarRangeIcon,
  ChevronDownIcon,
  GitBranchIcon,
  LayersIcon,
  PlusIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import {
  roadmapEnvironment,
  useThreadInitiatives,
  useThreadProgressRollup,
} from "../../state/roadmap";
import { useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { formatShortCalendarDate } from "./ganttMath";

function barFillClassName(status: ProgressStatus, percent: number): string {
  if (status === "blocked") return "bg-destructive";
  if (status === "completed" || percent >= 100) return "bg-success";
  if (status === "in_progress") return "bg-primary";
  return "bg-muted-foreground/45";
}

function statusBadgeVariant(status: ProgressStatus): "success" | "info" | "error" | "secondary" {
  switch (status) {
    case "completed":
      return "success";
    case "in_progress":
      return "info";
    case "blocked":
      return "error";
    case "not_started":
      return "secondary";
  }
}

function statusText(status: ProgressStatus, gt: ReturnType<typeof useGT>): string {
  switch (status) {
    case "completed":
      return gt({ context: "progress status" })`Completed`;
    case "in_progress":
      return gt({ context: "progress status" })`In progress`;
    case "blocked":
      return gt({ context: "progress status" })`Blocked`;
    case "not_started":
      return gt({ context: "progress status" })`Not started`;
  }
}

export function ThreadProgressHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const rollup = useThreadProgressRollup({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const initiatives = useThreadInitiatives({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const toggleCheckpoint = useOrchestrationCommand(roadmapEnvironment.toggleCheckpoint, {
    reportFailure: false,
  });
  const updateThreadProgress = useOrchestrationCommand(roadmapEnvironment.updateThreadProgress, {
    reportFailure: false,
  });

  const [open, setOpen] = useState(false);
  const [addingCheckpoint, setAddingCheckpoint] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newPoints, setNewPoints] = useState("2");
  const [busyCheckpointId, setBusyCheckpointId] = useState<ProgressCheckpointId | null>(null);
  const [savingCheckpoint, setSavingCheckpoint] = useState(false);

  if (rollup === null || !rollup.hasScore) return null;

  const unit = formatScoreUnit(rollup.scoreLabel);
  const completedText = formatScoreNumber(rollup.pointsCompleted);
  const totalText = formatScoreNumber(rollup.pointsTotal);
  const fillClass = barFillClassName(rollup.status, rollup.percent);

  const handleToggleCheckpoint = async (checkpointId: ProgressCheckpointId, done: boolean) => {
    if (!canOperate || busyCheckpointId !== null) return;
    setBusyCheckpointId(checkpointId);
    const result = await toggleCheckpoint({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, checkpointId, done },
    });
    setBusyCheckpointId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not update checkpoint`,
      });
    }
  };

  const handleAddCheckpoint = async () => {
    const trimmed = newLabel.trim();
    const parsedPoints = Number(newPoints);
    if (trimmed.length === 0 || !Number.isFinite(parsedPoints) || parsedPoints < 0) return;
    setSavingCheckpoint(true);
    const nextCheckpoints = [
      ...rollup.checkpoints.map((cp) => ({
        id: cp.id,
        label: cp.label,
        points: cp.points,
        done: cp.done,
      })),
      {
        label: trimmed,
        points: parsedPoints,
        done: false,
      },
    ];
    const result = await updateThreadProgress({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        managed: true,
        checkpoints: nextCheckpoints,
      },
    });
    setSavingCheckpoint(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not add checkpoint`,
      });
      return;
    }
    setNewLabel("");
    setNewPoints("2");
    setAddingCheckpoint(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="thread-header-progress-pill"
            aria-label={gt`Thread progress: ${{ completed: completedText }} of ${{ total: totalText }} ${{ unit }}, ${{ percent: rollup.percent }}%`}
            className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-2 rounded-md border border-border/70 bg-muted/45 px-2 text-xs text-foreground transition-colors hover:bg-accent/70 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]"
          />
        }
      >
        <span
          aria-hidden
          className="relative h-1.5 w-12 overflow-hidden rounded-full bg-foreground/12"
        >
          <span
            className={cn("block h-full rounded-full", fillClass)}
            style={{ width: `${rollup.percent}%` }}
          />
        </span>
        <span className="font-medium tabular-nums whitespace-nowrap">
          {completedText} / {totalText} {unit}
        </span>
        <span className="text-muted-foreground tabular-nums whitespace-nowrap">
          · {rollup.percent}%
        </span>
        <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup align="end" width="lg" padding="default">
        <div className="flex flex-col gap-4" data-testid="thread-progress-popover">
          <div className="flex items-start justify-between gap-3">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold tabular-nums">
                  {completedText} / {totalText} {unit}
                </span>
                <Badge size="sm" variant={statusBadgeVariant(rollup.status)}>
                  {statusText(rollup.status, gt)}
                </Badge>
              </div>
              {rollup.startDate !== null || rollup.targetDate !== null ? (
                <div className="text-xs text-muted-foreground tabular-nums">
                  {rollup.startDate ? formatShortCalendarDate(rollup.startDate) : "..."}
                  {" → "}
                  {rollup.targetDate ? formatShortCalendarDate(rollup.targetDate) : "..."}
                </div>
              ) : null}
            </div>
            <span className="text-lg font-semibold tabular-nums">{rollup.percent}%</span>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-foreground/10">
            <div
              className={cn("h-full rounded-full", fillClass)}
              style={{ width: `${rollup.percent}%` }}
            />
          </div>

          {rollup.managed && rollup.childContributions.length > 0 && rollup.ownPointsTotal > 0 ? (
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                <T>Direct thread score</T>
              </span>
              <span className="tabular-nums">
                {formatScoreNumber(rollup.ownPointsCompleted)} /{" "}
                {formatScoreNumber(rollup.ownPointsTotal)} {unit}
              </span>
            </div>
          ) : null}

          {rollup.checkpoints.length > 0 || (canOperate && rollup.managed) ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>
                    Checkpoints (<Var>{rollup.checkpoints.filter((cp) => cp.done).length}</Var>/
                    <Var>{rollup.checkpoints.length}</Var>)
                  </T>
                </span>
                {canOperate && !addingCheckpoint ? (
                  <Button size="micro" variant="ghost" onClick={() => setAddingCheckpoint(true)}>
                    <PlusIcon />
                    <T>Add</T>
                  </Button>
                ) : null}
              </div>

              {rollup.checkpoints.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {rollup.checkpoints.map((checkpoint) => (
                    <label
                      key={checkpoint.id}
                      className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/50"
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <Checkbox
                          checked={checkpoint.done}
                          disabled={!canOperate || busyCheckpointId === checkpoint.id}
                          onCheckedChange={(checked) => {
                            void handleToggleCheckpoint(checkpoint.id, checked === true);
                          }}
                        />
                        <span
                          className={cn(
                            "truncate",
                            checkpoint.done && "text-muted-foreground line-through",
                          )}
                        >
                          {checkpoint.label}
                        </span>
                      </span>
                      <span className="shrink-0 text-muted-foreground tabular-nums whitespace-nowrap">
                        {formatScoreNumber(checkpoint.points)} {unit}
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}

              {addingCheckpoint ? (
                <div className="flex items-center gap-1.5 pt-1">
                  <div className="min-w-0 flex-1">
                    <Input
                      size="compact"
                      placeholder={gt`Checkpoint label`}
                      value={newLabel}
                      onChange={(event) => setNewLabel(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void handleAddCheckpoint();
                        } else if (event.key === "Escape") {
                          setAddingCheckpoint(false);
                        }
                      }}
                    />
                  </div>
                  <div className="w-16 shrink-0">
                    <Input
                      size="compact"
                      type="number"
                      min={0}
                      step={1}
                      aria-label={gt`Points`}
                      value={newPoints}
                      onChange={(event) => setNewPoints(event.target.value)}
                    />
                  </div>
                  <Button
                    size="compact"
                    disabled={savingCheckpoint || newLabel.trim().length === 0}
                    onClick={() => void handleAddCheckpoint()}
                  >
                    <T>Save</T>
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          {rollup.childContributions.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <GitBranchIcon aria-hidden className="size-3.5" />
                <span>
                  <T>Child thread rollup</T>
                </span>
              </div>
              <div className="flex flex-col gap-1">
                {rollup.childContributions.map((child) => {
                  const childUnit = formatScoreUnit(child.scoreLabel ?? rollup.scoreLabel);
                  return (
                    <button
                      key={child.threadId}
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        props.onOpenThread(child.threadId);
                      }}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/60"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">{child.title}</span>
                        {child.descendantCount > 0 ? (
                          <Badge size="sm" variant="secondary">
                            <LayersIcon className="size-2.5" />+{child.descendantCount}
                          </Badge>
                        ) : null}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span className="h-1.5 w-10 overflow-hidden rounded-full bg-foreground/12">
                          <span
                            className={cn(
                              "block h-full rounded-full",
                              barFillClassName(child.status, child.percent),
                            )}
                            style={{ width: `${child.percent}%` }}
                          />
                        </span>
                        <span className="text-muted-foreground tabular-nums whitespace-nowrap">
                          {formatScoreNumber(child.pointsCompleted)}/
                          {formatScoreNumber(child.pointsTotal)} {childUnit}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {initiatives.length > 0 ? (
            <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Roadmap initiatives</T>
              </span>
              <div className="flex flex-wrap gap-1.5">
                {initiatives.map((initiative) => (
                  <Button
                    key={initiative.id}
                    size="compact"
                    variant="outline"
                    onClick={() => {
                      setOpen(false);
                      void navigate({ to: "/roadmap" });
                    }}
                  >
                    <CalendarRangeIcon />
                    <span className="max-w-44 truncate">{initiative.title}</span>
                    <span className="text-muted-foreground tabular-nums">
                      {initiative.percent}%
                    </span>
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
