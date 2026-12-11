import { useAtomValue } from "@effect/atom-react";
import * as Dialog from "../../components/ui/Dialog";
import type { ThreadRowProviderInstance } from "./thread-provider-instance";
import {
  THREAD_LIST_V2_MONO_FONT as MONO_FONT,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_ROW_DIVIDERS,
  selectedThreadRowColors,
  getThreadListV2NewBranchMenuTitle,
  getThreadListV2RowAppearance,
} from "./thread-list-v2-row-appearance";
import { RowPressable } from "../../components/ui/RowPressable";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import { threadEnvironment, environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useScopeBurnRate, useTreeBurnRate } from "../../state/tokenBurnRates";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import type { ThreadMoveDestination } from "./threadOrder";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  threadPriorityChoice,
  type ThreadPriorityChoice,
} from "@t3tools/client-runtime/state/loadPause";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  resolveSidebarDetailsVisibility,
  showsAgentBadge,
  type PullRequestShelfFilter,
  type SidebarDetailsVisibility,
  type SnoozeChoice,
  type WorkingShelfSort,
} from "@t3tools/client-runtime/state/thread-shelves";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
} from "@t3tools/client-runtime/state/models";
import type { AgentTreeSummary } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_PIN_TAG,
  effectivePinClass,
  isBackgroundedThread,
  threadAutonomy,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type PinTagDefinition,
  type PinTagSlug,
  type ThreadAutonomy,
  type ThreadId,
} from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { memo, useCallback, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, Text as RNText, useWindowDimensions, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { projectIconColorClassNames } from "../../lib/projectIcon";
import { pinClassSymbol } from "./pinClassSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import {
  ProviderIcon,
  ProviderInstanceIcon,
  providerInstanceNameLabel,
} from "../../components/ProviderIcon";
import { useNowAfter } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../../state/session";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  pendingDraftBranchNeedsRefs,
  resolvePendingDraftBranch,
} from "../../state/pending-new-tasks-model";
import { useBranches } from "../../state/queries";
import { useNewTaskProjectDefaults } from "./use-new-task-project-defaults";
import {
  resolveThreadPrBadgeAction,
  type ThreadPrPresentation,
} from "../../state/thread-pr-presentation";
import { useThreadPr } from "../../state/use-thread-pr";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { canTurnThreadIntoProject, turnThreadIntoProject } from "./turnThreadIntoProject";
import { threadCanArchive } from "../home/threadArchive";
import { useCanShareWithGuest } from "./useCanShareWithGuest";
import {
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  threadHasUnseenCompletion,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2ProviderDrivers,
  resolveThreadListV2SwipeActions,
  layoutThreadListV2RowMenuActions,
  threadListV2RowAccessibilityLabel,
  type ThreadListV2Shelf,
  type ThreadListV2Status,
} from "./threadListV2";
import type { MessageResolver } from "../../i18n/messages";
import { QueuedMessageIcon } from "./queued-message-icon";
import {
  resolveThreadWait,
  type ThreadWaitReason,
} from "@t3tools/client-runtime/state/thread-relationships";
import { shouldRecedeThreadRow } from "./thread-row-emphasis";
import { ThreadSearchMatchExcerpt } from "./thread-search-match";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";

interface StatusLabel {
  // Null when the icon and timer carry the status on their own.
  readonly label: string | null;
  readonly icon: AppSymbolName;
  readonly className: string;
  readonly iconTintClassName: string;
}
const STATUS_LABEL_BY_STATUS: Partial<Record<ThreadListV2Status, StatusLabel>> = {
  approval: {
    label: msg("Approval", { $context: "thread status, waiting for approval" }),
    icon: "exclamationmark.shield",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    label: msg("Input", { $context: "thread status, waiting for user input" }),
    icon: "questionmark.bubble",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    label: msg("Request", { $context: "thread status, a guest request is waiting" }),
    icon: "person.crop.circle",
    className: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  working: {
    label: null,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  waiting: {
    label: null,
    icon: "circle.dashed.inset.filled",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  failed: {
    label: msg("Failed", { $context: "thread status" }),
    icon: "exclamationmark.circle",
    className: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    label: msg("Limited", { $context: "thread status, usage limit reached" }),
    icon: "exclamationmark.circle",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
};
const WAIT_LABEL_BY_REASON: Partial<Record<ThreadWaitReason, Omit<StatusLabel, "label">>> = {
  // Its agents are still working, so it reads as working rather than idle.
  agents: {
    icon: "person.2",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  pull_request: { ...STATUS_LABEL_BY_STATUS.waiting!, icon: PullRequestGlyph.pullRequest },
};

function waitingStatusLabel(
  thread: Parameters<typeof resolveThreadWait>[0],
  resolve: MessageResolver,
): StatusLabel {
  const wait = resolveThreadWait(thread, resolve);
  return {
    ...STATUS_LABEL_BY_STATUS.waiting!,
    ...WAIT_LABEL_BY_REASON[wait.reason],
    label: wait.label,
  };
}

const DONE_STATUS_LABEL: StatusLabel = {
  label: msg("Done", { $context: "thread status, turn finished" }),
  icon: "checkmark.circle",
  className: "text-adaptive-emerald-700-300",
  iconTintClassName: "accent-adaptive-emerald-700-300",
};

// DM Sans has no tabular figures, so a ticking timer in it reflows the row every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "700",
  fontVariant: ["tabular-nums"],
} as const;

function ThreadListV2Duration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly leadingSpace: boolean;
}) {
  const messages = useMessages();
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const nowMs = useVisibleSecondClock(Number.isFinite(startedAtMs));
  if (!Number.isFinite(startedAtMs)) return null;
  return (
    <>
      {props.leadingSpace ? " " : null}
      <RNText style={TABULAR_DURATION_STYLE}>
        {formatWorkingDurationLabel(
          toServerClock(props.environmentId, nowMs) - startedAtMs,
          messages,
        )}
      </RNText>
    </>
  );
}

const CARD_MENU_ACTIONS: MenuAction[] = [
  { id: "settle", title: msg("Settle", { $context: "verb, thread action" }), image: "checkmark" },
  {
    id: "delete",
    title: msg("Delete", { $context: "verb, thread action" }),
    image: "trash",
    attributes: { destructive: true },
  },
];

const SLIM_MENU_ACTIONS: MenuAction[] = [
  {
    id: "unsettle",
    title: msg("Un-settle", { $context: "verb, thread action" }),
    image: "arrow.uturn.backward",
  },
  {
    id: "delete",
    title: msg("Delete", { $context: "verb, thread action" }),
    image: "trash",
    attributes: { destructive: true },
  },
];

const SNOOZED_MENU_ACTIONS: MenuAction[] = [
  { id: "unsnooze", title: msg("Wake thread"), image: "clock" },
  {
    id: "delete",
    title: msg("Delete", { $context: "verb, thread action" }),
    image: "trash",
    attributes: { destructive: true },
  },
];

const LEGACY_MENU_ACTIONS: MenuAction[] = [
  {
    id: "archive",
    title: msg("Archive", { $context: "verb, thread action" }),
    image: "archivebox",
  },
  {
    id: "delete",
    title: msg("Delete", { $context: "verb, thread action" }),
    image: "trash",
    attributes: { destructive: true },
  },
];

function ThreadListV2Section(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
  readonly tone?: "default" | "snoozed";
  readonly accessory?: ReactNode;
  readonly disclosure?: {
    readonly expanded: boolean;
    readonly disabled?: boolean;
    readonly onToggle: () => void;
    readonly accessibilityLabel: string;
    readonly accessibilityHint: string;
  };
}) {
  const snoozed = props.tone === "snoozed";
  const sidebarPane = props.pane === "sidebar";
  const className = cn(
    "mb-1.5 mt-4 flex-row items-center gap-2.5",
    props.pane === "sidebar" ? "px-3" : "px-5",
  );
  const content = (
    <>
      <Text
        className={cn(
          "text-xs font-t3-medium",
          sidebarPane
            ? "text-drawer-foreground-muted"
            : snoozed
              ? "text-foreground-secondary"
              : "text-foreground-tertiary",
        )}
      >
        {props.label}
      </Text>
      <View
        className={cn(
          "h-px flex-1",
          snoozed ? "bg-primary/20" : sidebarPane ? "bg-drawer-border" : "bg-border",
        )}
      />
      {props.accessory}
      {props.disclosure ? (
        <SymbolView
          name="chevron.down"
          size={10}
          tintColorClassName={
            sidebarPane
              ? "accent-drawer-foreground-muted"
              : snoozed
                ? "accent-icon-muted"
                : "accent-foreground-muted"
          }
          type="monochrome"
          style={{ transform: [{ rotate: props.disclosure.expanded ? "180deg" : "0deg" }] }}
        />
      ) : null}
    </>
  );

  return props.disclosure ? (
    <Pressable
      accessibilityHint={props.disclosure.accessibilityHint}
      accessibilityLabel={props.disclosure.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{
        disabled: props.disclosure.disabled,
        expanded: props.disclosure.expanded,
      }}
      className={className}
      disabled={props.disclosure.disabled}
      onPress={props.disclosure.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {content}
    </Pressable>
  ) : (
    <View className={className}>{content}</View>
  );
}

const ThreadListV2SectionDivider = memo(function ThreadListV2SectionDivider(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  return <ThreadListV2Section {...props} />;
});

/** A day heading in the created-date view. */
export const ThreadListV2DayHeader = memo(function ThreadListV2DayHeader(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  const m = useMessages();
  return (
    <View accessibilityRole="header">
      <ThreadListV2Section label={m(props.label)} pane={props.pane} />
    </View>
  );
});

const TRIAGE_MENU_ACTION_IDS = new Set(["settle", "snooze", "unsettle", "unsnooze"]);

const SHELF_COPY: Record<
  ThreadListV2Shelf,
  {
    readonly label: string;
    readonly count: string;
    readonly collapse: string;
    readonly expand: string;
  }
> = {
  review: {
    label: msg("PR review", { $context: "thread list section" }),
    count: msg("{count, plural, one {{count} PR review thread} other {{count} PR review threads}}"),
    collapse: msg("Collapses the PR review threads."),
    expand: msg("Expands the PR review threads."),
  },
  working: {
    label: msg("Working", { $context: "thread list section" }),
    count: msg("{count, plural, one {{count} working thread} other {{count} working threads}}"),
    collapse: msg("Collapses the working threads."),
    expand: msg("Expands the working threads."),
  },
  snoozed: {
    label: msg("Snoozed", { $context: "thread list section" }),
    count: msg("{count, plural, one {{count} snoozed thread} other {{count} snoozed threads}}"),
    collapse: msg("Collapses the snoozed threads."),
    expand: msg("Expands the snoozed threads."),
  },
  backgrounded: {
    label: msg("Backgrounded", { $context: "thread list section" }),
    count: msg(
      "{count, plural, one {{count} backgrounded thread} other {{count} backgrounded threads}}",
    ),
    collapse: msg("Collapses the backgrounded threads."),
    expand: msg("Expands the backgrounded threads."),
  },
  settled: {
    label: msg("Settled", { $context: "thread list section" }),
    count: msg("{count, plural, one {{count} settled thread} other {{count} settled threads}}"),
    collapse: msg("Collapses the settled threads."),
    expand: msg("Expands the settled threads."),
  },
};

const REVIEW_FILTERS: ReadonlyArray<{
  readonly value: PullRequestShelfFilter;
  readonly label: string;
}> = [
  { value: "all", label: msg("All", { $context: "PR review shelf filter" }) },
  { value: "draft", label: msg("Draft", { $context: "PR review shelf filter" }) },
  { value: "open", label: msg("Open", { $context: "PR review shelf filter" }) },
];

const WORKING_SORTS: ReadonlyArray<{
  readonly value: WorkingShelfSort;
  readonly label: string;
}> = [
  { value: "recent", label: msg("Recent", { $context: "working shelf sort" }) },
  { value: "burn", label: msg("Burn rate", { $context: "working shelf sort" }) },
];

function WorkingShelfBurnRate(props: {
  readonly environmentId: EnvironmentId | null;
  readonly sidebarPane: boolean;
}) {
  const gt = useGT();
  const rate = useScopeBurnRate(props.environmentId);
  if (rate <= 0) return null;
  const formatted = formatTokens(rate);
  const label = `${formatted}/m`;
  return (
    <View
      accessible
      accessibilityLabel={gt("{rate} tokens per minute", { rate: formatted })}
      className="flex-row items-center gap-0.5"
    >
      <SymbolView
        name="flame"
        size={11}
        tintColorClassName="accent-warning-foreground"
        type="monochrome"
      />
      <Text
        className={cn(
          "text-xs font-t3-medium tabular-nums",
          props.sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {label}
      </Text>
    </View>
  );
}

function ShelfControlPill(props: {
  readonly label: string;
  readonly count?: number;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly sidebarPane: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-[28px] flex-row items-center gap-1 rounded-full px-2.5 py-1",
        props.selected ? "bg-primary/15" : props.sidebarPane ? "bg-drawer-border/50" : "bg-subtle",
      )}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
    >
      <Text
        className={cn(
          "text-xs font-t3-medium",
          props.selected
            ? "text-primary"
            : props.sidebarPane
              ? "text-drawer-foreground-muted"
              : "text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
      {props.count !== undefined ? (
        <Text
          className={cn(
            "text-xs tabular-nums",
            props.selected
              ? "text-primary/80"
              : props.sidebarPane
                ? "text-drawer-foreground-muted/75"
                : "text-foreground-tertiary",
          )}
        >
          {props.count}
        </Text>
      ) : null}
    </Pressable>
  );
}

export const ThreadListV2ShelfHeader = memo(function ThreadListV2ShelfHeader(props: {
  readonly shelf: ThreadListV2Shelf;
  readonly count: number;
  readonly disabled?: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly pane?: "screen" | "sidebar";
  readonly environmentId?: EnvironmentId | null;
  readonly filter?: PullRequestShelfFilter;
  readonly filterCounts?: Readonly<Record<PullRequestShelfFilter, number>>;
  readonly onFilterChange?: (filter: PullRequestShelfFilter) => void;
  readonly sort?: WorkingShelfSort;
  readonly onSortChange?: (sort: WorkingShelfSort) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = SHELF_COPY[props.shelf];
  const label = m(copy.label);
  const sidebarPane = props.pane === "sidebar";
  const pillContainerClassName = cn(
    "mb-1.5 flex-row flex-wrap items-center gap-1.5",
    sidebarPane ? "px-3" : "px-5",
  );
  return (
    <View>
      <ThreadListV2Section
        label={props.expanded ? label : gt("{label} ({count})", { label, count: props.count })}
        pane={props.pane}
        tone={props.shelf === "snoozed" ? "snoozed" : "default"}
        accessory={
          props.shelf === "working" ? (
            <WorkingShelfBurnRate
              environmentId={props.environmentId ?? null}
              sidebarPane={sidebarPane}
            />
          ) : undefined
        }
        disclosure={{
          expanded: props.expanded,
          disabled: props.disabled,
          onToggle: props.onToggle,
          accessibilityLabel: m(copy.count, { count: props.count }),
          accessibilityHint: m(props.expanded ? copy.collapse : copy.expand),
        }}
      />
      {props.shelf === "review" && props.expanded && props.onFilterChange ? (
        <View className={pillContainerClassName}>
          {REVIEW_FILTERS.map((entry) => (
            <ShelfControlPill
              key={entry.value}
              label={m(entry.label)}
              count={props.filterCounts?.[entry.value] ?? 0}
              selected={(props.filter ?? "all") === entry.value}
              disabled={props.disabled}
              sidebarPane={sidebarPane}
              onPress={() => props.onFilterChange?.(entry.value)}
            />
          ))}
        </View>
      ) : null}
      {props.shelf === "working" && props.expanded && props.count > 1 && props.onSortChange ? (
        <View className={pillContainerClassName}>
          {WORKING_SORTS.map((entry) => (
            <ShelfControlPill
              key={entry.value}
              label={m(entry.label)}
              selected={(props.sort ?? "recent") === entry.value}
              disabled={props.disabled}
              sidebarPane={sidebarPane}
              onPress={() => props.onSortChange?.(entry.value)}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
});

const DEFAULT_CARD_DETAILS: SidebarDetailsVisibility = resolveSidebarDetailsVisibility({
  sidebarDetailsItems: {},
});

function ThreadRowLiveMetaBadges(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly agents: AgentTreeSummary;
  readonly fullLineage: boolean;
  readonly selected: boolean;
  readonly mutedForegroundClassName: string;
  readonly mutedIconTintClassName: string;
  readonly onOpenAgents: () => void;
  readonly standalone?: boolean;
  readonly inset?: number;
}) {
  const gt = useGT();
  const ref = useMemo(
    () => scopeThreadRef(props.environmentId, props.threadId),
    [props.environmentId, props.threadId],
  );
  const burnRate = useTreeBurnRate(ref);
  const { agents } = props;
  const showBurn = agents.live > 0 && burnRate > 0;
  const showAgents = showsAgentBadge(agents, props.fullLineage);
  if (!showBurn && !showAgents) return null;

  const formattedBurn = showBurn ? formatTokens(burnRate) : null;
  // Lineage reads muted once every agent below the thread is idle.
  const agentsActive = !props.fullLineage || agents.descendantsLive > 0;
  const agentCountText = props.fullLineage ? `${agents.live}/${agents.size}` : String(agents.live);
  const agentLabel = props.fullLineage
    ? gt("{live} of {size} agents working", { live: agents.live, size: agents.size })
    : gt("{count, plural, one {{count} agent working} other {{count} agents working}}", {
        count: agents.live,
      });

  const content = (
    <>
      {formattedBurn ? (
        <View
          accessible
          accessibilityLabel={gt("{rate} tokens per minute", { rate: formattedBurn })}
          className="flex-row items-center gap-0.5"
        >
          <SymbolView
            name="flame"
            size={12}
            tintColorClassName={
              props.selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : "accent-warning-foreground"
            }
            type="monochrome"
          />
          <Text
            className={cn(
              "text-xs tabular-nums",
              props.selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : props.mutedForegroundClassName,
            )}
          >
            {`${formattedBurn}/m`}
          </Text>
        </View>
      ) : null}
      {showAgents ? (
        <Pressable
          // Padding cancelled by negative margin grows the touch target into
          // the row padding without moving the badge.
          className="-m-2.5 flex-row items-center gap-0.5 p-2.5"
          accessibilityRole="button"
          accessibilityLabel={agentLabel}
          accessibilityHint={gt("Shows this thread's agents")}
          onPress={props.onOpenAgents}
          // Handle long-press so opening the iOS row menu cannot also open the sheet on release.
          onLongPress={() => undefined}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView
            name="robot"
            size={12}
            tintColorClassName={
              props.selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : agentsActive
                  ? "accent-info-foreground"
                  : props.mutedIconTintClassName
            }
            type="monochrome"
          />
          <Text
            className={cn(
              "text-xs tabular-nums",
              props.selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : agentsActive
                  ? "text-info-foreground"
                  : props.mutedForegroundClassName,
            )}
          >
            {agentCountText}
          </Text>
        </Pressable>
      ) : null}
    </>
  );

  if (props.standalone) {
    return (
      <View
        className="mt-1 flex-row items-center justify-end gap-2"
        style={{ paddingLeft: props.inset ?? 0 }}
      >
        {content}
      </View>
    );
  }
  return content;
}

export const ThreadListV2ShowMoreRow = memo(function ThreadListV2ShowMoreRow(props: {
  readonly pane?: "screen" | "sidebar";
  /** Settled rows the shelf hides; ignored by the created-date view's row. */
  readonly hiddenCount: number;
  /** The created-date view's row, which reads threads created before the loaded range. */
  readonly older?: boolean;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed";
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const label =
    props.state === "loading"
      ? gt("Loading", { $context: "older threads are loading" })
      : props.state === "failed"
        ? gt("Could not load older threads. Retry")
        : props.older === true
          ? gt("Show older threads")
          : gt(
              "{count, plural, one {Show more ({count} settled hidden)} other {Show more ({count} settled hidden)}}",
              { count: props.hiddenCount },
            );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.state === undefined && props.older !== true
          ? gt(
              "{count, plural, one {Show {count} more settled threads} other {Show {count} more settled threads}}",
              {
                count: Math.min(props.hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT),
              },
            )
          : label
      }
      disabled={props.state === "loading"}
      onPress={props.onPress}
      className="mx-4 mt-2 items-center rounded-lg border border-dashed border-border py-2.5"
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={
          props.pane === "sidebar"
            ? "text-xs font-t3-medium text-drawer-foreground-muted"
            : "text-xs font-t3-medium text-foreground-muted"
        }
      >
        {label}
      </Text>
    </Pressable>
  );
});

const PENDING_TASK_MENU_ACTIONS: MenuAction[] = [
  {
    id: "delete",
    title: msg("Delete", { $context: "verb, thread action" }),
    image: "trash",
    attributes: { destructive: true },
  },
];

const DRAFT_TASK_MENU_ACTIONS: MenuAction[] = [
  {
    id: "delete",
    title: msg("Discard", { $context: "verb, thread action" }),
    image: "trash",
    attributes: { destructive: true },
  },
];

export const ThreadListV2PendingRow = memo(function ThreadListV2PendingRow(props: {
  readonly pendingTask: PendingNewTask;
  readonly selected?: boolean;
  readonly project: EnvironmentProject | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly pane?: "screen" | "sidebar";
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider?: boolean;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly fullSwipeWidth?: number;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
}) {
  const { pendingTask, onSelectPendingTask, onDeletePendingTask } = props;
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  const projectIconSize = titleTypography.fontSize * 1.25 * fontScale;
  const machineIconSize = metadataTypography.fontSize * fontScale;
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  const dormant = useSwipeRowDormant(props.activationKey);
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected ?? false;
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);
  const gt = useGT();
  const m = useMessages();
  const isDraft = pendingTask.kind === "draft";
  const deleteLabel = isDraft
    ? gt("Discard", { $context: "verb, thread action" })
    : gt("Delete", { $context: "verb, thread action" });
  const handleDelete = useCallback(
    () => onDeletePendingTask(pendingTask),
    [onDeletePendingTask, pendingTask],
  );
  const deleteAction = useMemo(
    () => ({
      accessibilityLabel: isDraft
        ? gt("Discard {title}", { title: pendingTask.title })
        : gt("Delete {title}", { title: pendingTask.title }),
      destructive: true,
      icon: "trash" as const,
      label: deleteLabel,
      onPress: handleDelete,
    }),
    [deleteLabel, gt, handleDelete, isDraft, pendingTask.title],
  );
  const projectCwd = props.project?.workspaceRoot || null;
  // Drafts only; the reads are shared per-project atoms, and queued rows skip them.
  const projectDefaults = useNewTaskProjectDefaults(isDraft ? props.project : null);
  const draftDefaults = {
    canChooseWorkspace: !projectDefaults.isScratch,
    defaultMode: projectDefaults.defaultWorkspaceMode,
    defaultModeSettled: projectDefaults.defaultWorkspaceModeSettled,
  };
  const draftBranchRefs = useBranches({
    environmentId: pendingTask.environmentId,
    cwd:
      isDraft && pendingDraftBranchNeedsRefs(pendingTask.draft, draftDefaults) ? projectCwd : null,
  });
  const branch = isDraft
    ? resolvePendingDraftBranch({
        draft: pendingTask.draft,
        defaults: draftDefaults,
        isGitRepo: draftBranchRefs.data?.isRepo ?? true,
        branches: draftBranchRefs.data?.refs ?? [],
        projectCwd,
      })
    : pendingTask.branch;

  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "delete") onDeletePendingTask(pendingTask);
    },
    [onDeletePendingTask, pendingTask],
  );

  const titleTextInset = props.project ? projectIconSize + 8 : 0;
  const rowContent = (
    <>
      <View className="flex-row items-start gap-2">
        {props.project ? (
          <View className="justify-center" style={{ height: titleLineHeight }}>
            <ProjectFavicon
              environmentId={pendingTask.environmentId}
              faviconPath={props.project.faviconPath}
              projectIcon={props.project.projectIcon}
              size={projectIconSize}
              projectTitle={props.project.title}
              workspaceRoot={props.project.workspaceRoot}
            />
          </View>
        ) : null}
        <Text
          className={cn(
            "flex-1 text-base font-t3-medium",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : rowAppearance.foregroundClassName,
          )}
          numberOfLines={2}
          onTextLayout={
            Platform.OS === "android"
              ? ({ nativeEvent }) => {
                  const firstLine = nativeEvent.lines[0];
                  if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
                    setTitleLineHeight(firstLine.height);
                  }
                }
              : undefined
          }
        >
          {pendingTask.title}
        </Text>
        {isDraft ? (
          <View className="flex-row items-center gap-1" style={{ minHeight: titleLineHeight }}>
            <SymbolView
              name="square.and.pencil"
              size={13}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.iconTintClassName
                  : "accent-adaptive-amber-700-300"
              }
              type="monochrome"
              weight="semibold"
            />
            <Text
              className={cn(
                "text-xs font-t3-bold",
                selected
                  ? selectedThreadRowColors.foregroundClassName
                  : "text-adaptive-amber-700-300",
              )}
            >
              <T>Draft</T>
            </Text>
          </View>
        ) : null}
      </View>
      {!isDraft ? (
        <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
          <Text
            className={cn(
              "text-xs",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : rowAppearance.tertiaryForegroundClassName,
            )}
          >
            <T>Sends on reconnect</T>
          </Text>
        </View>
      ) : null}
      {branch || props.environmentLabel ? (
        <View className="mt-1 flex-row items-center gap-1" style={{ paddingLeft: titleTextInset }}>
          {props.environmentLabel && props.environmentMachine ? (
            <EnvironmentMachineSymbol
              environmentId={pendingTask.environmentId}
              kind={props.environmentMachine}
              size={machineIconSize}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.mutedIconTintClassName
                  : rowAppearance.tertiaryIconTintClassName
              }
            />
          ) : null}
          <Text
            className={cn(
              "shrink text-xs text-foreground-muted",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : rowAppearance.mutedForegroundClassName,
            )}
            numberOfLines={1}
          >
            {branch ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.mutedForegroundClassName,
                )}
                style={{ fontFamily: MONO_FONT }}
              >
                {branch}
              </Text>
            ) : null}
            {branch && props.environmentLabel ? "  ·  " : null}
            {props.environmentLabel ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
              >
                {props.environmentLabel}
              </Text>
            ) : null}
          </Text>
        </View>
      ) : null}
    </>
  );

  return (
    <>
      {props.showPendingDivider ? (
        <ThreadListV2SectionDivider
          label={gt("Unsent", { $context: "section of tasks not yet sent" })}
          pane={props.pane}
        />
      ) : null}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={pendingTask.key}
        backgroundColor={rowAppearance.swipeBackgroundColor}
        containerStyle={rowAppearance.swipeContainerStyle}
        enableTrackpadSwipe
        fullSwipeAction="primary"
        fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
        listAnimatesLayout
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={deleteAction}
        secondaryAction={null}
        resetKey={pendingTask.key}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={pendingTask.title}
      >
        {() => (
          <Menu
            actions={(isDraft ? DRAFT_TASK_MENU_ACTIONS : PENDING_TASK_MENU_ACTIONS).map(
              (action) => ({
                ...action,
                title: m(action.title),
              }),
            )}
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress
          >
            <RowPressable
              accessibilityHint={
                isDraft
                  ? gt("Opens the draft in the new task composer. Swipe left to discard.")
                  : gt(
                      "Sends when the environment reconnects. Opens the task for editing. Swipe left to delete.",
                    )
              }
              accessibilityLabel={pendingTask.title}
              accessibilityRole="button"
              accessibilityState={{ selected: props.selected ?? false }}
              key={pendingTask.key}
              className={rowAppearance.className}
              interactionClassName={rowAppearance.interactionClassName}
              interactionOpacity={rowAppearance.interactionOpacity}
              onPress={() => onSelectPendingTask(pendingTask)}
              style={rowAppearance.cardStyle}
            >
              {sidebarPane ? (
                rowContent
              ) : (
                <View>
                  <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{rowContent}</View>
                  {THREAD_LIST_V2_ROW_DIVIDERS && props.showTrailingDivider !== false ? (
                    <View className="ml-5 h-px bg-border-subtle" />
                  ) : null}
                </View>
              )}
            </RowPressable>
          </Menu>
        )}
      </ThreadSwipeable>
    </>
  );
});

export const ThreadListV2Row = memo(function ThreadListV2Row(props: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly hasQueuedMessages?: boolean;
  readonly snoozed?: boolean;
  readonly backgrounded?: boolean;
  readonly backgroundedShelfEnabled?: boolean;
  readonly pinned?: boolean;
  readonly details?: SidebarDetailsVisibility;
  readonly wokeAt: string | null;
  readonly snoozeWakeLabelText?: string;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string;
  readonly project: EnvironmentProject | null;
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  readonly providerInstance: ThreadRowProviderInstance | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly pane?: "screen" | "sidebar";
  readonly showTrailingDivider?: boolean;
  readonly selected?: boolean;
  readonly fullSwipeWidth?: number;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSnoozeThread: (
    thread: EnvironmentThreadShell,
    snoozedUntil: string,
    choice?: SnoozeChoice,
  ) => void;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => void;
  /** Pin classes of the thread's node; absent where the node has none. */
  readonly pinTagOptions?: ReadonlyArray<PinTagDefinition>;
  readonly onPinThreadAs?: (thread: EnvironmentThreadShell, slug: PinTagSlug) => void;
  readonly onSetThreadAutoSettle: (thread: EnvironmentThreadShell, enabled: boolean) => void;
  readonly onSetThreadBackgrounded?: (
    thread: EnvironmentThreadShell,
    backgrounded: boolean,
  ) => void;
  readonly onSetThreadPriority?: (
    thread: EnvironmentThreadShell,
    priority: ThreadPriorityChoice,
  ) => void;
  readonly onSetThreadAutonomy?: (thread: EnvironmentThreadShell, autonomy: ThreadAutonomy) => void;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly loadPrioritySupported?: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly reorderSupported?: boolean;
  readonly onMoveThread?: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => void;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
}) {
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  const projectIconSize = titleTypography.fontSize * 1.25 * fontScale;
  const machineIconSize = metadataTypography.fontSize * fontScale;
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  const gt = useGT();
  const m = useMessages();
  const {
    thread,
    variant,
    onSelectThread,
    onOpenThreadPullRequests,
    onDeleteThread,
    onRenameThread,
    onRegenerateThreadTitle,
    onNewThreadOnBranch,
    onSettleThread,
    onSnoozeThread,
    onUnsnoozeThread,
    onUnsettleThread,
    onArchiveThread,
    onPinThread,
    onUnpinThread,
    onSetThreadAutoSettle,
    onSetThreadBackgrounded,
    onSetThreadPriority,
    onSetThreadAutonomy,
    onMoveThread,
  } = props;
  const snoozedRow = props.snoozed === true;
  const backgroundedRow = props.backgrounded === true;
  const pinnedRow = props.pinned === true;
  const details = props.details ?? DEFAULT_CARD_DETAILS;
  const dormant = useSwipeRowDormant(props.activationKey);

  const selectThread = () => onSelectThread(thread);
  const { providerDrivers, providerIconUrl } = useMemo(() => {
    const provider = props.providers?.find(
      (candidate) =>
        candidate.instanceId ===
        (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
    );
    return {
      providerDrivers: resolveThreadListV2ProviderDrivers(thread, props.providers),
      providerIconUrl: provider?.iconUrl,
    };
  }, [thread, props.providers]);

  const providerInstance = props.providerInstance;
  const providerNameLabel = providerInstance
    ? providerInstanceNameLabel({
        provider: providerInstance.driverKind,
        iconUrl: providerIconUrl,
        displayName: providerInstance.displayName,
        showBadge: providerInstance.showBadge,
      })
    : null;
  const pr = useThreadPr(thread);
  const prBadgeLabel = pr ? resolveThreadPrBadgeAction(pr, m).accessibilityLabel : null;
  const handleOpenPullRequests = useCallback(() => {
    if (pr) onOpenThreadPullRequests(thread, pr);
  }, [onOpenThreadPullRequests, pr, thread]);

  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);

  const rawStatus = resolveThreadListV2Status(thread);
  const status = resolveThreadListV2RowStatus(thread);
  const isUnread = !backgroundedRow && status === "ready" && threadHasUnseenCompletion(thread);
  const workingLabel = STATUS_LABEL_BY_STATUS[status];
  const showsWoke = !backgroundedRow && status === "ready" && props.wokeAt !== null;
  const waitingLabel = status === "waiting" ? waitingStatusLabel(thread, m) : undefined;
  const statusEntry =
    (status === "working" && workingLabel !== undefined && thread.goal?.status === "active"
      ? {
          ...workingLabel,
          label: msg("Goal", { $context: "thread status, working toward a goal" }),
        }
      : workingLabel) ?? (isUnread ? DONE_STATUS_LABEL : undefined);
  const statusLabel =
    waitingLabel ??
    (statusEntry && {
      ...statusEntry,
      label: statusEntry.label === null ? null : m(statusEntry.label),
    });
  const recede = shouldRecedeThreadRow({ status, selected });
  const pendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const isRegeneratingTitle = thread.titleRegeneration != null;
  // List items keep marked text so they stay the same objects across a language switch.
  const timeLabel = pendingSync ? gt("Waiting to sync") : props.timeLabel && m(props.timeLabel);
  const snoozeWakeLabelText =
    props.snoozeWakeLabelText === undefined ? undefined : m(props.snoozeWakeLabelText);
  const rowAccessibilityLabel = threadListV2RowAccessibilityLabel(
    {
      title: thread.title,
      variant,
      woke: showsWoke,
      // Working and waiting rows show only an icon and a duration, so name them for speech.
      statusLabel:
        statusLabel &&
        (statusLabel.label ??
          (status === "waiting"
            ? gt("Waiting", { $context: "thread status" })
            : gt("Working", { $context: "thread status" }))),
      timeLabel,
      snoozeWakeLabel: snoozedRow && !pendingSync ? snoozeWakeLabelText : undefined,
      providerNameLabel,
      hasQueuedMessages: props.hasQueuedMessages === true,
      regeneratingTitle: isRegeneratingTitle,
    },
    m,
  );

  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const handleAcknowledgeWoke = useCallback(() => {
    if (props.wokeAt === null) return;
    void visitThread({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, visitedAt: props.wokeAt },
    });
  }, [props.wokeAt, thread.environmentId, thread.id, visitThread]);
  const navigation = useNavigation();
  const threadRef = useMemo(
    () => scopeThreadRef(thread.environmentId, thread.id),
    [thread.environmentId, thread.id],
  );
  const agents = useAtomValue(environmentThreadShells.agentTreeSummaryAtom(threadRef));
  const hasAgentBadge = showsAgentBadge(agents, details.agentLineage);
  const handleOpenAgents = useCallback(() => {
    navigation.navigate("ThreadAgents", {
      environmentId: thread.environmentId,
      threadId: thread.id,
      view: details.agentLineage ? "lineage" : "active",
    });
  }, [details.agentLineage, navigation, thread.environmentId, thread.id]);
  // VoiceOver cannot focus buttons inside the accessible row.
  const rowAccessibilityActions = useMemo(
    () => [
      ...(hasAgentBadge ? [{ name: "openAgents", label: gt("Open agents") }] : []),
      ...(prBadgeLabel ? [{ name: "openPullRequests", label: prBadgeLabel }] : []),
      ...(showsWoke ? [{ name: "dismissWoke", label: gt("Dismiss Woke notification") }] : []),
    ],
    [gt, hasAgentBadge, prBadgeLabel, showsWoke],
  );

  const handleDelete = useCallback(() => onDeleteThread(thread), [onDeleteThread, thread]);
  const handleRename = useCallback(() => onRenameThread(thread), [onRenameThread, thread]);
  const canOperateThread = useEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope);
  // Until the host answers, only settle, snooze and their undo are offered: they can queue.
  const triageOnly =
    !useEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope) &&
    !canOperateThread;
  const canShareWithGuest = useCanShareWithGuest(thread.environmentId);
  const handleRegenerateTitle = useCallback(
    () => onRegenerateThreadTitle(thread),
    [onRegenerateThreadTitle, thread],
  );
  const handleSettle = useCallback(() => onSettleThread(thread), [onSettleThread, thread]);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  // Recycling changes identity without remounting; clear local UI directly because equality may skip the render closure.
  const rowIdentity = `${thread.environmentId}:${thread.id}`;
  const [boundIdentity, setBoundIdentity] = useState(rowIdentity);
  if (boundIdentity !== rowIdentity) {
    setBoundIdentity(rowIdentity);
    setCustomSnoozeOpen(false);
  }
  const handleSnooze = useCallback(
    (snoozedUntil: string, choice?: SnoozeChoice) => onSnoozeThread(thread, snoozedUntil, choice),
    [onSnoozeThread, thread],
  );
  const handleUnsnooze = useCallback(() => onUnsnoozeThread(thread), [onUnsnoozeThread, thread]);
  const handleUnsettle = useCallback(() => onUnsettleThread(thread), [onUnsettleThread, thread]);
  const handlePin = useCallback(() => onPinThread(thread), [onPinThread, thread]);
  const { onPinThreadAs, pinTagOptions } = props;
  const handlePinAs = useCallback(
    (slug: PinTagSlug) => onPinThreadAs?.(thread, slug),
    [onPinThreadAs, thread],
  );
  const pinClass =
    thread.pinnedAt == null
      ? null
      : effectivePinClass({ pinnedAt: thread.pinnedAt, tags: thread.source.tags }, pinTagOptions);
  const pinClassDefinition =
    pinClass === null || pinClass === DEFAULT_PIN_TAG
      ? undefined
      : pinTagOptions?.find((definition) => definition.slug === pinClass);
  const handleUnpin = useCallback(() => onUnpinThread(thread), [onUnpinThread, thread]);
  const handleSetAutoSettle = useCallback(
    (enabled: boolean) => onSetThreadAutoSettle(thread, enabled),
    [onSetThreadAutoSettle, thread],
  );
  const handleSetBackgrounded = useCallback(
    (backgrounded: boolean) => onSetThreadBackgrounded?.(thread, backgrounded),
    [onSetThreadBackgrounded, thread],
  );
  const handleSetPriority = useCallback(
    (priority: ThreadPriorityChoice) => onSetThreadPriority?.(thread, priority),
    [onSetThreadPriority, thread],
  );
  const handleSetAutonomy = useCallback(
    (autonomy: ThreadAutonomy) => onSetThreadAutonomy?.(thread, autonomy),
    [onSetThreadAutonomy, thread],
  );
  const handleMoveUp = useCallback(() => onMoveThread?.(thread, "up"), [onMoveThread, thread]);
  const handleMoveDown = useCallback(() => onMoveThread?.(thread, "down"), [onMoveThread, thread]);
  const handleArchive = useCallback(() => onArchiveThread(thread), [onArchiveThread, thread]);

  const canUnsettle = variant === "slim" && !backgroundedRow;
  // The gate's only time-dependent edge is the queued-turn grace window, so its
  // expiry is known without a clock: evaluate at the message's own timestamp.
  // A gate held by runtime status has no expiry, and no clock tick opens it.
  const snoozeGateExpiryMs = props.snoozeSupported
    ? resolveThreadListV2SnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  // The window is inclusive, so wake just past it.
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  const swipeActions = resolveThreadListV2SwipeActions({
    variant,
    settlementSupported: props.settlementSupported,
    snoozeSupported: props.snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
    backgrounded: backgroundedRow,
  });
  const snoozePresets = resolveThreadListV2SnoozePresets(
    {
      secondary: swipeActions.secondary,
      now: props.snoozePresetMinute || snoozeGateNow,
      presets: props.snoozePresets,
    },
    m,
  );
  const snoozePresetActions = useMemo<MenuAction[]>(
    () => [
      ...snoozePresets.map((preset) => ({
        id: `snooze:${preset.id}`,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
      { id: "snooze:custom", title: gt("Custom…", { $context: "custom snooze time" }) },
    ],
    [gt, snoozePresets],
  );
  const reorderMenuItems = useMemo<MenuAction[]>(
    () =>
      props.reorderSupported === true
        ? [
            { id: "arrange", title: gt("Arrange threads…"), image: "line.3.horizontal" },
            {
              id: "move-up",
              title: gt("Move up"),
              image: "arrow.up",
              attributes: { disabled: props.canMoveUp !== true },
            } satisfies MenuAction,
            {
              id: "move-down",
              title: gt("Move down"),
              image: "arrow.down",
              attributes: { disabled: props.canMoveDown !== true },
            } satisfies MenuAction,
          ]
        : [],
    [gt, props.canMoveDown, props.canMoveUp, props.reorderSupported],
  );
  const pinMenuItems = useMemo<MenuAction[]>(
    () =>
      props.pinningSupported
        ? [
            thread.pinnedAt != null
              ? {
                  id: "unpin",
                  title: gt("Unpin", { $context: "verb, thread action" }),
                  image: "pin.slash",
                }
              : { id: "pin", title: gt("Pin", { $context: "verb, thread action" }), image: "pin" },
            ...(onPinThreadAs !== undefined &&
            pinTagOptions !== undefined &&
            pinTagOptions.length > 1
              ? [
                  {
                    id: "pin-as",
                    title: gt("Pin as", { $context: "submenu: pin a thread into a class" }),
                    image: "tag",
                    subactions: pinTagOptions.map((definition) => ({
                      id: `pin-as:${definition.slug}`,
                      title: definition.label,
                      state: pinClass === definition.slug ? ("on" as const) : ("off" as const),
                    })),
                  } satisfies MenuAction,
                ]
              : []),
          ]
        : [],
    [gt, onPinThreadAs, pinClass, pinTagOptions, props.pinningSupported, thread.pinnedAt],
  );
  const autoSettleMenuItems = useMemo<MenuAction[]>(
    () =>
      props.autoSettleOptOutSupported
        ? [
            {
              id: "auto-settle",
              title: gt("Auto-settle behavior"),
              image: "timer",
              subactions: [
                {
                  id: "auto-settle:enabled",
                  title: gt("Follow settings"),
                  state: thread.autoSettleDisabledAt == null ? "on" : "off",
                },
                {
                  id: "auto-settle:disabled",
                  title: gt("Never", { $context: "never auto-settle this thread" }),
                  state: thread.autoSettleDisabledAt == null ? "off" : "on",
                },
              ],
            } satisfies MenuAction,
          ]
        : [],
    [gt, props.autoSettleOptOutSupported, thread.autoSettleDisabledAt],
  );
  const priorityMenuItems = useMemo<MenuAction[]>(() => {
    if (props.loadPrioritySupported !== true || !onSetThreadPriority) return [];
    const choice = threadPriorityChoice(thread.source);
    const effective = isBackgroundedThread(thread.source)
      ? gt("Low", { $context: "thread priority" })
      : gt("Normal", { $context: "thread priority" });
    return [
      {
        id: "priority",
        title: gt("Priority", { $context: "thread load priority submenu" }),
        image: "flag",
        subactions: [
          {
            id: "priority:default",
            title: gt("Default ({effective})", { effective }),
            state: choice === "default" ? "on" : "off",
          },
          {
            id: "priority:normal",
            title: gt("Normal", { $context: "thread priority" }),
            state: choice === "normal" ? "on" : "off",
          },
          {
            id: "priority:low",
            title: gt("Low", { $context: "thread priority" }),
            state: choice === "low" ? "on" : "off",
          },
        ],
      } satisfies MenuAction,
    ];
  }, [gt, onSetThreadPriority, props.loadPrioritySupported, thread.source]);
  const autonomyMenuItems = useMemo<MenuAction[]>(() => {
    if (!props.settlementSupported || !onSetThreadAutonomy) return [];
    const autonomy = threadAutonomy(thread.source);
    return [
      {
        id: "autonomy",
        title: gt("Autonomy", { $context: "thread autonomy submenu" }),
        image: "bolt.circle",
        subactions: [
          {
            id: "autonomy:default",
            title: gt("Inherit", { $context: "thread autonomy inherits parent or default" }),
            state: autonomy === "default" ? "on" : "off",
          },
          {
            id: "autonomy:on",
            title: gt("On", { $context: "thread autonomy enabled" }),
            state: autonomy === "on" ? "on" : "off",
          },
          {
            id: "autonomy:off",
            title: gt("Off", { $context: "thread autonomy disabled" }),
            state: autonomy === "off" ? "on" : "off",
          },
        ],
      } satisfies MenuAction,
    ];
  }, [gt, onSetThreadAutonomy, props.settlementSupported, thread.source]);
  const isBackgrounded = isBackgroundedThread(thread.source);
  const backgroundMenuItems = useMemo<MenuAction[]>(() => {
    if (props.backgroundedShelfEnabled !== true || !onSetThreadBackgrounded) return [];
    return [
      isBackgrounded
        ? {
            id: "foreground",
            title: gt("Return to inbox"),
            image: "tray.and.arrow.up",
          }
        : {
            id: "background",
            title: gt("Background", { $context: "verb, move thread to backgrounded section" }),
            image: "tray.and.arrow.down",
          },
    ];
  }, [gt, isBackgrounded, onSetThreadBackgrounded, props.backgroundedShelfEnabled]);
  const canTurnIntoProject = canTurnThreadIntoProject(thread);
  const titleMenuItems = useMemo<MenuAction[]>(
    () => [
      {
        id: "rename",
        title: gt("Rename", { $context: "verb, thread action" }),
        image: "square.and.pencil",
      },
      ...buildThreadTitleRegenerationMenuItems(
        {
          supported: props.titleRegenerationSupported,
          isRegenerating: isRegeneratingTitle,
        },
        m,
      ),
      ...(thread.latestRun?.completedAt != null && threadCanArchive(thread.runtime)
        ? [{ id: "mark-unread", title: gt("Mark unread"), image: "envelope.badge" }]
        : []),
      ...(canTurnIntoProject
        ? [
            {
              id: "turn-into-project",
              title: gt("Turn into project"),
              image: "folder.badge.plus",
              attributes: { disabled: !threadCanArchive(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
    ],
    [
      canTurnIntoProject,
      gt,
      m,
      props.titleRegenerationSupported,
      thread.latestRun,
      thread.runtime,
      isRegeneratingTitle,
    ],
  );
  const menuActions = useMemo<MenuAction[]>(() => {
    const nested = Platform.OS === "ios";
    const localized = (action: MenuAction): MenuAction => ({ ...action, title: m(action.title) });
    const direct: MenuAction[] = [
      ...(thread.branch
        ? [
            {
              id: "new-thread-on-branch",
              title: getThreadListV2NewBranchMenuTitle(thread.branch, m),
              image: "square.and.pencil",
            },
            {
              id: "copy-branch",
              title: gt("Copy branch"),
              image: "doc.on.doc",
            },
          ]
        : []),
      { id: "copy-thread", title: gt("Copy thread"), image: "text.bubble" },
      { id: "copy-thread-id", title: gt("Copy thread ID"), image: "doc.on.doc" },
      ...(canShareWithGuest
        ? [{ id: "share-guest", title: gt("Share with guest"), image: "person.badge.plus" }]
        : []),
      ...backgroundMenuItems,
    ];
    const secondaryShared = [
      ...titleMenuItems,
      ...autoSettleMenuItems,
      ...priorityMenuItems,
      ...autonomyMenuItems,
    ];
    if (backgroundedRow) {
      return layoutThreadListV2RowMenuActions(
        {
          nested,
          direct,
          reorder: [],
          pin: [],
          secondary: [
            ...(props.settlementSupported ? [localized(CARD_MENU_ACTIONS[0]!)] : []),
            ...secondaryShared,
            localized(LEGACY_MENU_ACTIONS[0]!),
            localized(CARD_MENU_ACTIONS[1]!),
          ],
        },
        m,
      );
    }
    if (snoozedRow) {
      return layoutThreadListV2RowMenuActions(
        {
          nested,
          direct: [...direct, localized(SNOOZED_MENU_ACTIONS[0]!)],
          reorder: [],
          pin: [],
          secondary: [
            ...secondaryShared,
            localized(LEGACY_MENU_ACTIONS[0]!),
            localized(SNOOZED_MENU_ACTIONS[1]!),
          ],
        },
        m,
      );
    }
    if (!props.settlementSupported) {
      return layoutThreadListV2RowMenuActions(
        {
          nested,
          direct: [...direct, localized(LEGACY_MENU_ACTIONS[0]!)],
          reorder: reorderMenuItems,
          pin: pinMenuItems,
          secondary: [...titleMenuItems, localized(LEGACY_MENU_ACTIONS[1]!)],
        },
        m,
      );
    }
    if (canUnsettle) {
      return layoutThreadListV2RowMenuActions(
        {
          nested,
          direct: [...direct, localized(SLIM_MENU_ACTIONS[0]!)],
          reorder: reorderMenuItems.filter(
            (action) => action.id !== "move-up" && action.id !== "move-down",
          ),
          pin: pinMenuItems,
          secondary: [
            ...secondaryShared,
            localized(LEGACY_MENU_ACTIONS[0]!),
            localized(SLIM_MENU_ACTIONS[1]!),
          ],
        },
        m,
      );
    }
    return layoutThreadListV2RowMenuActions(
      {
        nested,
        direct: [
          ...direct,
          localized(CARD_MENU_ACTIONS[0]!),
          ...(swipeActions.secondary === "snooze"
            ? [
                {
                  id: "snooze",
                  title: gt("Snooze", { $context: "verb, thread action" }),
                  image: "clock",
                  subactions: snoozePresetActions,
                },
              ]
            : []),
        ],
        reorder: reorderMenuItems,
        pin: pinMenuItems,
        secondary: [
          ...secondaryShared,
          localized(LEGACY_MENU_ACTIONS[0]!),
          localized(CARD_MENU_ACTIONS[1]!),
        ],
      },
      m,
    );
  }, [
    autoSettleMenuItems,
    autonomyMenuItems,
    backgroundMenuItems,
    backgroundedRow,
    canShareWithGuest,
    canUnsettle,
    pinMenuItems,
    priorityMenuItems,
    props.settlementSupported,
    reorderMenuItems,
    snoozePresetActions,
    snoozedRow,
    gt,
    m,
    swipeActions.secondary,
    thread.branch,
    titleMenuItems,
  ]);
  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "new-thread-on-branch") onNewThreadOnBranch(thread);
      if (nativeEvent.event === "copy-branch" && thread.branch) {
        copyTextWithHaptic(thread.branch, { target: "branch" });
      }
      if (nativeEvent.event === "background") handleSetBackgrounded(true);
      if (nativeEvent.event === "foreground") handleSetBackgrounded(false);
      if (nativeEvent.event === "priority:default") handleSetPriority("default");
      if (nativeEvent.event === "priority:normal") handleSetPriority("normal");
      if (nativeEvent.event === "priority:low") handleSetPriority("low");
      if (nativeEvent.event === "autonomy:default") handleSetAutonomy("default");
      if (nativeEvent.event === "autonomy:on") handleSetAutonomy("on");
      if (nativeEvent.event === "autonomy:off") handleSetAutonomy("off");
      if (nativeEvent.event === "settle") handleSettle();
      if (nativeEvent.event === "unsettle") handleUnsettle();
      if (nativeEvent.event === "unsnooze") handleUnsnooze();
      if (nativeEvent.event === "pin") handlePin();
      if (nativeEvent.event.startsWith("pin-as:")) {
        handlePinAs(nativeEvent.event.slice("pin-as:".length));
        return;
      }
      if (nativeEvent.event === "unpin") handleUnpin();
      if (nativeEvent.event === "auto-settle:enabled") handleSetAutoSettle(true);
      if (nativeEvent.event === "auto-settle:disabled") handleSetAutoSettle(false);
      if (nativeEvent.event === "arrange") appAtomRegistry.set(threadArrangementOpenAtom, true);
      if (nativeEvent.event === "move-up") handleMoveUp();
      if (nativeEvent.event === "move-down") handleMoveDown();
      if (nativeEvent.event === "archive") handleArchive();
      if (nativeEvent.event === "rename") handleRename();
      if (nativeEvent.event === "regenerate-title") handleRegenerateTitle();
      if (nativeEvent.event === "turn-into-project") void turnThreadIntoProject(thread);
      if (nativeEvent.event === "mark-unread") {
        void markThreadUnread({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        });
      }
      if (nativeEvent.event === "copy-thread") {
        const target = threadChipCopyTarget(
          { environmentId: thread.environmentId, threadId: thread.id },
          thread.title,
          undefined,
          m,
        );
        void copyThreadReference(target).then((didCopy) => {
          if (!didCopy) Dialog.alert(target.failureTitle, gt("Try copying this thread again."));
        });
      }
      if (nativeEvent.event === "copy-thread-id") {
        copyTextWithHaptic(thread.id, { target: "thread-id" });
      }
      if (nativeEvent.event === "share-guest") {
        navigation.navigate("ThreadGuestShare", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }
      if (nativeEvent.event === "delete") handleDelete();
      if (nativeEvent.event === "snooze:custom") {
        setCustomSnoozeOpen(true);
        return;
      }
      const snoozeSelection = resolveThreadListV2SnoozeMenuSelection({
        event: nativeEvent.event,
        displayedPresets: snoozePresets,
        now: new Date(),
        presets: props.snoozePresets,
      });
      if (snoozeSelection._tag === "selected") {
        handleSnooze(snoozeSelection.preset.snoozedUntil, {
          snoozedUntil: snoozeSelection.preset.snoozedUntil,
          label: snoozeSelection.preset.label,
        });
      } else if (snoozeSelection._tag === "expired") {
        Dialog.alert(
          gt("Could not snooze thread"),
          gt("That snooze time has passed. Choose another time."),
        );
      }
    },
    [
      gt,
      m,
      onNewThreadOnBranch,
      thread,
      navigation,
      handleArchive,
      handleDelete,
      handleRegenerateTitle,
      handleRename,
      handleMoveDown,
      handleMoveUp,
      handlePin,
      handlePinAs,
      handleSettle,
      handleSnooze,
      handleSetAutoSettle,
      handleSetBackgrounded,
      handleSetPriority,
      handleSetAutonomy,
      handleUnpin,
      handleUnsettle,
      handleUnsnooze,
      markThreadUnread,
      setCustomSnoozeOpen,
      snoozePresets,
      props.snoozePresets,
    ],
  );
  const primaryAction = useMemo(() => {
    if (swipeActions.primary === "archive") {
      return {
        accessibilityLabel: gt("Archive {title}", { title: thread.title }),
        icon: "archivebox" as const,
        label: gt("Archive", { $context: "verb, thread action" }),
        swipeHint: gt("Opens the thread. Swipe left to archive."),
        swipeSnoozeHint: gt("Opens the thread. Swipe left for archive and snooze actions."),
        onPress: handleArchive,
      };
    }
    if (swipeActions.primary === "foreground") {
      return {
        accessibilityLabel: gt("Return {title} to inbox", { title: thread.title }),
        icon: "tray.and.arrow.up" as const,
        label: gt("Return", { $context: "verb, return backgrounded thread to inbox" }),
        swipeHint: gt("Opens the thread. Swipe left to return to inbox."),
        swipeSnoozeHint: gt("Opens the thread. Swipe left to return to inbox."),
        onPress: () => handleSetBackgrounded(false),
      };
    }
    if (swipeActions.primary === "unsnooze") {
      return {
        accessibilityLabel: gt("Wake {title} now", { title: thread.title }),
        icon: "clock" as const,
        label: gt("Wake", { $context: "verb, thread action" }),
        swipeHint: gt("Opens the thread. Swipe left to wake."),
        swipeSnoozeHint: gt("Opens the thread. Swipe left for wake and snooze actions."),
        onPress: handleUnsnooze,
      };
    }
    return swipeActions.primary === "unsettle"
      ? {
          accessibilityLabel: gt("Un-settle {title}", { title: thread.title }),
          icon: "arrow.uturn.backward" as const,
          label: gt("Un-settle", { $context: "verb, thread action" }),
          swipeHint: gt("Opens the thread. Swipe left to un-settle."),
          swipeSnoozeHint: gt("Opens the thread. Swipe left for un-settle and snooze actions."),
          onPress: handleUnsettle,
        }
      : {
          accessibilityLabel: gt("Settle {title}", { title: thread.title }),
          icon: "checkmark" as const,
          label: gt("Settle", { $context: "verb, thread action" }),
          swipeHint: gt("Opens the thread. Swipe left to settle."),
          swipeSnoozeHint: gt("Opens the thread. Swipe left for settle and snooze actions."),
          onPress: handleSettle,
        };
  }, [
    gt,
    handleArchive,
    handleSetBackgrounded,
    handleSettle,
    handleUnsettle,
    handleUnsnooze,
    swipeActions.primary,
    thread.title,
  ]);
  const secondaryAction = useMemo(
    () =>
      swipeActions.secondary === "snooze"
        ? {
            accessibilityLabel: gt("Choose when to snooze {title}", { title: thread.title }),
            icon: "clock" as const,
            label: gt("Snooze", { $context: "verb, thread action" }),
            menu: {
              actions: snoozePresetActions,
              onPressAction: handleMenuAction,
              title: gt("Snooze until"),
            },
            onPress: () => undefined,
          }
        : null,
    [gt, handleMenuAction, snoozePresetActions, swipeActions.secondary, thread.title],
  );
  const canSwipe =
    canOperateThread || (triageOnly && TRIAGE_MENU_ACTION_IDS.has(swipeActions.primary));
  const swipeAccessibilityHint = !canSwipe
    ? gt("Opens the thread")
    : secondaryAction === null
      ? primaryAction.swipeHint
      : primaryAction.swipeSnoozeHint;

  const titleTextInset = props.project ? projectIconSize + 8 : 0;
  const hasErrorLine =
    (rawStatus === "failed" || rawStatus === "limited") && Boolean(thread.runtime?.lastError);
  const showMachineMeta = details.machine && props.environmentLabel !== null;
  const showBranchMeta = details.branch && Boolean(thread.branch);
  const showModelMeta = details.model && providerInstance !== null;
  const hasStaticMetaRow =
    hasErrorLine || showMachineMeta || showBranchMeta || pr !== null || showModelMeta;
  const cardContent = (
    <>
      <View className="flex-row items-start gap-2">
        {props.project ? (
          <View className="justify-center" style={{ height: titleLineHeight }}>
            <ProjectFavicon
              environmentId={thread.environmentId}
              faviconPath={props.project.faviconPath}
              projectIcon={props.project.projectIcon}
              size={projectIconSize}
              projectTitle={props.project.title}
              workspaceRoot={props.project.workspaceRoot}
            />
          </View>
        ) : null}
        <Text
          className={cn(
            "flex-1 text-base",
            !recede && "font-t3-medium",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : rowAppearance.foregroundClassName,
            isRegeneratingTitle && "opacity-55",
          )}
          numberOfLines={2}
          onTextLayout={
            Platform.OS === "android"
              ? ({ nativeEvent }) => {
                  const firstLine = nativeEvent.lines[0];
                  if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
                    setTitleLineHeight(firstLine.height);
                  }
                }
              : undefined
          }
        >
          {thread.title}
        </Text>
        <View className="flex-row items-center gap-1.5" style={{ minHeight: titleLineHeight }}>
          {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
          {pinnedRow ? (
            <SymbolView
              accessibilityLabel={pinClassDefinition?.label}
              name={pinClassDefinition ? pinClassSymbol(pinClassDefinition.icon) : "pin"}
              size={11}
              tintColorClassName={
                pinClassDefinition
                  ? projectIconColorClassNames(pinClassDefinition.color).tint
                  : rowAppearance.mutedIconTintClassName
              }
              type="monochrome"
            />
          ) : null}
          {showsWoke ? (
            <Pressable
              className="-m-2.5 flex-row items-center gap-1 p-2.5"
              accessibilityRole="button"
              accessibilityLabel={gt("Dismiss Woke notification")}
              onPress={handleAcknowledgeWoke}
              onLongPress={() => undefined}
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
            >
              <SymbolView
                name="bell.badge"
                size={13}
                tintColorClassName={
                  selected ? selectedThreadRowColors.iconTintClassName : "accent-warning-foreground"
                }
                type="monochrome"
                weight="semibold"
              />
              <Text
                className={cn(
                  "text-xs font-t3-bold",
                  selected
                    ? selectedThreadRowColors.foregroundClassName
                    : "text-warning-foreground",
                )}
              >
                {gt("Woke", { $context: "thread came back from snooze" })}
              </Text>
            </Pressable>
          ) : statusLabel ? (
            <View className="flex-row items-center gap-1">
              <SymbolView
                name={statusLabel.icon}
                size={13}
                tintColorClassName={
                  selected
                    ? selectedThreadRowColors.iconTintClassName
                    : statusLabel.iconTintClassName
                }
                type="monochrome"
                weight="semibold"
              />
              <Text
                className={cn(
                  "text-xs font-t3-bold",
                  selected ? selectedThreadRowColors.foregroundClassName : statusLabel.className,
                )}
              >
                {statusLabel.label}
                {status === "working" ? (
                  <ThreadListV2Duration
                    environmentId={thread.environmentId}
                    startedAt={resolveThreadWorkingStartedAt(thread)}
                    leadingSpace={statusLabel.label !== null}
                  />
                ) : status === "waiting" ? (
                  <ThreadListV2Duration
                    environmentId={thread.environmentId}
                    startedAt={thread.latestRun?.completedAt ?? null}
                    leadingSpace={statusLabel.label !== null}
                  />
                ) : null}
              </Text>
            </View>
          ) : (
            <Text
              className={cn(
                "text-xs tabular-nums",
                selected
                  ? selectedThreadRowColors.foregroundClassName
                  : rowAppearance.tertiaryForegroundClassName,
              )}
            >
              {timeLabel}
            </Text>
          )}
        </View>
      </View>
      {props.searchMatch ? (
        <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
          <ThreadSearchMatchExcerpt
            sidebar={sidebarPane}
            match={props.searchMatch}
            query={props.searchQuery ?? ""}
            selected={selected}
          />
        </View>
      ) : null}
      {hasStaticMetaRow ? (
        <View className="mt-1 flex-row items-center gap-2" style={{ paddingLeft: titleTextInset }}>
          {hasErrorLine ? (
            <Text
              className={cn(
                "flex-1 text-xs",
                selected
                  ? selectedThreadRowColors.mutedForegroundClassName
                  : status === "limited"
                    ? "text-warning-foreground"
                    : "text-danger-foreground",
              )}
              numberOfLines={1}
            >
              {thread.runtime?.lastError}
            </Text>
          ) : showMachineMeta || showBranchMeta ? (
            <View className="min-w-0 flex-1 flex-row items-center gap-1">
              {showMachineMeta && props.environmentMachine ? (
                <EnvironmentMachineSymbol
                  environmentId={thread.environmentId}
                  kind={props.environmentMachine}
                  size={machineIconSize}
                  tintColorClassName={
                    selected
                      ? selectedThreadRowColors.mutedIconTintClassName
                      : rowAppearance.tertiaryIconTintClassName
                  }
                />
              ) : null}
              <Text
                className={cn(
                  "shrink text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
                numberOfLines={1}
              >
                {showMachineMeta ? props.environmentLabel : null}
                {showMachineMeta && showBranchMeta ? "  ·  " : null}
                {showBranchMeta ? (
                  <Text
                    className={cn(
                      "text-xs",
                      selected
                        ? selectedThreadRowColors.mutedForegroundClassName
                        : rowAppearance.mutedForegroundClassName,
                    )}
                    style={{ fontFamily: MONO_FONT }}
                  >
                    {thread.branch}
                  </Text>
                ) : null}
              </Text>
            </View>
          ) : (
            <View className="flex-1" />
          )}
          <ThreadRowLiveMetaBadges
            environmentId={thread.environmentId}
            threadId={thread.id}
            agents={agents}
            fullLineage={details.agentLineage}
            selected={selected}
            mutedForegroundClassName={rowAppearance.tertiaryForegroundClassName}
            mutedIconTintClassName={rowAppearance.mutedIconTintClassName}
            onOpenAgents={handleOpenAgents}
          />
          {pr ? (
            <Pressable
              // Padding cancelled by negative margin grows the touch target into
              // the row padding without moving the badge.
              className="-m-2.5 flex-row items-center gap-1 p-2.5"
              accessibilityRole="button"
              accessibilityLabel={prBadgeLabel ?? undefined}
              onPress={handleOpenPullRequests}
              // Handle long-press so opening the iOS row menu cannot also open the PR on release.
              onLongPress={() => undefined}
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
            >
              <SymbolView
                name={
                  pr.kind === "stack"
                    ? PullRequestGlyph.stack
                    : pr.state === null
                      ? PullRequestGlyph.pullRequest
                      : pullRequestStatus({ state: pr.state, isDraft: pr.isDraft }).icon
                }
                size={12}
                tintColorClassName={
                  pr.state === null || pr.isDraft
                    ? rowAppearance.mutedIconTintClassName
                    : pr.state === "open"
                      ? "accent-adaptive-emerald-600-400"
                      : pr.state === "closed"
                        ? "accent-adaptive-rose-600-400"
                        : "accent-adaptive-violet-600-400"
                }
              />
              <Text
                accessibilityLabel={pr.accessibilityLabel}
                className={cn("text-xs", pr.textClassName)}
                style={{ fontFamily: MONO_FONT }}
              >
                {pr.label}
              </Text>
            </Pressable>
          ) : null}
          {showModelMeta ? (
            <View className="flex-row items-center">
              {providerDrivers.slice(0, -1).map(
                (driver, index) => (
                  /* oxlint-disable react/no-array-index-key -- Provider history can repeat a driver; these decorative icons have no local state. */ <View
                    key={`${driver}:${index}`}
                    className="-mr-1 opacity-30"
                  >
                    <ProviderIcon provider={driver} size={12} />
                  </View>
                ) /* oxlint-enable react/no-array-index-key */,
              )}
              <ProviderInstanceIcon
                iconUrl={providerIconUrl}
                provider={providerInstance.driverKind}
                size={14}
                displayName={providerInstance.displayName}
                accentColor={providerInstance.accentColor}
                showBadge={providerInstance.showBadge}
                surfaceColor={rowAppearance.providerIconSurfaceColor}
              />
              {providerNameLabel ? (
                <Text
                  className={cn(
                    "ml-1.5 text-xs",
                    selected
                      ? selectedThreadRowColors.mutedForegroundClassName
                      : rowAppearance.tertiaryForegroundClassName,
                  )}
                  ellipsizeMode="middle"
                  numberOfLines={1}
                  style={{ maxWidth: 140 }}
                >
                  {providerNameLabel}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : (
        <ThreadRowLiveMetaBadges
          environmentId={thread.environmentId}
          threadId={thread.id}
          agents={agents}
          fullLineage={details.agentLineage}
          selected={selected}
          mutedForegroundClassName={rowAppearance.tertiaryForegroundClassName}
          mutedIconTintClassName={rowAppearance.mutedIconTintClassName}
          onOpenAgents={handleOpenAgents}
          standalone
          inset={titleTextInset}
        />
      )}
    </>
  );

  const fadedCardContent = recede ? (
    <View style={{ opacity: 0.55 }}>{cardContent}</View>
  ) : (
    cardContent
  );

  const rowContent = (close: () => void) =>
    variant === "card" ? (
      <RowPressable
        key={`${thread.environmentId}:${thread.id}`}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        className={rowAppearance.className}
        accessibilityHint={swipeAccessibilityHint}
        accessibilityLabel={rowAccessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityActions={rowAccessibilityActions}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "openAgents") handleOpenAgents();
          if (event.nativeEvent.actionName === "openPullRequests") handleOpenPullRequests();
          if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
        }}
        onPress={() => {
          close();
          selectThread();
        }}
        style={rowAppearance.cardStyle}
      >
        {sidebarPane ? (
          fadedCardContent
        ) : (
          <View>
            <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{fadedCardContent}</View>
            {THREAD_LIST_V2_ROW_DIVIDERS && props.showTrailingDivider !== false ? (
              <View className="ml-5 h-px bg-border-subtle" />
            ) : null}
          </View>
        )}
      </RowPressable>
    ) : (
      <RowPressable
        key={`${thread.environmentId}:${thread.id}`}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        accessibilityHint={swipeAccessibilityHint}
        accessibilityLabel={rowAccessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        className={rowAppearance.className}
        onPress={() => {
          close();
          selectThread();
        }}
        style={rowAppearance.style}
      >
        <View
          className={cn(
            THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
            "min-h-[44px] flex-row items-center gap-2 py-2",
            sidebarPane && "px-3",
          )}
        >
          {props.project ? (
            <View className="opacity-40">
              <ProjectFavicon
                environmentId={thread.environmentId}
                faviconPath={props.project.faviconPath}
                projectIcon={props.project.projectIcon}
                size={projectIconSize}
                projectTitle={props.project.title}
                workspaceRoot={props.project.workspaceRoot}
              />
            </View>
          ) : null}
          <View className="min-w-0 flex-1">
            <Text
              className={cn(
                "text-base",
                selected
                  ? selectedThreadRowColors.foregroundClassName
                  : rowAppearance.mutedForegroundClassName,
                isRegeneratingTitle && "opacity-55",
              )}
              numberOfLines={1}
            >
              {thread.title}
            </Text>
            {details.model && providerNameLabel ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
                ellipsizeMode="middle"
                numberOfLines={1}
              >
                {providerNameLabel}
              </Text>
            ) : null}
            {props.searchMatch ? (
              <ThreadSearchMatchExcerpt
                sidebar={sidebarPane}
                match={props.searchMatch}
                query={props.searchQuery ?? ""}
                selected={selected}
              />
            ) : null}
          </View>
          {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
          <Text
            className={cn(
              "text-sm tabular-nums",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : snoozedRow
                  ? rowAppearance.mutedForegroundClassName
                  : rowAppearance.tertiaryForegroundClassName,
            )}
            style={{ fontFamily: MONO_FONT }}
          >
            {!pendingSync && snoozedRow && snoozeWakeLabelText !== undefined
              ? snoozeWakeLabelText
              : timeLabel}
          </Text>
        </View>
      </RowPressable>
    );

  if (!canSwipe)
    return <View style={rowAppearance.swipeContainerStyle}>{rowContent(() => {})}</View>;

  return (
    <View collapsable={false}>
      {customSnoozeOpen && (
        <CustomSnoozeSheet
          onClose={() => setCustomSnoozeOpen(false)}
          onSnooze={(snoozedUntil) => handleSnooze(snoozedUntil, { snoozedUntil })}
        />
      )}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={`${thread.environmentId}:${thread.id}`}
        backgroundColor={rowAppearance.swipeBackgroundColor}
        compactActions={variant === "slim"}
        containerStyle={rowAppearance.swipeContainerStyle}
        enableTrackpadSwipe
        fullSwipeAction="primary"
        fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
        listAnimatesLayout
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={primaryAction}
        secondaryAction={secondaryAction}
        resetKey={`${thread.environmentId}:${thread.id}:${variant}:${snoozedRow}:${backgroundedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}`}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={thread.title}
      >
        {(close) => (
          <Menu
            accessibilityLabel={rowAccessibilityLabel}
            actions={
              triageOnly
                ? menuActions.filter((action) => TRIAGE_MENU_ACTION_IDS.has(action.id ?? ""))
                : menuActions
            }
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress
          >
            {rowContent(close)}
          </Menu>
        )}
      </ThreadSwipeable>
    </View>
  );
});
