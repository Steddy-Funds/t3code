import { pinAsTag } from "./threadMenuForkEntries";
import { type ContextMenuItem, DEFAULT_PIN_TAG, type ScopedThreadRef } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import {
  ArchiveIcon,
  CheckIcon,
  CircleCheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchIcon,
  HashIcon,
  type LucideIcon,
  ListTreeIcon,
  UngroupIcon,
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  BoxIcon,
  MonitorUpIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  SquareArrowDownLeftIcon,
  SquareArrowOutUpRightIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";

import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { pinTagCatalogsAtom } from "../state/pinTagCatalogs";
import { PinClassIcon } from "./sidebar/PinClassIcon";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { THREAD_ACTION_SHORTCUTS, type ThreadActionMenuId } from "./threadActionMenu.logic";

const ICONS: Record<string, LucideIcon> = {
  "list-tree": ListTreeIcon,
  ungroup: UngroupIcon,
  archive: ArchiveIcon,
  "circle-check": CircleCheckIcon,
  clock: ClockIcon,
  copy: CopyIcon,
  folder: FolderIcon,
  "folder-plus": FolderPlusIcon,
  "git-branch": GitBranchIcon,
  hash: HashIcon,
  "mail-open": MailOpenIcon,
  "message-square": MessageSquareIcon,
  "message-square-plus": MessageSquarePlusIcon,
  "monitor-up": MonitorUpIcon,
  box: BoxIcon,
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "refresh-cw": RefreshCwIcon,
  "square-arrow-down-left": SquareArrowDownLeftIcon,
  "square-arrow-out-up-right": SquareArrowOutUpRightIcon,
  timer: TimerIcon,
  trash: Trash2Icon,
};

// The palette has its own rows for these, and no inline title editor for rename.
const SKIPPED: ReadonlySet<ThreadActionMenuId> = new Set([
  "rename",
  "project-settings",
  "copy-thread",
]);

const SEARCH_TERMS: Partial<Record<ThreadActionMenuId, ReadonlyArray<string>>> = {
  promote: ["promote", "top-level", "lineage"],
  demote: ["demote", "parent", "lineage"],
  popout: ["popout", "pop out", "detach", "window", "new window", "main window"],
};

/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const gt = useGT();
  const catalogs = useAtomValue(pinTagCatalogsAtom);
  const catalog =
    input.threadRef === null ? undefined : catalogs.get(input.threadRef.environmentId);
  const { readMenu } = useThreadActionMenu({ ...input, canShareWithGuest: false });
  const menu = readMenu();
  if (!menu) return [];

  // One row per tag, found by its label or slug, so pinning as a tag takes no second step.
  // The shortcut toggles: on a pinned thread it unpins, so only an unpinned thread's Pin row shows it.
  const pinned = menu.items.some((candidate) => candidate.id === "unpin");
  const pinAsRows = (item: ContextMenuItem<ThreadActionMenuId>): CommandPaletteActionItem[] =>
    (item.children ?? []).flatMap((child) => {
      const slug = pinAsTag(child.id);
      if (slug === null) return [];
      const plain = slug === DEFAULT_PIN_TAG;
      const definition = catalog?.find((candidate) => candidate.slug === slug);
      return [
        {
          kind: "action" as const,
          value: `thread-action:${child.id}`,
          searchTerms: [child.label, slug],
          title: plain ? gt`Pin thread` : gt`Pin as ${{ tag: child.label }}`,
          icon: definition ? (
            <PinClassIcon definition={definition} className={ITEM_ICON_CLASS} />
          ) : (
            <PinIcon className={ITEM_ICON_CLASS} />
          ),
          ...(item.disabled ? { disabled: true } : {}),
          ...(plain && !pinned ? { shortcutCommand: "thread.pin" as const } : {}),
          ...(child.checked ? { checked: true } : {}),
          run: () => menu.run(child.id),
        },
      ];
    });

  const toPaletteItem = (
    item: ContextMenuItem<ThreadActionMenuId>,
  ): CommandPaletteActionItem | CommandPaletteSubmenuItem | null => {
    if (SKIPPED.has(item.id)) return null;
    const Icon = item.icon ? ICONS[item.icon] : undefined;
    const shared = {
      value: `thread-action:${item.id}`,
      searchTerms: [...(SEARCH_TERMS[item.id] ?? [])],
      title: item.label,
      icon: Icon ? <Icon className={ITEM_ICON_CLASS} /> : null,
      ...(item.detail ? { description: item.detail } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    };
    if (item.children) {
      // Palette search lists children directly, so they inherit the parent's disabled state.
      const children = item.children.flatMap(
        (child) => toPaletteItem(item.disabled ? { ...child, disabled: true } : child) ?? [],
      );
      if (children.length === 0) return null;
      return {
        ...shared,
        kind: "submenu",
        addonIcon: Icon ? <Icon className={ADDON_ICON_CLASS} /> : null,
        groups: [{ value: shared.value, label: item.label, items: children }],
      };
    }
    const shortcutCommand = THREAD_ACTION_SHORTCUTS[item.id];
    return {
      ...shared,
      kind: "action",
      ...(shortcutCommand ? { shortcutCommand } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.checked
        ? {
            titleTrailingContent: (
              <CheckIcon className="ms-auto size-4 shrink-0 text-muted-foreground/70" />
            ),
          }
        : {}),
      run: () => menu.run(item.id),
    };
  };

  return menu.items.flatMap((item) =>
    item.id === "pin-as" ? pinAsRows(item) : (toPaletteItem(item) ?? []),
  );
}
