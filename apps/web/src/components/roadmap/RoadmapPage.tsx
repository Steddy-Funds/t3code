import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  formatScoreNumber,
  type IsoCalendarDate,
  type RoadmapInitiativeId,
  type RoadmapInitiativeSummary,
  type ThreadId,
  type ThreadProgressRollup,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CalendarRangeIcon, PlusIcon } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useProjects, useVisibleThreadShells } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  roadmapEnvironment,
  useRoadmapCapableEnvironments,
  useRoadmapSnapshot,
} from "../../state/roadmap";
import { useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { getLocalTodayIsoDate, msUntilNextLocalMidnight, type GanttZoomLevel } from "./ganttMath";
import { RoadmapGantt } from "./RoadmapGantt";
import {
  RoadmapInitiativeDialog,
  type RoadmapInitiativeFormValue,
  type RoadmapSelectableThread,
} from "./RoadmapInitiativeDialog";

function subscribeLocalToday(onStoreChange: () => void): () => void {
  let timerId: number | undefined;
  const scheduleNextMidnight = () => {
    timerId = window.setTimeout(() => {
      onStoreChange();
      scheduleNextMidnight();
    }, msUntilNextLocalMidnight());
  };
  const onFocusOrVisible = () => {
    onStoreChange();
  };
  scheduleNextMidnight();
  window.addEventListener("focus", onFocusOrVisible);
  document.addEventListener("visibilitychange", onFocusOrVisible);
  return () => {
    if (timerId !== undefined) window.clearTimeout(timerId);
    window.removeEventListener("focus", onFocusOrVisible);
    document.removeEventListener("visibilitychange", onFocusOrVisible);
  };
}

export function RoadmapPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const capableEnvironments = useRoadmapCapableEnvironments();

  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironmentId =
    selectedEnvId !== null && capableEnvironments.some((env) => env.environmentId === selectedEnvId)
      ? selectedEnvId
      : (capableEnvironments.find((env) => env.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        capableEnvironments[0]?.environmentId ??
        null);

  const { data: snapshot, loading } = useRoadmapSnapshot(activeEnvironmentId);
  const canOperate = useEnvironmentScope(activeEnvironmentId, AuthOrchestrationOperateScope);
  const upsertInitiative = useOrchestrationCommand(roadmapEnvironment.upsertInitiative, {
    reportFailure: false,
  });
  const deleteInitiative = useOrchestrationCommand(roadmapEnvironment.deleteInitiative, {
    reportFailure: false,
  });
  const updateThreadProgress = useOrchestrationCommand(roadmapEnvironment.updateThreadProgress, {
    reportFailure: false,
  });

  const allThreads = useVisibleThreadShells(true);
  const allProjects = useProjects();

  const [zoom, setZoom] = useState<GanttZoomLevel>("weeks");
  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<RoadmapInitiativeId>>(
    () => new Set(),
  );
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingInitiative, setEditingInitiative] = useState<RoadmapInitiativeSummary | null>(null);
  const [saving, setSaving] = useState(false);
  const todayIso: IsoCalendarDate = useSyncExternalStore(
    subscribeLocalToday,
    getLocalTodayIsoDate,
    getLocalTodayIsoDate,
  );
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const initiatives = snapshot?.initiatives ?? [];
  const summaryTotals = snapshot?.summaryTotals ?? [];
  const progressByThreadId = new Map<ThreadId, ThreadProgressRollup>();
  for (const rollup of snapshot?.threadProgress ?? []) {
    progressByThreadId.set(rollup.threadId, rollup);
  }

  const projectNameById = new Map(
    allProjects
      .filter((project) => project.environmentId === activeEnvironmentId)
      .map((project) => [project.id, project.title] as const),
  );

  const selectableThreads: Array<RoadmapSelectableThread> = allThreads
    .filter((thread) => thread.environmentId === activeEnvironmentId)
    .map((thread) => ({
      id: thread.id,
      title: thread.title,
      parentThreadId: thread.lineage.parentThreadId,
      projectName: projectNameById.get(thread.projectId) ?? null,
    }));

  const handleScrollToToday = () => {
    const scroller = scrollContainerRef.current;
    if (scroller === null) return;
    const todayOffset = Number(scroller.dataset.todayOffset ?? "0");
    if (!Number.isFinite(todayOffset)) return;
    const targetLeft = Math.max(0, todayOffset - Math.round((scroller.clientWidth - 320) * 0.35));
    scroller.scrollTo({ left: targetLeft, behavior: "smooth" });
  };

  const handleToggleCollapse = (initiativeId: RoadmapInitiativeId) => {
    setCollapsedIds((current) => {
      const next = new Set(current);
      if (next.has(initiativeId)) {
        next.delete(initiativeId);
      } else {
        next.add(initiativeId);
      }
      return next;
    });
  };

  const handleOpenThread = (threadId: ThreadId) => {
    if (activeEnvironmentId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(activeEnvironmentId, threadId)),
    });
  };

  const handleOpenCreate = () => {
    setEditingInitiative(null);
    setDialogOpen(true);
  };

  const handleOpenEdit = (initiative: RoadmapInitiativeSummary) => {
    setEditingInitiative(initiative);
    setDialogOpen(true);
  };

  const handleSubmitDialog = async (value: RoadmapInitiativeFormValue) => {
    if (activeEnvironmentId === null) return;
    setSaving(true);
    const result = await upsertInitiative({
      environmentId: activeEnvironmentId,
      input: {
        ...(value.id !== undefined ? { id: value.id } : {}),
        title: value.title,
        description: value.description,
        startDate: value.startDate,
        targetDate: value.targetDate,
        status: value.status,
        scoreLabel: value.scoreLabel,
        registeredThreadIds: [...value.registeredThreadIds],
        dependsOnInitiativeIds: [...value.dependsOnInitiativeIds],
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not save initiative`,
      });
      return;
    }
    setDialogOpen(false);
    setEditingInitiative(null);
  };

  const handleRescheduleInitiative = async (
    initiative: RoadmapInitiativeSummary,
    startDate: IsoCalendarDate,
    targetDate: IsoCalendarDate,
  ): Promise<boolean> => {
    if (activeEnvironmentId === null) return false;
    const result = await upsertInitiative({
      environmentId: activeEnvironmentId,
      input: {
        id: initiative.id,
        title: initiative.title,
        startDate,
        targetDate,
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not reschedule initiative`,
      });
      return false;
    }
    return true;
  };

  const handleRescheduleThread = async (
    threadId: ThreadId,
    startDate: IsoCalendarDate,
    targetDate: IsoCalendarDate,
  ): Promise<boolean> => {
    if (activeEnvironmentId === null) return false;
    const result = await updateThreadProgress({
      environmentId: activeEnvironmentId,
      input: {
        threadId,
        startDate,
        targetDate,
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not reschedule thread`,
      });
      return false;
    }
    return true;
  };

  const handleDeleteInitiative = async (initiative: RoadmapInitiativeSummary) => {
    if (activeEnvironmentId === null) return;
    const result = await deleteInitiative({
      environmentId: activeEnvironmentId,
      input: { initiativeId: initiative.id },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not delete initiative`,
      });
    }
  };

  const activeEnvLabel =
    capableEnvironments.find((env) => env.environmentId === activeEnvironmentId)?.label ?? "";

  return (
    <SidebarInset className="min-h-0 flex-1 overflow-hidden" {...workspaceAreaProps("roadmap", 1)}>
      <div className="flex h-full min-h-0 flex-col">
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between border-b border-border/60"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <WorkspaceBreadcrumb ariaLabel={gt`Roadmap breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <span className="inline-flex items-center gap-1.5">
                  <CalendarRangeIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                  <WorkspaceBreadcrumbText>
                    <T>Roadmap</T>
                  </WorkspaceBreadcrumbText>
                </span>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
            {summaryTotals.map((total) => (
              <Badge key={total.unit} size="sm" variant="secondary">
                <span className="tabular-nums">
                  {formatScoreNumber(total.pointsCompleted)} /{" "}
                  {formatScoreNumber(total.pointsTotal)} {total.unit} · {total.percent}%
                </span>
              </Badge>
            ))}
          </div>

          <div className="flex shrink-0 items-center gap-2 [-webkit-app-region:no-drag]">
            {capableEnvironments.length > 1 && activeEnvironmentId !== null ? (
              <Select
                value={activeEnvironmentId}
                onValueChange={(next) => {
                  if (next !== null) setSelectedEnvId(EnvironmentId.make(next));
                }}
              >
                <SelectTrigger size="compact" aria-label={gt`Environment`}>
                  <SelectValue>{activeEnvLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {capableEnvironments.map((environment) => (
                    <SelectItem key={environment.environmentId} value={environment.environmentId}>
                      {environment.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}

            <ToggleGroup
              aria-label={gt`Timeline zoom`}
              value={[zoom]}
              onValueChange={(values) => {
                const next = values[0];
                if (next === "days" || next === "weeks" || next === "months") {
                  setZoom(next);
                }
              }}
            >
              <Toggle value="days">
                <T>Days</T>
              </Toggle>
              <Toggle value="weeks">
                <T>Weeks</T>
              </Toggle>
              <Toggle value="months">
                <T>Months</T>
              </Toggle>
            </ToggleGroup>

            <Button size="compact" variant="outline" onClick={handleScrollToToday}>
              <T>Today</T>
            </Button>

            {canOperate && activeEnvironmentId !== null ? (
              <Button
                data-testid="roadmap-new-initiative-button"
                size="compact"
                onClick={handleOpenCreate}
              >
                <PlusIcon />
                <T>New initiative</T>
              </Button>
            ) : null}
          </div>
        </WorkspacePageHeader>

        {activeEnvironmentId === null ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
            <T>Connect to an environment to view roadmap timelines.</T>
          </div>
        ) : loading && snapshot === null ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
            <T>Loading roadmap…</T>
          </div>
        ) : initiatives.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
            <CalendarRangeIcon aria-hidden className="size-8 text-muted-foreground/60" />
            <div className="flex flex-col gap-1">
              <div className="text-sm font-medium text-foreground">
                <T>No roadmap initiatives yet</T>
              </div>
              <div className="max-w-sm text-xs text-muted-foreground">
                <T>
                  Group threads under a timeline initiative to roll up complexity scores and track
                  delivery milestones.
                </T>
              </div>
            </div>
            {canOperate ? (
              <Button size="sm" onClick={handleOpenCreate}>
                <PlusIcon />
                <T>Create initiative</T>
              </Button>
            ) : null}
          </div>
        ) : (
          <RoadmapGantt
            initiatives={initiatives}
            todayIso={todayIso}
            zoom={zoom}
            collapsedIds={collapsedIds}
            canOperate={canOperate}
            scrollContainerRef={scrollContainerRef}
            onToggleCollapse={handleToggleCollapse}
            onOpenThread={handleOpenThread}
            onEditInitiative={handleOpenEdit}
            onDeleteInitiative={(initiative) => void handleDeleteInitiative(initiative)}
            onRescheduleInitiative={handleRescheduleInitiative}
            onRescheduleThread={handleRescheduleThread}
          />
        )}

        <RoadmapInitiativeDialog
          open={dialogOpen}
          onOpenChange={(open) => {
            setDialogOpen(open);
            if (!open) setEditingInitiative(null);
          }}
          initialInitiative={editingInitiative}
          allInitiatives={initiatives}
          todayIso={todayIso}
          threads={selectableThreads}
          progressByThreadId={progressByThreadId}
          saving={saving}
          onSubmit={(value) => void handleSubmitDialog(value)}
        />
      </div>
    </SidebarInset>
  );
}
