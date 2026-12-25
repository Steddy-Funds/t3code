import {
  AuthOrchestrationOperateScope,
  findDependencyCycle,
  formatScoreNumber,
  formatScoreUnit,
  type EnvironmentId,
  type IsoCalendarDate,
  type ProgressCheckpointId,
  type ProgressStatus,
  type RoadmapAddCheckpointInput,
  type RoadmapDeleteCheckpointInput,
  type RoadmapInitiativeId,
  type RoadmapInitiativeSummary,
  type RoadmapSetInitiativeThreadsInput,
  type RoadmapToggleCheckpointInput,
  type RoadmapUpdateThreadProgressInput,
  type ThreadId,
  type ThreadProgressRollup,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CalendarRangeIcon,
  ChevronDownIcon,
  GitBranchIcon,
  LayersIcon,
  Link2Icon,
  PencilIcon,
  PlusIcon,
  TargetIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { useVisibleThreadShells } from "../../state/entities";
import {
  roadmapEnvironment,
  useRoadmapSnapshot,
  useRoadmapSupported,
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import {
  addCalendarDays,
  computeLocalThreadSlip,
  formatShortCalendarDate,
  getLocalTodayIsoDate,
  subscribeLocalToday,
} from "./ganttMath";
import {
  threadProgressPopover,
  useThreadProgressPopoverRequest,
} from "./threadProgressPopoverState";

const PROGRESS_STATUS_VALUES: ReadonlyArray<ProgressStatus> = [
  "not_started",
  "in_progress",
  "blocked",
  "completed",
];

const NO_INITIATIVE_VALUE = "__none__";

interface DraftCheckpoint {
  readonly key: string;
  readonly label: string;
  readonly points: number;
}

export interface ThreadProgressCandidateThread {
  readonly id: ThreadId;
  readonly title: string;
}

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

interface EditDetailsBaseline {
  readonly pointsCompleted: number;
  readonly pointsTotal: number;
  readonly scoreLabel: string;
  readonly status: ProgressStatus;
  readonly startDate: string;
  readonly targetDate: string;
}

function defaultSetupDateRange(
  rollup: ThreadProgressRollup | null,
  todayIso: IsoCalendarDate,
): { readonly startDate: IsoCalendarDate; readonly targetDate: IsoCalendarDate } {
  const existingStart = rollup?.startDate ?? null;
  const existingTarget = rollup?.targetDate ?? null;
  if (existingStart !== null && existingTarget !== null) {
    return { startDate: existingStart, targetDate: existingTarget };
  }
  if (existingStart !== null) {
    return { startDate: existingStart, targetDate: addCalendarDays(existingStart, 14) };
  }
  if (existingTarget !== null) {
    return {
      startDate: todayIso <= existingTarget ? todayIso : existingTarget,
      targetDate: existingTarget,
    };
  }
  return { startDate: todayIso, targetDate: addCalendarDays(todayIso, 14) };
}

export function ThreadProgressHeaderView(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly roadmapSupported: boolean;
  readonly canOperate: boolean;
  readonly rollup: ThreadProgressRollup | null;
  readonly todayIso?: IsoCalendarDate | undefined;
  readonly threadProgressById?: ReadonlyMap<ThreadId, ThreadProgressRollup> | undefined;
  readonly initiatives: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly allInitiatives: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly envThreads: ReadonlyArray<ThreadProgressCandidateThread>;
  readonly threadTitleById: ReadonlyMap<ThreadId, string>;
  readonly threadDependencyGraph: ReadonlyMap<ThreadId, ReadonlyArray<ThreadId>>;
  readonly onOpenThread: (threadId: ThreadId) => void;
  readonly onOpenRoadmap: () => void;
  readonly onUpdateThreadProgress: (input: RoadmapUpdateThreadProgressInput) => Promise<boolean>;
  readonly onAddCheckpoint: (input: RoadmapAddCheckpointInput) => Promise<boolean>;
  readonly onToggleCheckpoint: (input: RoadmapToggleCheckpointInput) => Promise<boolean>;
  readonly onDeleteCheckpoint: (input: RoadmapDeleteCheckpointInput) => Promise<boolean>;
  readonly onSetInitiativeThreads: (input: RoadmapSetInitiativeThreadsInput) => Promise<boolean>;
}) {
  const gt = useGT();
  const externalRequest = useThreadProgressPopoverRequest();

  const [localOpen, setLocalOpen] = useState(false);
  const requestedForThisThread =
    externalRequest !== null &&
    externalRequest.threadRef.environmentId === props.environmentId &&
    externalRequest.threadRef.threadId === props.threadId;
  const open = localOpen || requestedForThisThread;

  const setOpen = (next: boolean) => {
    setLocalOpen(next);
    if (!next && requestedForThisThread && externalRequest !== null) {
      threadProgressPopover.close(externalRequest);
    }
  };

  const todayIso = props.todayIso ?? getLocalTodayIsoDate();
  const initialSetupDates = defaultSetupDateRange(props.rollup, todayIso);
  const setupSeedKey = `${props.environmentId}:${props.threadId}:${open ? "open" : "closed"}`;
  const [setupKey, setSetupKey] = useState(setupSeedKey);
  const [setupPointsTotal, setSetupPointsTotal] = useState("8");
  const [setupScoreLabel, setSetupScoreLabel] = useState("");
  const [setupStartDate, setSetupStartDate] = useState<IsoCalendarDate>(
    initialSetupDates.startDate,
  );
  const [setupTargetDate, setSetupTargetDate] = useState<IsoCalendarDate>(
    initialSetupDates.targetDate,
  );
  const [setupInitiativeId, setSetupInitiativeId] = useState<string>(NO_INITIATIVE_VALUE);
  const [setupCheckpoints, setSetupCheckpoints] = useState<ReadonlyArray<DraftCheckpoint>>([]);
  const [setupCpLabel, setSetupCpLabel] = useState("");
  const [setupCpPoints, setSetupCpPoints] = useState("3");
  const [savingSetup, setSavingSetup] = useState(false);

  const [editingDetails, setEditingDetails] = useState(false);
  const [editBaseline, setEditBaseline] = useState<EditDetailsBaseline | null>(null);
  const [editPointsCompleted, setEditPointsCompleted] = useState("0");
  const [editPointsTotal, setEditPointsTotal] = useState("0");
  const [editScoreLabel, setEditScoreLabel] = useState("");
  const [editStatus, setEditStatus] = useState<ProgressStatus>("in_progress");
  const [editStartDate, setEditStartDate] = useState("");
  const [editTargetDate, setEditTargetDate] = useState("");
  const [savingDetails, setSavingDetails] = useState(false);
  const [stoppingTracking, setStoppingTracking] = useState(false);

  const [addingCheckpoint, setAddingCheckpoint] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newPoints, setNewPoints] = useState("2");
  const [busyCheckpointId, setBusyCheckpointId] = useState<ProgressCheckpointId | null>(null);
  const [savingCheckpoint, setSavingCheckpoint] = useState(false);

  const [addingDep, setAddingDep] = useState(false);
  const [depSearch, setDepSearch] = useState("");
  const [savingDep, setSavingDep] = useState(false);

  if (setupKey !== setupSeedKey) {
    setSetupKey(setupSeedKey);
    if (!open) {
      setEditingDetails(false);
      setEditBaseline(null);
      setAddingCheckpoint(false);
      setAddingDep(false);
      setDepSearch("");
    } else {
      const nextSetupDates = defaultSetupDateRange(props.rollup, todayIso);
      setSetupPointsTotal("8");
      setSetupScoreLabel("");
      setSetupStartDate(nextSetupDates.startDate);
      setSetupTargetDate(nextSetupDates.targetDate);
      setSetupInitiativeId(NO_INITIATIVE_VALUE);
      setSetupCheckpoints([]);
      setSetupCpLabel("");
      setSetupCpPoints("3");
    }
  }

  if (!props.roadmapSupported) return null;

  const { rollup, canOperate, initiatives, allInitiatives, envThreads } = props;
  const isTracked = rollup !== null && rollup.hasScore;
  if (!isTracked && !canOperate) return null;

  const setupDateInvalid =
    setupStartDate.length === 10 &&
    setupTargetDate.length === 10 &&
    setupStartDate > setupTargetDate;
  const parsedSetupPoints = Number(setupPointsTotal);
  const setupPointsInvalid = !Number.isFinite(parsedSetupPoints) || parsedSetupPoints < 0;

  const handleAddSetupCheckpoint = () => {
    const trimmed = setupCpLabel.trim();
    const pts = Number(setupCpPoints);
    if (trimmed.length === 0 || !Number.isFinite(pts) || pts < 0) return;
    const nextCheckpoints = [
      ...setupCheckpoints,
      { key: `${Date.now()}-${setupCheckpoints.length}`, label: trimmed, points: pts },
    ];
    setSetupCheckpoints(nextCheckpoints);
    const cpSum = nextCheckpoints.reduce((sum, cp) => sum + cp.points, 0);
    if (cpSum > parsedSetupPoints || setupCheckpoints.length === 0) {
      setSetupPointsTotal(String(cpSum));
    }
    setSetupCpLabel("");
    setSetupCpPoints("3");
  };

  const handleEnableTracking = async () => {
    if (setupDateInvalid || setupPointsInvalid || savingSetup) return;
    setSavingSetup(true);
    const trimmedUnit = setupScoreLabel.trim();
    const ok = await props.onUpdateThreadProgress({
      threadId: props.threadId,
      managed: true,
      pointsTotal: parsedSetupPoints,
      pointsCompleted: 0,
      scoreLabel: trimmedUnit.length > 0 ? trimmedUnit : null,
      status: "in_progress",
      startDate: setupStartDate.length === 10 ? setupStartDate : null,
      targetDate: setupTargetDate.length === 10 ? setupTargetDate : null,
      ...(setupCheckpoints.length > 0
        ? {
            checkpoints: setupCheckpoints.map((cp) => ({
              label: cp.label,
              points: cp.points,
              done: false,
            })),
          }
        : {}),
    });
    if (!ok) {
      setSavingSetup(false);
      toastManager.add({
        type: "error",
        title: gt`Could not enable progress tracking`,
      });
      return;
    }
    if (setupInitiativeId !== NO_INITIATIVE_VALUE) {
      const linked = await props.onSetInitiativeThreads({
        initiativeId: setupInitiativeId as RoadmapInitiativeId,
        addThreadIds: [props.threadId],
      });
      if (!linked) {
        toastManager.add({
          type: "error",
          title: gt`Progress enabled, but could not link initiative`,
        });
      }
    }
    setSavingSetup(false);
    if (requestedForThisThread && externalRequest !== null) {
      threadProgressPopover.close(externalRequest);
    }
    setLocalOpen(true);
  };

  if (!isTracked) {
    const selectedInitiativeLabel =
      setupInitiativeId === NO_INITIATIVE_VALUE
        ? gt`None`
        : (allInitiatives.find((item) => item.id === setupInitiativeId)?.title ?? gt`None`);

    return (
      <Popover key="setup" open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          side="bottom"
          label={<T>Track progress</T>}
          render={
            <PopoverTrigger
              render={
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  data-testid="thread-header-track-progress-button"
                  aria-label={gt`Track thread progress`}
                  className="shrink-0 [-webkit-app-region:no-drag]"
                />
              }
            />
          }
        >
          <TargetIcon className="size-3.5" />
        </SharedTooltipTrigger>
        <PopoverPopup align="end" width="lg" padding="default">
          <div className="flex flex-col gap-3.5" data-testid="thread-progress-setup-popover">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <TargetIcon aria-hidden className="size-4 text-muted-foreground" />
              <T>Track progress</T>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div className="flex flex-col gap-1">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="track-progress-points"
                >
                  <T>Total points</T>
                </label>
                <Input
                  id="track-progress-points"
                  size="compact"
                  type="number"
                  min={0}
                  step={1}
                  aria-invalid={setupPointsInvalid || undefined}
                  value={setupPointsTotal}
                  onChange={(event) => setSetupPointsTotal(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="track-progress-unit"
                >
                  <T>Score unit</T>
                </label>
                <Input
                  id="track-progress-unit"
                  size="compact"
                  placeholder={gt`pts`}
                  value={setupScoreLabel}
                  onChange={(event) => setSetupScoreLabel(event.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div className="flex flex-col gap-1">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="track-progress-start"
                >
                  <T>Start date</T>
                </label>
                <Input
                  id="track-progress-start"
                  size="compact"
                  type="date"
                  aria-invalid={setupDateInvalid || undefined}
                  value={setupStartDate}
                  onChange={(event) => setSetupStartDate(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="track-progress-target"
                >
                  <T>Target date</T>
                </label>
                <Input
                  id="track-progress-target"
                  size="compact"
                  type="date"
                  aria-invalid={setupDateInvalid || undefined}
                  value={setupTargetDate}
                  onChange={(event) => setSetupTargetDate(event.target.value)}
                />
              </div>
            </div>
            {setupDateInvalid ? (
              <span className="text-xs text-destructive">
                <T>Target date must be on or after the start date.</T>
              </span>
            ) : null}

            {allInitiatives.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  <T>Roadmap initiative</T>
                </span>
                <Select
                  value={setupInitiativeId}
                  onValueChange={(next) => {
                    if (next !== null) setSetupInitiativeId(next);
                  }}
                >
                  <SelectTrigger size="compact" aria-label={gt`Roadmap initiative`}>
                    <SelectValue>{selectedInitiativeLabel}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value={NO_INITIATIVE_VALUE}>
                      <T>None</T>
                    </SelectItem>
                    {allInitiatives.map((initiative) => (
                      <SelectItem key={initiative.id} value={initiative.id}>
                        {initiative.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
              <span className="text-xs font-medium text-muted-foreground">
                <T>Initial checkpoints</T>
              </span>
              {setupCheckpoints.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {setupCheckpoints.map((cp) => (
                    <div
                      key={cp.key}
                      className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2 py-1 text-xs"
                    >
                      <span className="min-w-0 truncate">{cp.label}</span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        <span className="text-muted-foreground tabular-nums">
                          {formatScoreNumber(cp.points)} {formatScoreUnit(setupScoreLabel)}
                        </span>
                        <Button
                          size="icon-micro"
                          variant="ghost-muted"
                          aria-label={gt`Remove checkpoint ${{ label: cp.label }}`}
                          onClick={() =>
                            setSetupCheckpoints((current) =>
                              current.filter((item) => item.key !== cp.key),
                            )
                          }
                        >
                          <XIcon />
                        </Button>
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <Input
                    size="compact"
                    placeholder={gt`Checkpoint label`}
                    value={setupCpLabel}
                    onChange={(event) => setSetupCpLabel(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleAddSetupCheckpoint();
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
                    value={setupCpPoints}
                    onChange={(event) => setSetupCpPoints(event.target.value)}
                  />
                </div>
                <Button
                  size="icon-xs"
                  variant="outline"
                  aria-label={gt`Add initial checkpoint`}
                  disabled={setupCpLabel.trim().length === 0}
                  onClick={handleAddSetupCheckpoint}
                >
                  <PlusIcon />
                </Button>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-2.5">
              <Button size="compact" variant="outline" onClick={() => setOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                data-testid="thread-progress-enable-button"
                size="compact"
                disabled={savingSetup || setupDateInvalid || setupPointsInvalid}
                onClick={() => void handleEnableTracking()}
              >
                <T>Start tracking</T>
              </Button>
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    );
  }

  const unit = formatScoreUnit(rollup.scoreLabel);
  const completedText = formatScoreNumber(rollup.pointsCompleted);
  const totalText = formatScoreNumber(rollup.pointsTotal);
  const fillClass = barFillClassName(rollup.status, rollup.percent);
  const effectiveSlip = computeLocalThreadSlip({
    rollup,
    threadProgressById: props.threadProgressById,
    todayIso,
  });
  const blockingDepIdSet = new Set(effectiveSlip?.blockingPredecessorIds ?? []);

  const openInlineEditor = () => {
    const baseline: EditDetailsBaseline = {
      pointsCompleted: rollup.ownPointsCompleted,
      pointsTotal: rollup.ownPointsTotal,
      scoreLabel: rollup.scoreLabel ?? "",
      status: rollup.status,
      startDate: rollup.startDate ?? "",
      targetDate: rollup.targetDate ?? "",
    };
    setEditBaseline(baseline);
    setEditPointsCompleted(String(baseline.pointsCompleted));
    setEditPointsTotal(String(baseline.pointsTotal));
    setEditScoreLabel(baseline.scoreLabel);
    setEditStatus(baseline.status);
    setEditStartDate(baseline.startDate);
    setEditTargetDate(baseline.targetDate);
    setEditingDetails(true);
  };

  const parsedEditCompleted = Number(editPointsCompleted);
  const parsedEditTotal = Number(editPointsTotal);
  const editPointsInvalid =
    !Number.isFinite(parsedEditCompleted) ||
    !Number.isFinite(parsedEditTotal) ||
    parsedEditCompleted < 0 ||
    parsedEditTotal < 0 ||
    parsedEditCompleted > parsedEditTotal;
  const editDatesInvalid =
    editStartDate.length === 10 && editTargetDate.length === 10 && editStartDate > editTargetDate;

  const trimmedEditUnit = editScoreLabel.trim();
  const pointsChanged =
    editBaseline !== null &&
    (parsedEditCompleted !== editBaseline.pointsCompleted ||
      parsedEditTotal !== editBaseline.pointsTotal);
  const unitChanged = editBaseline !== null && trimmedEditUnit !== editBaseline.scoreLabel;
  const statusChanged = editBaseline !== null && editStatus !== editBaseline.status;
  const startDateChanged = editBaseline !== null && editStartDate !== editBaseline.startDate;
  const targetDateChanged = editBaseline !== null && editTargetDate !== editBaseline.targetDate;
  const editHasChanges =
    pointsChanged || unitChanged || statusChanged || startDateChanged || targetDateChanged;

  const handleSaveDetails = async () => {
    if (editPointsInvalid || editDatesInvalid || savingDetails) return;
    if (!editHasChanges) {
      setEditingDetails(false);
      setEditBaseline(null);
      return;
    }
    setSavingDetails(true);
    const payload: RoadmapUpdateThreadProgressInput = {
      threadId: props.threadId,
      ...(pointsChanged
        ? {
            pointsTotal: parsedEditTotal,
            pointsCompleted: parsedEditCompleted,
          }
        : {}),
      ...(unitChanged ? { scoreLabel: trimmedEditUnit.length > 0 ? trimmedEditUnit : null } : {}),
      ...(statusChanged ? { status: editStatus } : {}),
      ...(startDateChanged
        ? { startDate: editStartDate.length === 10 ? editStartDate : null }
        : {}),
      ...(targetDateChanged
        ? { targetDate: editTargetDate.length === 10 ? editTargetDate : null }
        : {}),
    };
    const ok = await props.onUpdateThreadProgress(payload);
    setSavingDetails(false);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update progress`,
      });
      return;
    }
    setEditingDetails(false);
    setEditBaseline(null);
  };

  const handleStopTracking = async () => {
    if (!canOperate || !rollup.managed || stoppingTracking) return;
    setStoppingTracking(true);
    const ok = await props.onUpdateThreadProgress({
      threadId: props.threadId,
      managed: false,
    });
    setStoppingTracking(false);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not stop progress tracking`,
      });
      return;
    }
    setEditingDetails(false);
    setEditBaseline(null);
    setOpen(false);
  };

  const handleToggleCheckpoint = async (checkpointId: ProgressCheckpointId, done: boolean) => {
    if (!canOperate || busyCheckpointId !== null) return;
    setBusyCheckpointId(checkpointId);
    const ok = await props.onToggleCheckpoint({
      threadId: props.threadId,
      checkpointId,
      done,
    });
    setBusyCheckpointId(null);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update checkpoint`,
      });
    }
  };

  const handleDeleteCheckpoint = async (checkpointId: ProgressCheckpointId) => {
    if (!canOperate || busyCheckpointId !== null) return;
    setBusyCheckpointId(checkpointId);
    const ok = await props.onDeleteCheckpoint({
      threadId: props.threadId,
      checkpointId,
    });
    setBusyCheckpointId(null);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not delete checkpoint`,
      });
    }
  };

  const handleAddCheckpoint = async () => {
    const trimmed = newLabel.trim();
    const parsedPoints = Number(newPoints);
    if (trimmed.length === 0 || !Number.isFinite(parsedPoints) || parsedPoints < 0) return;
    setSavingCheckpoint(true);
    const ok = await props.onAddCheckpoint({
      threadId: props.threadId,
      label: trimmed,
      points: parsedPoints,
      done: false,
    });
    setSavingCheckpoint(false);
    if (!ok) {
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

  const handleUpdateDependencies = async (nextDeps: ReadonlyArray<ThreadId>) => {
    if (!canOperate || savingDep) return;
    setSavingDep(true);
    const ok = await props.onUpdateThreadProgress({
      threadId: props.threadId,
      dependsOnThreadIds: [...nextDeps],
    });
    setSavingDep(false);
    if (!ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not update dependencies`,
      });
      return;
    }
    setAddingDep(false);
    setDepSearch("");
  };

  const currentDepSet = new Set(rollup.dependsOnThreadIds);
  const depQuery = depSearch.trim().toLowerCase();
  const candidateDepThreads = envThreads.filter((thread) => {
    if (thread.id === props.threadId || currentDepSet.has(thread.id)) return false;
    if (depQuery.length === 0) return true;
    return thread.title.toLowerCase().includes(depQuery);
  });

  return (
    <Popover key="tracked" open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="thread-header-progress-pill"
            aria-label={gt`Thread progress: ${{ completed: completedText }} of ${{ total: totalText }} ${{ unit }}, ${{ percent: rollup.percent }}%`}
            className={cn(
              "inline-flex h-6 shrink-0 cursor-pointer items-center gap-2 rounded-md border bg-muted/45 px-2 text-xs text-foreground transition-colors hover:bg-accent/70 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [-webkit-app-region:no-drag]",
              effectiveSlip !== null ? "border-warning/65" : "border-border/70",
            )}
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
        {effectiveSlip !== null ? (
          <span className="inline-flex items-center gap-0.5 text-warning-foreground tabular-nums whitespace-nowrap">
            <AlertTriangleIcon aria-hidden className="size-3 text-warning" />+
            {effectiveSlip.maxSlipDays}d
          </span>
        ) : null}
        <ChevronDownIcon aria-hidden className="size-3 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverPopup align="end" width="lg" padding="default">
        <div className="flex flex-col gap-3.5" data-testid="thread-progress-popover">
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
            <div className="flex items-center gap-1.5">
              {canOperate && !editingDetails ? (
                <SharedTooltipTrigger
                  side="top"
                  label={<T>Edit progress</T>}
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost-muted"
                      data-testid="thread-progress-edit-toggle"
                      aria-label={gt`Edit progress`}
                      onClick={openInlineEditor}
                    />
                  }
                >
                  <PencilIcon />
                </SharedTooltipTrigger>
              ) : null}
              <span className="text-lg font-semibold tabular-nums">{rollup.percent}%</span>
            </div>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-full bg-foreground/10">
            <div
              className={cn("h-full rounded-full", fillClass)}
              style={{ width: `${rollup.percent}%` }}
            />
          </div>

          {effectiveSlip !== null ? (
            <div className="flex flex-col gap-1 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs">
              <div className="flex items-center justify-between gap-2 font-medium text-warning-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangleIcon aria-hidden className="size-3.5 text-warning" />
                  <T>Schedule slip</T>
                </span>
                {effectiveSlip.causes.length > 1 ? (
                  <span className="tabular-nums">+{effectiveSlip.maxSlipDays}d</span>
                ) : null}
              </div>
              {effectiveSlip.causes.map((cause) => (
                <div
                  key={`${cause.predecessorId}:${cause.kind}`}
                  className="flex items-center justify-between gap-2 text-muted-foreground"
                >
                  <span className="min-w-0 truncate">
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
                  <span className="shrink-0 tabular-nums whitespace-nowrap">
                    +{cause.slipDays}d
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {editingDetails ? (
            <div
              data-testid="thread-progress-inline-editor"
              className="flex flex-col gap-2.5 border-t border-border/60 pt-3"
            >
              <div className="grid grid-cols-3 gap-2">
                <div className="flex flex-col gap-1">
                  <label
                    className="text-2xs font-medium text-muted-foreground"
                    htmlFor="edit-cp-done"
                  >
                    <T>Completed</T>
                  </label>
                  <Input
                    id="edit-cp-done"
                    size="compact"
                    type="number"
                    min={0}
                    step={1}
                    aria-invalid={editPointsInvalid || undefined}
                    value={editPointsCompleted}
                    onChange={(event) => setEditPointsCompleted(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label
                    className="text-2xs font-medium text-muted-foreground"
                    htmlFor="edit-cp-total"
                  >
                    <T>Total</T>
                  </label>
                  <Input
                    id="edit-cp-total"
                    size="compact"
                    type="number"
                    min={0}
                    step={1}
                    aria-invalid={editPointsInvalid || undefined}
                    value={editPointsTotal}
                    onChange={(event) => setEditPointsTotal(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label
                    className="text-2xs font-medium text-muted-foreground"
                    htmlFor="edit-cp-unit"
                  >
                    <T>Unit</T>
                  </label>
                  <Input
                    id="edit-cp-unit"
                    size="compact"
                    placeholder={gt`pts`}
                    value={editScoreLabel}
                    onChange={(event) => setEditScoreLabel(event.target.value)}
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-2xs font-medium text-muted-foreground">
                  <T>Status</T>
                </span>
                <Select
                  value={editStatus}
                  onValueChange={(next) => {
                    if (next !== null) setEditStatus(next);
                  }}
                >
                  <SelectTrigger size="compact" aria-label={gt`Progress status`}>
                    <SelectValue>{statusText(editStatus, gt)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {PROGRESS_STATUS_VALUES.map((candidate) => (
                      <SelectItem key={candidate} value={candidate}>
                        {statusText(candidate, gt)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1">
                  <label
                    className="text-2xs font-medium text-muted-foreground"
                    htmlFor="edit-cp-start"
                  >
                    <T>Start date</T>
                  </label>
                  <Input
                    id="edit-cp-start"
                    size="compact"
                    type="date"
                    aria-invalid={editDatesInvalid || undefined}
                    value={editStartDate}
                    onChange={(event) => setEditStartDate(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label
                    className="text-2xs font-medium text-muted-foreground"
                    htmlFor="edit-cp-target"
                  >
                    <T>Target date</T>
                  </label>
                  <Input
                    id="edit-cp-target"
                    size="compact"
                    type="date"
                    aria-invalid={editDatesInvalid || undefined}
                    value={editTargetDate}
                    onChange={(event) => setEditTargetDate(event.target.value)}
                  />
                </div>
              </div>
              {editPointsInvalid ? (
                <span className="text-xs text-destructive">
                  <T>Completed points cannot exceed total points.</T>
                </span>
              ) : null}
              {editDatesInvalid ? (
                <span className="text-xs text-destructive">
                  <T>Target date must be on or after the start date.</T>
                </span>
              ) : null}

              <div className="flex items-center justify-end gap-1.5">
                <Button size="compact" variant="ghost" onClick={() => setEditingDetails(false)}>
                  <T>Cancel</T>
                </Button>
                <Button
                  data-testid="thread-progress-edit-save"
                  size="compact"
                  disabled={savingDetails || editPointsInvalid || editDatesInvalid}
                  onClick={() => void handleSaveDetails()}
                >
                  <T>Save</T>
                </Button>
              </div>
            </div>
          ) : null}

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
                    <div
                      key={checkpoint.id}
                      className="group/cp flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-accent/50"
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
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
                      </label>
                      <span className="flex shrink-0 items-center gap-1">
                        <span className="text-muted-foreground tabular-nums whitespace-nowrap">
                          {formatScoreNumber(checkpoint.points)} {unit}
                        </span>
                        {canOperate ? (
                          <span className="opacity-0 transition-opacity group-hover/cp:opacity-100 group-focus-within/cp:opacity-100">
                            <Button
                              data-testid={`thread-checkpoint-delete-${checkpoint.id}`}
                              aria-label={gt`Delete checkpoint ${{ label: checkpoint.label }}`}
                              size="icon-micro"
                              variant="ghost-destructive"
                              disabled={busyCheckpointId === checkpoint.id}
                              onClick={() => void handleDeleteCheckpoint(checkpoint.id)}
                            >
                              <Trash2Icon />
                            </Button>
                          </span>
                        ) : null}
                      </span>
                    </div>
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

          {rollup.dependsOnThreadIds.length > 0 || (canOperate && envThreads.length > 1) ? (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Link2Icon aria-hidden className="size-3.5" />
                  <T>Depends on</T>
                </span>
                {canOperate && !addingDep ? (
                  <Button
                    data-testid="thread-progress-add-dep-button"
                    size="micro"
                    variant="ghost"
                    onClick={() => setAddingDep(true)}
                  >
                    <PlusIcon />
                    <T>Add</T>
                  </Button>
                ) : null}
              </div>

              {rollup.dependsOnThreadIds.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {rollup.dependsOnThreadIds.map((depId) => {
                    const depTitle = props.threadTitleById.get(depId) ?? depId;
                    const isBlocking = blockingDepIdSet.has(depId);
                    return (
                      <div
                        key={depId}
                        className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2 py-1 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            props.onOpenThread(depId);
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left hover:underline"
                        >
                          {isBlocking ? (
                            <AlertTriangleIcon
                              aria-hidden
                              className="size-3 shrink-0 text-warning"
                            />
                          ) : null}
                          <span className="truncate font-medium text-foreground">{depTitle}</span>
                        </button>
                        {canOperate ? (
                          <Button
                            size="icon-micro"
                            variant="ghost-muted"
                            disabled={savingDep}
                            aria-label={gt`Remove dependency ${{ title: depTitle }}`}
                            onClick={() =>
                              void handleUpdateDependencies(
                                rollup.dependsOnThreadIds.filter((id) => id !== depId),
                              )
                            }
                          >
                            <XIcon />
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {addingDep ? (
                <div className="flex flex-col gap-1.5">
                  <Input
                    size="compact"
                    placeholder={gt`Filter threads…`}
                    value={depSearch}
                    onChange={(event) => setDepSearch(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setAddingDep(false);
                        setDepSearch("");
                      }
                    }}
                  />
                  <div className="max-h-32 overflow-y-auto rounded-md border border-border/70 bg-muted/20 p-1">
                    {candidateDepThreads.length === 0 ? (
                      <div className="py-3 text-center text-xs text-muted-foreground">
                        <T>No matching threads</T>
                      </div>
                    ) : (
                      candidateDepThreads.map((candidate) => {
                        const wouldCycle =
                          findDependencyCycle(
                            props.threadId,
                            [...rollup.dependsOnThreadIds, candidate.id],
                            props.threadDependencyGraph,
                          ) !== null;
                        const btn = (
                          <button
                            type="button"
                            disabled={wouldCycle || savingDep}
                            onClick={() =>
                              void handleUpdateDependencies([
                                ...rollup.dependsOnThreadIds,
                                candidate.id,
                              ])
                            }
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1 text-left text-xs",
                              wouldCycle
                                ? "cursor-not-allowed opacity-45"
                                : "cursor-pointer hover:bg-accent/60",
                            )}
                          >
                            <span className="truncate text-foreground">{candidate.title}</span>
                          </button>
                        );
                        return wouldCycle ? (
                          <SharedTooltipTrigger
                            key={candidate.id}
                            side="top"
                            disabled={false}
                            label={<T>Would create a circular dependency</T>}
                            render={<div />}
                          >
                            {btn}
                          </SharedTooltipTrigger>
                        ) : (
                          <div key={candidate.id}>{btn}</div>
                        );
                      })
                    )}
                  </div>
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
                      props.onOpenRoadmap();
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

          {canOperate && rollup.managed ? (
            <div className="flex items-center justify-end border-t border-border/60 pt-2.5">
              <Button
                data-testid="thread-progress-stop-tracking"
                size="micro"
                variant="ghost-muted"
                disabled={stoppingTracking}
                onClick={() => void handleStopTracking()}
              >
                <T>Stop tracking</T>
              </Button>
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ThreadProgressHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const navigate = useNavigate();
  const roadmapSupported = useRoadmapSupported(props.environmentId);
  const rollup = useThreadProgressRollup({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const initiatives = useThreadInitiatives({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const { data: snapshot } = useRoadmapSnapshot(props.environmentId);
  const allThreads = useVisibleThreadShells(true);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const todayIso: IsoCalendarDate = useSyncExternalStore(
    subscribeLocalToday,
    getLocalTodayIsoDate,
    getLocalTodayIsoDate,
  );

  const updateThreadProgress = useOrchestrationCommand(roadmapEnvironment.updateThreadProgress, {
    reportFailure: false,
  });
  const addCheckpoint = useOrchestrationCommand(roadmapEnvironment.addCheckpoint, {
    reportFailure: false,
  });
  const toggleCheckpoint = useOrchestrationCommand(roadmapEnvironment.toggleCheckpoint, {
    reportFailure: false,
  });
  const deleteCheckpoint = useOrchestrationCommand(roadmapEnvironment.deleteCheckpoint, {
    reportFailure: false,
  });
  const setInitiativeThreads = useOrchestrationCommand(roadmapEnvironment.setInitiativeThreads, {
    reportFailure: false,
  });

  const envThreads: ReadonlyArray<ThreadProgressCandidateThread> = allThreads
    .filter((thread) => thread.environmentId === props.environmentId)
    .map((thread) => ({ id: thread.id, title: thread.title }));
  const threadTitleById = new Map<ThreadId, string>();
  for (const thread of envThreads) {
    threadTitleById.set(thread.id, thread.title);
  }
  for (const item of snapshot?.threadProgress ?? []) {
    if (!threadTitleById.has(item.threadId)) {
      threadTitleById.set(item.threadId, item.title);
    }
  }
  const threadDependencyGraph = new Map<ThreadId, ReadonlyArray<ThreadId>>();
  const threadProgressById = new Map<ThreadId, ThreadProgressRollup>();
  for (const item of snapshot?.threadProgress ?? []) {
    threadDependencyGraph.set(item.threadId, item.dependsOnThreadIds);
    threadProgressById.set(item.threadId, item);
  }

  return (
    <ThreadProgressHeaderView
      environmentId={props.environmentId}
      threadId={props.threadId}
      roadmapSupported={roadmapSupported}
      canOperate={canOperate}
      rollup={rollup}
      todayIso={todayIso}
      threadProgressById={threadProgressById}
      initiatives={initiatives}
      allInitiatives={snapshot?.initiatives ?? []}
      envThreads={envThreads}
      threadTitleById={threadTitleById}
      threadDependencyGraph={threadDependencyGraph}
      onOpenThread={props.onOpenThread}
      onOpenRoadmap={() => {
        void navigate({ to: "/roadmap" });
      }}
      onUpdateThreadProgress={async (input) => {
        const result = await updateThreadProgress({ environmentId: props.environmentId, input });
        return result._tag === "Success";
      }}
      onAddCheckpoint={async (input) => {
        const result = await addCheckpoint({ environmentId: props.environmentId, input });
        return result._tag === "Success";
      }}
      onToggleCheckpoint={async (input) => {
        const result = await toggleCheckpoint({ environmentId: props.environmentId, input });
        return result._tag === "Success";
      }}
      onDeleteCheckpoint={async (input) => {
        const result = await deleteCheckpoint({ environmentId: props.environmentId, input });
        return result._tag === "Success";
      }}
      onSetInitiativeThreads={async (input) => {
        const result = await setInitiativeThreads({ environmentId: props.environmentId, input });
        return result._tag === "Success";
      }}
    />
  );
}
