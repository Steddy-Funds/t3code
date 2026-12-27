import type {
  ContextMenuItem,
  PinTagDefinition,
  PinTagSlug,
  ThreadPriority,
} from "@t3tools/contracts";
import type { ThreadPriorityChoice } from "@t3tools/client-runtime/state/loadPause";
import type { threadPromotionAction } from "@t3tools/client-runtime/state/threads";
import { msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

export type ForkThreadMenuId =
  | "promote"
  | "demote"
  | "pin-as"
  | `pin-as:${string}`
  | "background"
  | "unbackground"
  | "priority"
  | `priority:${ThreadPriorityChoice}`
  | "resume-load-pause";

export interface PinTagMenuState {
  readonly options: ReadonlyArray<Pick<PinTagDefinition, "slug" | "label">>;
  /** The pinned thread's class, checked in the menu; null when unpinned or several differ. */
  readonly current: PinTagSlug | null;
}

export interface ForkThreadMenuState {
  readonly promotion?: ReturnType<typeof threadPromotionAction>;
  /** Undefined while the Background threads setting is off: the menu offers neither action. */
  readonly isBackgrounded?: boolean | undefined;
  /** On nodes with pin classes, Pin becomes "Pin as" with the catalog in priority order. */
  readonly pinTags?: PinTagMenuState | undefined;
  /** Undefined unless the server pauses for load and the lane is on. */
  readonly priority?:
    | {
        readonly choice: ThreadPriorityChoice;
        readonly effective: ThreadPriority;
        readonly supportsHigh: boolean;
      }
    | undefined;
  /** The server load-paused this thread. */
  readonly loadPaused?: boolean;
}

type ForkMenuItem = ContextMenuItem<ForkThreadMenuId>;

interface ForkMenuEntry {
  readonly group: "organize" | "status" | "hand-off";
  /** Null leaves the entry out. */
  readonly item: (state: ForkThreadMenuState, resolve: MessageResolver) => ForkMenuItem | null;
}

const FORK_MENU_ENTRIES: ReadonlyArray<ForkMenuEntry> = [
  {
    group: "organize",
    item: ({ promotion }) => (promotion ? { ...promotion, icon: "list-tree" } : null),
  },
  {
    group: "status",
    item: ({ isBackgrounded }, resolve) =>
      isBackgrounded === undefined
        ? null
        : isBackgrounded
          ? { id: "unbackground", label: resolve(msg("Bring to foreground")), icon: "sun" }
          : {
              id: "background",
              label: resolve(msg({ context: "move the thread to the background" })`Background`),
              icon: "moon",
            },
  },
  {
    group: "status",
    item: ({ loadPaused }, resolve) =>
      loadPaused
        ? { id: "resume-load-pause", label: resolve(msg("Resume now")), icon: "play" }
        : null,
  },
  {
    group: "status",
    item: ({ priority }, resolve) =>
      priority === undefined
        ? null
        : {
            id: "priority",
            label:
              priority.effective === "high"
                ? resolve(msg("Priority: High"))
                : priority.effective === "low"
                  ? resolve(msg("Priority: Low"))
                  : resolve(msg("Priority: Normal")),
            icon: "gauge",
            children: [
              {
                id: "priority:low",
                label: resolve(msg({ context: "thread priority" })`Low`),
                checked: priority.choice === "low",
              },
              {
                id: "priority:normal",
                label: resolve(msg({ context: "thread priority" })`Normal`),
                checked: priority.choice === "normal",
              },
              ...(priority.supportsHigh
                ? [
                    {
                      id: "priority:high" as const,
                      label: resolve(msg({ context: "thread priority" })`High`),
                      checked: priority.choice === "high",
                    },
                  ]
                : []),
              {
                id: "priority:default",
                label: resolve(msg("Default (low when backgrounded)")),
                checked: priority.choice === "default",
                separatorBefore: true,
              },
            ],
          },
  },
];

/** Our own entries of one menu group. The row menu and the header menu both list them from here. */
export function forkMenuItems(
  group: ForkMenuEntry["group"],
  state: ForkThreadMenuState,
  resolve: MessageResolver,
): ReadonlyArray<ForkMenuItem> {
  return FORK_MENU_ENTRIES.flatMap((entry) => {
    const item = entry.group === group ? entry.item(state, resolve) : null;
    return item === null ? [] : [item];
  });
}

/** The sidebar row menu is text only. */
export function withoutIcon<T extends { readonly icon?: string }>({ icon: _icon, ...item }: T) {
  return item;
}

const PIN_AS_PREFIX = "pin-as:";

/** The class a "Pin as" choice names, or null for any other action. */
export function pinAsTag(action: string): PinTagSlug | null {
  return action.startsWith(PIN_AS_PREFIX) ? action.slice(PIN_AS_PREFIX.length) : null;
}

export function pinAsMenuItem(pinTags: PinTagMenuState, label: string): ForkMenuItem {
  return {
    id: "pin-as",
    label,
    children: pinTags.options.map((option) => ({
      id: `${PIN_AS_PREFIX}${option.slug}` as const,
      label: option.label,
      checked: option.slug === pinTags.current,
    })),
  };
}

/** "Pin as" also changes a pinned thread's class, so `plain` keeps only its Unpin beside it. */
export function withPinAs<T extends ContextMenuItem>(
  { pinTags }: ForkThreadMenuState,
  plain: T,
  resolve: MessageResolver,
): ReadonlyArray<T | ForkMenuItem> {
  if (!pinTags) return [plain];
  const pinAs = pinAsMenuItem(
    pinTags,
    resolve(msg({ context: "submenu: pin the thread with a tag" })`Pin as`),
  );
  return plain.id === "unpin" ? [pinAs, plain] : [pinAs];
}
