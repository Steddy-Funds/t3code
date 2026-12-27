import { useGT } from "gt-react";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { plural, part as gtPart } from "gt-react";
import type {
  EditorId,
  EnvironmentId,
  ProjectId,
  ProjectScript,
  ResolvedKeybindingsConfig,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";

import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";

import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { type EnvMode, type EnvironmentOption, type WorkspaceChoice } from "../BranchToolbar.logic";
import { BranchToolbar } from "../BranchToolbar";
import type { DraftPlace } from "../BranchToolbarSandbox";
import type { DraftAccess } from "../compute/StartAccess";
import GitActionsControl from "../GitActionsControl";
import ProjectScriptsControl, { type ProjectScriptActionResult } from "../ProjectScriptsControl";
import { T } from "gt-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import type { ThreadWorkspaceControls } from "./useThreadWorkspaceControls";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { OpenInPicker } from "./OpenInPicker";
import { ThreadDetailsMachineLoad } from "./ThreadDetailsMachineLoad";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
import { ThreadSnoozesPanel } from "./ThreadSnoozesPanel";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { ThreadServersPanel } from "./ThreadServersPanel";
import { ThreadSitesPanel } from "./ThreadSitesPanel";
import { ThreadDetailsResources } from "./ThreadDetailsResources";
import { useOpenThreadSandboxed } from "../../state/compute";
import { ThreadDetailsSandbox } from "../compute/SandboxCard";
import { ThreadDetailsBudget } from "./ThreadDetailsBudget";
import { ThreadDetailsCost } from "./ThreadDetailsCost";
import {
  ThreadDetailsContext,
  ThreadDetailsUsage,
  type ThreadDetailsUsageInput,
} from "./ThreadDetailsUsage";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";
import type { TaskListPlan } from "../../session-logic";
import { ThreadDetailsItemsMenuItems } from "./ThreadDetailsItemsMenu";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  THREAD_DETAILS_ITEMS,
  type ThreadDetailsBlockId,
} from "./threadDetailsItems";
import { ThreadDetailsBlocks } from "./ThreadDetailsBlocks";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useClientSettings } from "../../hooks/useSettings";
import { useProject } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { filesystemEnvironment } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { ThreadDetailsThreadIssueRows } from "./ThreadDetailsIssueRows";
import { ThreadDetailsThreadPrRows } from "./ThreadDetailsPrRows";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { ImagesIcon, ScrollTextIcon, SlidersHorizontalIcon } from "lucide-react";
import { useRightPanelStore } from "../../rightPanelStore";
import { hasArtifacts } from "./artifacts/threadArtifacts.logic";
import { useArtifactsLabel } from "./artifacts/useArtifactsLabel";
import { useImageComments } from "./imageComments/ImageCommentsContext";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { effectiveThreadPriority, threadAutonomy, type ThreadAutonomy } from "@t3tools/contracts";
import {
  threadPriorityControlsShown,
  threadPriorityChoice,
  type ThreadPriorityChoice,
} from "@t3tools/client-runtime/state/loadPause";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

interface ThreadDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  workspaceControls?: ThreadWorkspaceControls | undefined;
  revealSandbox?: boolean;
  sandboxRef?: ComponentProps<typeof ThreadDetailsSandbox>["ref"];
  forceNewWorktree?: boolean;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projectId: ProjectId;
  worktreePath: string | null;
  isServerThread: boolean;
  draftId?: DraftId;
  composerDraftTarget: ComposerThreadTarget;
  activeProjectName: string | undefined;
  activeProjectScripts: ReadonlyArray<ProjectScript> | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  showOpenInPicker: boolean;
  openInShortcutEnabled: boolean;
  gitCwd: string | null;
  workspaceMutationId: string | null;
  isGitRepo: boolean;
  /** False when no worktree can come from this folder, so it offers no workspace modes. */
  offersWorkspaceModes: boolean;
  envLocked: boolean;
  machineLocked?: boolean;
  availableEnvironments: readonly EnvironmentOption[];
  autoEnvironmentLabel?: string | undefined;
  onAutoEnvironment?: (() => void) | undefined;
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  onEnvModeChange: (mode: WorkspaceChoice) => void;
  envMode: EnvMode;
  draftPlace: DraftPlace | undefined;
  draftAccess: DraftAccess | undefined;
  activeThreadBranchOverride?: string | null;
  onActiveThreadBranchOverrideChange?: (branch: string | null) => void;
  startFromOrigin: boolean;
  onStartFromOriginChange: (startFromOrigin: boolean) => void;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest: () => void;
  onOpenChanges?: () => void;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: ComponentProps<typeof ProjectScriptsControl>["onAddScript"];
  onUpdateProjectScript: ComponentProps<typeof ProjectScriptsControl>["onUpdateScript"];
  onDeleteProjectScript: (scriptId: string) => Promise<ProjectScriptActionResult>;
  usage: ThreadDetailsUsageInput;
  taskList: TaskListPlan | null;
}

const scratchWorkspaceRootAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string | null | undefined => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config == null ? undefined : (config.scratchWorkspaceRoot ?? null);
  }).pipe(Atom.withLabel(`web-scratch-workspace-root:${environmentId}`)),
);

export function ThreadDetailsPanel(props: ThreadDetailsPanelProps) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const t3File = useT3ProjectFileState(
    props.environmentId,
    props.activeProjectScripts && visible.scripts ? props.gitCwd : null,
  );
  const activeThreadRef = { environmentId: props.environmentId, threadId: props.threadId };
  const project = useProject(scopeProjectRef(props.environmentId, props.projectId));
  const scratchWorkspaceRoot = useAtomValue(scratchWorkspaceRootAtomFamily(props.environmentId));
  const tracksFolders = (project?.trackedFolders?.length ?? 0) > 0;
  // A worktree thread reaches tracked repositories only through its own task folder.
  const taskFolderQuery = useEnvironmentQuery(
    // Asked whatever the project tracks now: a thread keeps its task folder when that changes.
    props.isServerThread && props.worktreePath !== null
      ? filesystemEnvironment.taskFolder({
          environmentId: props.environmentId,
          input: { worktreePath: props.worktreePath },
        })
      : null,
  );
  const taskFolder = taskFolderQuery.data?.taskFolder ?? null;
  const sandboxed = useOpenThreadSandboxed(
    props.isServerThread ? scopeThreadRef(props.environmentId, props.threadId) : null,
  );
  // A task folder's plain project directory can sit inside someone else's repository.
  const folderIsRepo = props.isGitRepo && taskFolder?.projectIsWorktree !== false;
  // A No project thread's folder sits inside the shared scratch root, so it must never get git.
  // Until the config and project load, a No project thread looks like any other folder.
  // A sandboxed thread's changes are not in this machine's checkout, which is all git acts on here.
  const offersGit =
    !sandboxed &&
    props.gitCwd !== null &&
    scratchWorkspaceRoot !== undefined &&
    project !== null &&
    !isScratchProject(project, scratchWorkspaceRoot);
  const branchToolbarProps = {
    showGitControls: folderIsRepo,
    environmentId: props.environmentId,
    threadId: props.threadId,
    projectId: props.projectId,
    worktreePath: props.worktreePath,
    isServerThread: props.isServerThread,
    ...(props.draftId ? { draftId: props.draftId } : {}),
    onEnvModeChange: props.onEnvModeChange,
    startFromOrigin: props.startFromOrigin,
    onStartFromOriginChange: props.onStartFromOriginChange,
    envMode: props.envMode,
    draftPlace: props.draftPlace,
    draftAccess: props.draftAccess,
    ...(props.activeThreadBranchOverride !== undefined
      ? { activeThreadBranchOverride: props.activeThreadBranchOverride }
      : {}),
    ...(props.onActiveThreadBranchOverrideChange
      ? { onActiveThreadBranchOverrideChange: props.onActiveThreadBranchOverrideChange }
      : {}),
    envLocked: props.envLocked,
    machineLocked: props.machineLocked ?? props.envLocked,
    forceNewWorktree: props.forceNewWorktree ?? false,
    onComposerFocusRequest: props.onComposerFocusRequest,
    composerTarget: props.composerDraftTarget,
    ...(props.onCheckoutPullRequestRequest
      ? { onCheckoutPullRequestRequest: props.onCheckoutPullRequestRequest }
      : {}),
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      contentKey={`${props.workspaceControls?.pinned ?? false}:${order.join()}:${THREAD_DETAILS_ITEMS.filter(
        (item) => visible[item.id],
      )
        .map((item) => item.id)
        .join()}`}
      onContextMenu={(event) => {
        // Popups the card opens bubble here through React; they, fields, links, and selected text
        // keep their own menus.
        const target = event.target;
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        )
          return;
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => {
        // Section flags follow the rows that will render, so no empty section steals the divider rule.
        const controls = props.workspaceControls;
        const showWorkspace =
          density === "full" &&
          visible.workspace &&
          !sandboxed &&
          (!controls ||
            (!controls.pinned &&
              (!controls.hasBranch || (offersGit && folderIsRepo && visible.branch))));
        const show = {
          environment: !props.isServerThread && density === "full" && visible.environment,
          // A sandboxed thread works in neither a checkout nor a worktree here; its own block says where.
          workspace: showWorkspace,
          openIn: density !== "essential" && visible.openIn && props.showOpenInPicker,
          scripts: visible.scripts && props.activeProjectScripts !== undefined,
          branch: offersGit && folderIsRepo && visible.branch,
          // Without a branch selector, linked pull requests and issues still need somewhere to show.
          pullRequests: !(offersGit && folderIsRepo) && visible.branch,
          // A plain folder that tracks repositories is not asked to become one itself.
          git:
            offersGit &&
            props.activeProjectName !== undefined &&
            (folderIsRepo || (!tracksFolders && taskFolder === null)) &&
            (visible.gitActions || (visible.changes && folderIsRepo)),
          // Also for a project that tracks nothing: a thread can change a submodule.
          repositories: offersGit && density !== "essential" && visible.repositories,
        };
        const runContextProps = {
          layout: "panel",
          availableEnvironments: props.availableEnvironments,
          ...(props.onEnvironmentChange ? { onEnvironmentChange: props.onEnvironmentChange } : {}),
          autoEnvironmentLabel: props.autoEnvironmentLabel,
          onAutoEnvironment: props.onAutoEnvironment,
          ...branchToolbarProps,
          // Workspace modes follow the composer's rule, not this folder's own status.
          showGitControls: props.offersWorkspaceModes,
        } satisfies ComponentProps<typeof BranchToolbar>;
        // Rows about a started thread, dropped first when the card runs short of height.
        const threadRows = density === "full" && !props.draftId;
        const blocks: Record<ThreadDetailsBlockId, ReactNode> = {
          budget:
            visible.budget && !props.draftId ? (
              <ThreadDetailsBudget threadRef={activeThreadRef} showAgents={density === "full"} />
            ) : null,
          environment: show.environment ? (
            <BranchToolbar
              {...runContextProps}
              panelSection="machine"
              badgeWorkspaceMode={!show.workspace && !sandboxed}
            />
          ) : null,
          workspace: show.workspace ? (
            <BranchToolbar
              {...runContextProps}
              panelSection="workspace"
              controlRef={controls?.workspaceRef}
              controlHidden={controls !== undefined && !controls.inCard}
              machineRowHidden={!show.environment}
            />
          ) : null,
          openIn: show.openIn ? (
            <OpenInPicker
              openFavoriteEditorShortcutLabel={shortcutLabelForCommand(
                props.keybindings,
                "editor.openFavorite",
              )}
              environmentId={props.environmentId}
              availableEditors={props.availableEditors}
              openInCwd={props.gitCwd}
              enableShortcut={props.openInShortcutEnabled}
              displayMode="panel"
            />
          ) : null,
          scripts:
            show.scripts && props.activeProjectScripts ? (
              <ProjectScriptsControl
                environmentId={props.environmentId}
                displayMode="panel"
                scripts={props.activeProjectScripts}
                fileScripts={t3File.scripts}
                onActionsMenuOpen={t3File.refresh}
                preferredScriptId={props.preferredScriptId}
                onRunScript={props.onRunProjectScript}
                onAddScript={props.onAddProjectScript}
                onUpdateScript={props.onUpdateProjectScript}
                onDeleteScript={props.onDeleteProjectScript}
              />
            ) : null,
          branch:
            show.branch || show.pullRequests ? (
              <>
                {show.branch ? (
                  <BranchToolbar
                    layout="panel"
                    panelSection="branch"
                    {...branchToolbarProps}
                    ref={controls?.inCard ? controls.toolbarRef : undefined}
                    controlRef={controls?.branchRef}
                    controlHidden={controls !== undefined && !controls.inCard}
                    linksOnly={controls !== undefined && !showWorkspace}
                  />
                ) : null}
                {show.pullRequests ? (
                  <>
                    <ThreadDetailsThreadPrRows
                      threadRef={activeThreadRef}
                      project={project}
                      composerTarget={props.composerDraftTarget}
                    />
                    <ThreadDetailsThreadIssueRows threadRef={activeThreadRef} />
                  </>
                ) : null}
              </>
            ) : null,
          git:
            show.git && props.gitCwd ? (
              <GitActionsControl
                compact={density !== "full"}
                showActions={visible.gitActions}
                showChanges={visible.changes}
                gitCwd={props.gitCwd}
                name={props.activeProjectName ?? ""}
                workspaceMutationId={props.workspaceMutationId}
                activeThreadRef={activeThreadRef}
                {...(props.draftId ? { draftId: props.draftId } : {})}
                {...(props.onOpenChanges ? { onOpenChanges: props.onOpenChanges } : {})}
              />
            ) : null,
          repositories: show.repositories ? (
            <ThreadRepositorySections
              environmentId={props.environmentId}
              threadId={props.threadId}
              projectId={props.projectId}
              isServerThread={props.isServerThread}
              threadCwd={props.gitCwd}
              taskFolder={taskFolder}
              reachesTracked={props.worktreePath === null ? tracksFolders : taskFolder !== null}
              onTaskFolderChange={taskFolderQuery.refresh}
              explainsEmpty={!folderIsRepo}
              showActions={visible.gitActions}
            />
          ) : null,
          servers:
            density === "full" && !props.draftId && visible.servers ? (
              <ThreadServersPanel environmentId={props.environmentId} threadId={props.threadId} />
            ) : null,
          automations:
            density === "full" && !props.draftId && visible.automations ? (
              <ThreadAutomationsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
              />
            ) : null,
          relationships:
            density === "full" && !props.draftId && (visible.lineage || visible.sideChats) ? (
              <ThreadRelationshipsPanel
                environmentId={props.environmentId}
                threadId={props.threadId}
                showLineage={visible.lineage}
                showSideChats={visible.sideChats}
              />
            ) : null,
          tasks:
            visible.tasks && props.taskList ? (
              <ThreadDetailsTasks plan={props.taskList} compact={density !== "full"} />
            ) : null,
          usage: visible.usage ? (
            <ThreadDetailsUsage
              {...props.usage}
              environmentId={props.environmentId}
              cwd={props.gitCwd}
            />
          ) : null,
          context:
            visible.context && props.usage.contextWindow ? (
              <ThreadDetailsContext usage={props.usage.contextWindow} />
            ) : null,
          machineLoad: visible.machineLoad ? (
            <ThreadDetailsMachineLoad environmentId={props.environmentId} />
          ) : null,
          sandbox:
            props.isServerThread && ((threadRows && visible.sandbox) || props.revealSandbox) ? (
              <ThreadDetailsSandbox ref={props.sandboxRef} threadRef={activeThreadRef} />
            ) : null,
          artifacts:
            threadRows && visible.artifacts ? (
              <ThreadDetailsArtifacts threadRef={activeThreadRef} />
            ) : null,
          images: threadRows && visible.images ? <ThreadDetailsImages /> : null,
          sites: threadRows && visible.sites ? <ThreadSitesPanel {...activeThreadRef} /> : null,
          snoozes:
            threadRows && visible.snoozes ? <ThreadSnoozesPanel {...activeThreadRef} /> : null,
          resources:
            threadRows && visible.resources ? (
              <ThreadDetailsResources {...activeThreadRef} />
            ) : null,
          priority:
            threadRows && visible.priority ? <ThreadDetailsPriority {...activeThreadRef} /> : null,
          flags: threadRows && visible.flags ? <ThreadDetailsFlags {...activeThreadRef} /> : null,
          cost: visible.cost && !props.draftId ? <ThreadDetailsCost {...activeThreadRef} /> : null,
        };
        return (
          <>
            <div
              className={cn(
                "group/details-items [overflow-anchor:none]",
                controls && show.workspace && !controls.inCard && (show.branch ? "pb-16" : "pb-8"),
              )}
            >
              <ThreadDetailsBlocks order={order} blocks={blocks} density={density} />

              {/* Shown only when no section above has content, so an emptied card can be refilled. */}
              <div className="p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:hidden">
                <ThreadDetailsControl
                  size="xs"
                  variant="ghost"
                  part="row"
                  panel
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenuPosition({ x: rect.left, y: rect.bottom });
                  }}
                >
                  <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                  <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    <T>Choose what to show</T>
                  </span>
                </ThreadDetailsControl>
              </div>
            </div>

            <Menu
              open={menuPosition !== null}
              onOpenChange={(open) => !open && setMenuPosition(null)}
            >
              <MenuPopup
                anchor={
                  menuPosition
                    ? {
                        getBoundingClientRect: () =>
                          new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                      }
                    : undefined
                }
                align="start"
                side="bottom"
              >
                <ThreadDetailsItemsMenuItems />
              </MenuPopup>
            </Menu>
          </>
        );
      }}
    </ThreadDetailsCard>
  );
}

function ThreadDetailsArtifacts({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadArtifacts === true,
  );
  const query = useEnvironmentQuery(
    supported ? serverEnvironment.threadArtifacts({ environmentId, input: { threadId } }) : null,
  );
  const labelOf = useArtifactsLabel();
  const overview = query.data;
  if (overview === null || !hasArtifacts(overview)) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-artifacts-heading"
      title={gt`Artifacts`}
      showHeading={false}
    >
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="row"
        panel
        onClick={() => useRightPanelStore.getState().open(threadRef, "artifacts")}
      >
        <ScrollTextIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>{labelOf(overview)}</span>
      </ThreadDetailsControl>
    </ThreadDetailsSection>
  );
}

/** The thread's commented images, opening the Images panel. Hidden until one has a pin. */
function ThreadDetailsImages() {
  const gt = useGT();
  const comments = useImageComments();
  if (comments === null || comments.groups.length === 0) return null;
  const pins = comments.groups.reduce(
    (count, group) => count + group.sent.length + group.pending.length,
    0,
  );
  return (
    <ThreadDetailsSection
      headingId="thread-details-images-heading"
      title={gt`Images`}
      showHeading={false}
    >
      <ThreadDetailsControl
        size="xs"
        variant="ghost"
        part="row"
        panel
        onClick={() => useRightPanelStore.getState().open(comments.threadRef, "images")}
      >
        <ImagesIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
          {gt`Images · ${plural({ images: comments.groups.length }, { one: gtPart`${{ images: comments.groups.length }} image`, other: gtPart`${{ images: comments.groups.length }} images` })}, ${plural({ pins }, { one: gtPart`${{ pins }} pin`, other: gtPart`${{ pins }} pins` })}`}
        </span>
      </ThreadDetailsControl>
    </ThreadDetailsSection>
  );
}

/** Hidden unless the server pauses for load and the lane is on. */
function ThreadDetailsPriority(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const gt = useGT();

  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const thread = useQuietThreadShell(props);
  const setPriority = useOrchestrationCommand(threadEnvironment.setPriority, {
    reportFailure: false,
  });
  if (!thread || !threadPriorityControlsShown(config)) return null;
  const choice = threadPriorityChoice(thread.source);
  const current = effectiveThreadPriority(thread.source);
  const effective = current === "high" ? gt`High` : current === "low" ? gt`Low` : gt`Normal`;
  const change = async (priority: ThreadPriorityChoice) => {
    const result = await setPriority({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, priority },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not set priority`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
    }
  };
  return (
    <ThreadDetailsSection
      headingId="thread-details-priority-heading"
      title={gt`Priority`}
      showHeading={false}
    >
      <div className="flex min-h-6 items-center gap-2 px-2.5 text-xs font-medium text-muted-foreground">
        <span>{gt`Priority`}</span>
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            {choice === "default" ? gt`${{ effective }} (default)` : effective}
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup
              value={choice}
              onValueChange={(value: ThreadPriorityChoice) => {
                if (value !== choice) void change(value);
              }}
            >
              {config?.environment.capabilities.threadPriorityHigh === true && (
                <MenuRadioItem value="high">{gt`High`}</MenuRadioItem>
              )}
              <MenuRadioItem value="normal">{gt`Normal`}</MenuRadioItem>
              <MenuRadioItem value="low">{gt`Low`}</MenuRadioItem>
              <MenuRadioItem value="default">{gt`Default (low when backgrounded)`}</MenuRadioItem>
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </div>
    </ThreadDetailsSection>
  );
}

const AUTONOMY_LABELS: Record<ThreadAutonomy, string> = {
  on: "On",
  off: "Off",
  default: "Default",
};

function ThreadDetailsFlags(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  const shell = useQuietThreadShell(props);
  return shell ? (
    <ThreadDetailsAutonomy {...props} autonomy={threadAutonomy(shell.source)} />
  ) : (
    <ThreadDetailsFlagsFromProjection {...props} />
  );
}

/** Provider subagent children have no thread shell; their projection carries the tags. */
function ThreadDetailsFlagsFromProjection(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const thread = useQuietThreadProjection(props)?.projection.thread;
  return thread ? <ThreadDetailsAutonomy {...props} autonomy={threadAutonomy(thread)} /> : null;
}

function ThreadDetailsAutonomy(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  autonomy: ThreadAutonomy;
}) {
  const gt = useGT();

  const { autonomy } = props;
  const setAutonomy = useOrchestrationCommand(threadEnvironment.setAutonomy, {
    reportFailure: false,
  });
  const change = async (next: ThreadAutonomy) => {
    const result = await setAutonomy({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, autonomy: next },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not set autonomy`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
    }
  };
  return (
    <ThreadDetailsSection headingId="thread-details-flags-heading" title={gt`Flags`}>
      <div className="flex min-h-6 items-center gap-2 px-2.5 text-xs font-medium text-muted-foreground">
        <Tooltip>
          <TooltipTrigger render={<span />}>{gt`Autonomy`}</TooltipTrigger>
          <TooltipPopup side="top">
            {gt`On: the agent takes its own reversible defaults and logs them. Off: it asks first. Children inherit it.`}
          </TooltipPopup>
        </Tooltip>
        <Badge size="sm" variant="warning">
          {gt`Experimental`}
        </Badge>
        <Menu>
          <MenuTrigger render={<Button size="xs" variant="ghost" />}>
            {AUTONOMY_LABELS[autonomy]}
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup
              value={autonomy}
              onValueChange={(value: ThreadAutonomy) => {
                if (value !== autonomy) void change(value);
              }}
            >
              <MenuRadioItem value="on">{gt`On`}</MenuRadioItem>
              <MenuRadioItem value="off">{gt`Off`}</MenuRadioItem>
              <MenuRadioItem value="default">{gt`Default`}</MenuRadioItem>
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </div>
    </ThreadDetailsSection>
  );
}
