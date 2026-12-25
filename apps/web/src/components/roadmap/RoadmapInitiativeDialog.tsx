import {
  findDependencyCycle,
  formatScoreNumber,
  formatScoreUnit,
  type IsoCalendarDate,
  type RoadmapInitiativeId,
  type RoadmapInitiativeStatus,
  type RoadmapInitiativeSummary,
  type ThreadId,
  type ThreadProgressRollup,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { SearchIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { addCalendarDays, formatShortCalendarDate } from "./ganttMath";

export interface RoadmapSelectableThread {
  readonly id: ThreadId;
  readonly title: string;
  readonly parentThreadId: ThreadId | null;
  readonly projectName: string | null;
}

export interface RoadmapInitiativeFormValue {
  readonly id?: RoadmapInitiativeSummary["id"] | undefined;
  readonly title: string;
  readonly description: string | null;
  readonly startDate: IsoCalendarDate;
  readonly targetDate: IsoCalendarDate;
  readonly status: RoadmapInitiativeStatus;
  readonly scoreLabel: string | null;
  readonly registeredThreadIds: ReadonlyArray<ThreadId>;
  readonly dependsOnInitiativeIds: ReadonlyArray<RoadmapInitiativeId>;
}

const INITIATIVE_STATUS_VALUES: ReadonlyArray<RoadmapInitiativeStatus> = [
  "planned",
  "active",
  "at_risk",
  "completed",
  "paused",
];

function initiativeStatusLabel(
  status: RoadmapInitiativeStatus,
  gt: ReturnType<typeof useGT>,
): string {
  switch (status) {
    case "planned":
      return gt({ context: "roadmap initiative status" })`Planned`;
    case "active":
      return gt({ context: "roadmap initiative status" })`Active`;
    case "at_risk":
      return gt({ context: "roadmap initiative status" })`At risk`;
    case "completed":
      return gt({ context: "roadmap initiative status" })`Completed`;
    case "paused":
      return gt({ context: "roadmap initiative status" })`Paused`;
  }
}

export function RoadmapInitiativeDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialInitiative: RoadmapInitiativeSummary | null;
  readonly allInitiatives?: ReadonlyArray<RoadmapInitiativeSummary>;
  readonly todayIso: IsoCalendarDate;
  readonly threads: ReadonlyArray<RoadmapSelectableThread>;
  readonly progressByThreadId: ReadonlyMap<ThreadId, ThreadProgressRollup>;
  readonly saving: boolean;
  readonly onSubmit: (value: RoadmapInitiativeFormValue) => void;
}) {
  const gt = useGT();
  const seedKey = props.open ? (props.initialInitiative?.id ?? "__new__") : "__closed__";
  const [formKey, setFormKey] = useState(seedKey);
  const [title, setTitle] = useState(props.initialInitiative?.title ?? "");
  const [description, setDescription] = useState(props.initialInitiative?.description ?? "");
  const [startDate, setStartDate] = useState<IsoCalendarDate>(
    props.initialInitiative?.startDate ?? props.todayIso,
  );
  const [targetDate, setTargetDate] = useState<IsoCalendarDate>(
    props.initialInitiative?.targetDate ?? addCalendarDays(props.todayIso, 28),
  );
  const [status, setStatus] = useState<RoadmapInitiativeStatus>(
    props.initialInitiative?.status ?? "active",
  );
  const [scoreLabel, setScoreLabel] = useState(props.initialInitiative?.scoreLabel ?? "");
  const availableThreadIdSet = new Set(props.threads.map((thread) => thread.id));
  const initialSelectedIds = (props.initialInitiative?.registeredThreadIds ?? []).filter((id) =>
    availableThreadIdSet.has(id),
  );
  const [selectedThreadIds, setSelectedThreadIds] =
    useState<ReadonlyArray<ThreadId>>(initialSelectedIds);
  const otherInitiatives = (props.allInitiatives ?? []).filter(
    (item) => item.id !== props.initialInitiative?.id,
  );
  const availableDepIdSet = new Set(otherInitiatives.map((item) => item.id));
  const initialDependsOnIds = (props.initialInitiative?.dependsOnInitiativeIds ?? []).filter((id) =>
    availableDepIdSet.has(id),
  );
  const [selectedDependsOnIds, setSelectedDependsOnIds] =
    useState<ReadonlyArray<RoadmapInitiativeId>>(initialDependsOnIds);
  const [threadSearch, setThreadSearch] = useState("");
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);

  if (formKey !== seedKey) {
    setFormKey(seedKey);
    setTitle(props.initialInitiative?.title ?? "");
    setDescription(props.initialInitiative?.description ?? "");
    setStartDate(props.initialInitiative?.startDate ?? props.todayIso);
    setTargetDate(props.initialInitiative?.targetDate ?? addCalendarDays(props.todayIso, 28));
    setStatus(props.initialInitiative?.status ?? "active");
    setScoreLabel(props.initialInitiative?.scoreLabel ?? "");
    setSelectedThreadIds(initialSelectedIds);
    setSelectedDependsOnIds(initialDependsOnIds);
    setThreadSearch("");
    setAttemptedSubmit(false);
  }

  const trimmedTitle = title.trim();
  const titleInvalid = attemptedSubmit && trimmedTitle.length === 0;
  const dateRangeInvalid =
    startDate.length === 10 && targetDate.length === 10 && startDate > targetDate;
  const selectedSet = new Set(selectedThreadIds);
  const selectedDepSet = new Set(selectedDependsOnIds);
  const dependencyGraph = new Map<RoadmapInitiativeId, ReadonlyArray<RoadmapInitiativeId>>();
  for (const item of props.allInitiatives ?? []) {
    dependencyGraph.set(item.id, item.dependsOnInitiativeIds);
  }
  const query = threadSearch.trim().toLowerCase();

  const filteredThreads = props.threads.filter((thread) => {
    if (query.length === 0) return true;
    return (
      thread.title.toLowerCase().includes(query) ||
      (thread.projectName?.toLowerCase().includes(query) ?? false)
    );
  });

  const toggleThread = (threadId: ThreadId) => {
    setSelectedThreadIds((current) =>
      current.includes(threadId) ? current.filter((id) => id !== threadId) : [...current, threadId],
    );
  };

  const toggleDependency = (initiativeId: RoadmapInitiativeId) => {
    setSelectedDependsOnIds((current) =>
      current.includes(initiativeId)
        ? current.filter((id) => id !== initiativeId)
        : [...current, initiativeId],
    );
  };

  const handleSave = () => {
    setAttemptedSubmit(true);
    if (trimmedTitle.length === 0 || dateRangeInvalid) return;
    const trimmedDescription = description.trim();
    const trimmedUnit = scoreLabel.trim();
    props.onSubmit({
      ...(props.initialInitiative !== null ? { id: props.initialInitiative.id } : {}),
      title: trimmedTitle,
      description: trimmedDescription.length > 0 ? trimmedDescription : null,
      startDate,
      targetDate,
      status,
      scoreLabel: trimmedUnit.length > 0 ? trimmedUnit : null,
      registeredThreadIds: selectedThreadIds,
      dependsOnInitiativeIds: selectedDependsOnIds,
    });
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl" data-testid="roadmap-initiative-dialog">
        <DialogHeader>
          <DialogTitle>
            {props.initialInitiative === null ? (
              <T>New roadmap initiative</T>
            ) : (
              <T>Edit roadmap initiative</T>
            )}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-foreground" htmlFor="roadmap-init-title">
                <T>Initiative title</T>
              </label>
              <Input
                id="roadmap-init-title"
                autoFocus
                aria-invalid={titleInvalid || undefined}
                placeholder={gt`e.g. Q1 Checkout Rewrite`}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
              {titleInvalid ? (
                <span className="text-xs text-destructive">
                  <T>Title is required.</T>
                </span>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-medium text-foreground" htmlFor="roadmap-init-desc">
                <T>Description</T>
              </label>
              <Textarea
                id="roadmap-init-desc"
                rows={2}
                placeholder={gt`Outcome or scope summary`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-foreground" htmlFor="roadmap-init-start">
                  <T>Start date</T>
                </label>
                <Input
                  id="roadmap-init-start"
                  type="date"
                  aria-invalid={dateRangeInvalid || undefined}
                  value={startDate}
                  onChange={(event) => setStartDate(event.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="roadmap-init-target"
                >
                  <T>Target date</T>
                </label>
                <Input
                  id="roadmap-init-target"
                  type="date"
                  aria-invalid={dateRangeInvalid || undefined}
                  value={targetDate}
                  onChange={(event) => setTargetDate(event.target.value)}
                />
              </div>
            </div>
            {dateRangeInvalid ? (
              <span className="text-xs text-destructive">
                <T>Target date must be on or after the start date.</T>
              </span>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  <T>Status</T>
                </span>
                <Select
                  value={status}
                  onValueChange={(next) => {
                    if (next !== null) setStatus(next);
                  }}
                >
                  <SelectTrigger aria-label={gt`Initiative status`}>
                    <SelectValue>{initiativeStatusLabel(status, gt)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {INITIATIVE_STATUS_VALUES.map((candidate) => (
                      <SelectItem key={candidate} value={candidate}>
                        {initiativeStatusLabel(candidate, gt)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-medium text-foreground" htmlFor="roadmap-init-unit">
                  <T>Score unit</T>
                </label>
                <Input
                  id="roadmap-init-unit"
                  placeholder={gt`pts`}
                  value={scoreLabel}
                  onChange={(event) => setScoreLabel(event.target.value)}
                />
              </div>
            </div>

            <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  <T>Registered threads</T>
                </span>
                <Badge size="sm" variant="secondary">
                  <T>
                    <Var>{selectedThreadIds.length}</Var> selected
                  </T>
                </Badge>
              </div>
              <div className="relative">
                <Input
                  size="compact"
                  placeholder={gt`Filter threads…`}
                  value={threadSearch}
                  onChange={(event) => setThreadSearch(event.target.value)}
                />
              </div>
              <div className="max-h-52 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-1">
                {filteredThreads.length === 0 ? (
                  <div className="flex items-center justify-center gap-1.5 py-6 text-xs text-muted-foreground">
                    <SearchIcon aria-hidden className="size-3.5" />
                    <span>
                      <T>No matching threads</T>
                    </span>
                  </div>
                ) : (
                  filteredThreads.map((thread) => {
                    const checked = selectedSet.has(thread.id);
                    const rollup = props.progressByThreadId.get(thread.id);
                    return (
                      <button
                        key={thread.id}
                        type="button"
                        onClick={() => toggleThread(thread.id)}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/60",
                          checked && "bg-accent/40",
                        )}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <CheckboxMark checked={checked} />
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {thread.title}
                          </span>
                          {thread.projectName ? (
                            <span className="hidden shrink-0 truncate text-muted-foreground sm:inline">
                              {thread.projectName}
                            </span>
                          ) : null}
                        </span>
                        {rollup?.hasScore ? (
                          <span className="shrink-0 text-muted-foreground tabular-nums whitespace-nowrap">
                            {formatScoreNumber(rollup.pointsCompleted)}/
                            {formatScoreNumber(rollup.pointsTotal)}{" "}
                            {formatScoreUnit(rollup.scoreLabel)}
                          </span>
                        ) : null}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {otherInitiatives.length > 0 ? (
              <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Depends on initiatives</T>
                  </span>
                  <Badge size="sm" variant="secondary">
                    <T>
                      <Var>{selectedDependsOnIds.length}</Var> selected
                    </T>
                  </Badge>
                </div>
                <div className="max-h-36 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-1">
                  {otherInitiatives.map((candidate) => {
                    const checked = selectedDepSet.has(candidate.id);
                    const wouldCycle =
                      !checked &&
                      props.initialInitiative !== null &&
                      findDependencyCycle(
                        props.initialInitiative.id,
                        [...selectedDependsOnIds, candidate.id],
                        dependencyGraph,
                      ) !== null;
                    const rowButton = (
                      <button
                        type="button"
                        disabled={wouldCycle}
                        onClick={() => toggleDependency(candidate.id)}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                          wouldCycle
                            ? "cursor-not-allowed opacity-45"
                            : "cursor-pointer hover:bg-accent/60",
                          checked && "bg-accent/40",
                        )}
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <CheckboxMark checked={checked} />
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {candidate.title}
                          </span>
                        </span>
                        <span className="shrink-0 text-muted-foreground tabular-nums whitespace-nowrap">
                          {formatShortCalendarDate(candidate.startDate)} →{" "}
                          {formatShortCalendarDate(candidate.targetDate)}
                        </span>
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
                        {rowButton}
                      </SharedTooltipTrigger>
                    ) : (
                      <div key={candidate.id}>{rowButton}</div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            data-slot="dialog-action"
            disabled={props.saving || dateRangeInvalid}
            onClick={handleSave}
          >
            {props.initialInitiative === null ? <T>Create initiative</T> : <T>Save changes</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
