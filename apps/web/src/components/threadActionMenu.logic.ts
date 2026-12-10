import type {
  ContextMenuItem,
  PinTagDefinition,
  PinTagSlug,
  ThreadPriority,
} from "@t3tools/contracts";
import type { ThreadPriorityChoice } from "@t3tools/client-runtime/state/loadPause";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export type ThreadActionMenuId =
  | "find"
  | "new-thread-on-branch"
  | "filter-by-project"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "pin-as"
  | `pin-as:${string}`
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | "background"
  | "unbackground"
  | "priority"
  | "priority:low"
  | "priority:normal"
  | "priority:default"
  | "resume-load-pause"
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "share-guest"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

export type DraftActionMenuId =
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg("Copy", { $context: "submenu of things to copy" })),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg("Path", { $context: "copy the file path" })),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg("Branch", { $context: "copy the git branch name" })),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  readonly canFind?: boolean;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly branch: string | null;
  readonly projectFilter: {
    readonly label: string;
    readonly isActive: boolean;
  } | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  /** Undefined while the Background threads setting is off: the menu offers neither action. */
  readonly isBackgrounded?: boolean | undefined;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** On nodes with pin classes, Pin becomes "Pin as" with the catalog in priority order. */
  readonly pinTags?: PinTagMenuState | undefined;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Undefined unless the server pauses for load and the lane is on. */
  readonly priority?:
    | { readonly choice: ThreadPriorityChoice; readonly effective: ThreadPriority }
    | undefined;
  /** The server load-paused this thread. */
  readonly loadPaused?: boolean;
}

/** Local navigation, read markers, and copying remain available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

export interface PinTagMenuState {
  readonly options: ReadonlyArray<Pick<PinTagDefinition, "slug" | "label">>;
  /** The pinned thread's class, checked in the menu; null when unpinned or several differ. */
  readonly current: PinTagSlug | null;
}

const PIN_AS_PREFIX = "pin-as:";

/** The class a "Pin as" choice names, or null for any other action. */
export function pinAsTag(action: string): PinTagSlug | null {
  return action.startsWith(PIN_AS_PREFIX) ? action.slice(PIN_AS_PREFIX.length) : null;
}

export function buildPinAsMenuItem<T extends string>(
  pinTags: PinTagMenuState,
  label: string,
  idOf: (slug: PinTagSlug) => T,
  parentId: T,
): ContextMenuItem<T> {
  return {
    id: parentId,
    label,
    icon: "pin",
    children: pinTags.options.map((option) => ({
      id: idOf(option.slug),
      label: option.label,
      checked: option.slug === pinTags.current,
    })),
  };
}

/** Disables an item and its submenu together. */
export function disableMenuItem<T extends string>(
  item: ContextMenuItem<T>,
  disabled: boolean,
): ContextMenuItem<T> {
  if (!disabled) return item;
  return {
    ...item,
    disabled: true,
    ...(item.children
      ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
      : {}),
  };
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canFind
      ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: "text-search" }]
      : []),
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: resolve(msg("New thread on {branch}", { branch: state.branch })),
            icon: "message-square-plus",
          },
        ]
      : []),
    ...(state.supports.pinning
      ? state.pinTags
        ? [
            buildPinAsMenuItem<ThreadActionMenuId>(
              state.pinTags,
              resolve(msg("Pin as", { $context: "submenu: pin the thread with a tag" })),
              (slug) => `${PIN_AS_PREFIX}${slug}` as const,
              "pin-as",
            ),
            ...(state.isPinned
              ? [{ id: "unpin" as const, label: resolve(msg("Unpin thread")), icon: "pin-off" }]
              : []),
          ]
        : [
            state.isPinned
              ? { id: "unpin" as const, label: resolve(msg("Unpin thread")), icon: "pin-off" }
              : { id: "pin" as const, label: resolve(msg("Pin thread")), icon: "pin" },
          ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg("Un-settle thread")),
                icon: "circle-check",
              }
            : { id: "settle" as const, label: resolve(msg("Settle thread")), icon: "circle-check" },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? { id: "unsnooze" as const, label: resolve(msg("Wake thread")), icon: "clock" }
            : {
                id: "snooze" as const,
                label: resolve(msg("Snooze", { $context: "verb, snooze the thread" })),
                icon: "clock",
                disabled: !state.canSnoozeNow,
                children: [
                  ...state.snoozePresets.map((preset) => ({
                    id: `snooze:${preset.id}` as const,
                    label: preset.label,
                    detail: preset.whenLabel,
                  })),
                  {
                    id: "snooze:custom" as const,
                    label: resolve(msg("Custom…")),
                    separatorBefore: state.snoozePresets.length > 0,
                  },
                ],
              },
        ]
      : []),
    ...(state.isBackgrounded === undefined
      ? []
      : [
          state.isBackgrounded
            ? {
                id: "unbackground" as const,
                label: resolve(msg("Bring to foreground")),
                icon: "sun",
              }
            : {
                id: "background" as const,
                label: resolve(
                  msg("Background", { $context: "move the thread to the background" }),
                ),
                icon: "moon",
              },
        ]),
    ...(state.loadPaused
      ? [{ id: "resume-load-pause" as const, label: resolve(msg("Resume now")), icon: "play" }]
      : []),
    ...(state.priority === undefined ? [] : [priorityMenuItem(state.priority, resolve)]),
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      disabled: state.canRename === false,
      separatorBefore: true,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: "refresh-cw",
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest" as const, label: resolve(msg("Share with guest")), icon: "user-plus" }]
      : []),
    ...(state.projectFilter
      ? [
          {
            id: "filter-by-project" as const,
            label: state.projectFilter.isActive
              ? resolve(msg("Show all projects"))
              : resolve(msg("Filter by {project}", { project: state.projectFilter.label })),
            icon: "folder-tree",
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: "folder-plus",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer",
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg("Never", { $context: "auto-settle never" })),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy",
      label: resolve(msg("Copy", { $context: "submenu of things to copy" })),
      icon: "copy",
      separatorBefore: true,
      children: [
        {
          id: "copy-path",
          label: resolve(msg("Path", { $context: "copy the file path" })),
          icon: "folder",
        },
        ...(state.branch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg("Branch", { $context: "copy the git branch name" })),
                icon: "git-branch",
              },
            ]
          : []),
        {
          id: "copy-thread",
          label: resolve(msg("Thread", { $context: "copy the thread contents" })),
          icon: "message-square",
        },
        { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
      ],
    },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg("Delete", { $context: "verb, delete the thread" })),
      destructive: true,
      icon: "trash",
    },
  ];
  return state.canOperate
    ? items
    : items.map((item) =>
        threadActionRequiresOperate(item.id) &&
        !(state.canTriage === true && isThreadTriageAction(item.id))
          ? {
              ...item,
              disabled: true,
              ...(item.children
                ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
                : {}),
            }
          : item,
      );
}

function priorityMenuItem(
  priority: NonNullable<ThreadActionMenuState["priority"]>,
  resolve: MessageResolver,
) {
  return {
    id: "priority" as const,
    label:
      priority.effective === "low"
        ? resolve(msg("Priority: Low"))
        : resolve(msg("Priority: Normal")),
    icon: "gauge",
    children: [
      {
        id: "priority:low" as const,
        label: resolve(msg("Low", { $context: "thread priority" })),
        checked: priority.choice === "low",
      },
      {
        id: "priority:normal" as const,
        label: resolve(msg("Normal", { $context: "thread priority" })),
        checked: priority.choice === "normal",
      },
      {
        id: "priority:default" as const,
        label: resolve(msg("Default (low when backgrounded)")),
        checked: priority.choice === "default",
        separatorBefore: true,
      },
    ],
  };
}
