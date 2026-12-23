import { layoutThreadListRowMenuActions } from "@t3tools/client-runtime/state/thread-list";
import type { MenuAction } from "@react-native-menu/menu";
import type { M } from "gt-react-native";

export type ThreadRowMenuKind = "inbox" | "pinned" | "backgrounded" | "promoted";

type Part =
  | "primary"
  | "snooze"
  | "pin"
  | "background"
  | "select"
  | "rename"
  | "moves"
  | "group"
  | "promotion";

const TRIAGE: Readonly<Record<ThreadRowMenuKind, readonly Part[]>> = {
  inbox: ["primary", "snooze", "pin", "background"],
  promoted: ["primary", "snooze", "pin", "background"],
  pinned: ["primary", "snooze", "pin"],
  backgrounded: ["background", "pin"],
};

const BESIDE_MORE: Readonly<Record<ThreadRowMenuKind, readonly Part[]>> = {
  inbox: ["select", "rename", "group"],
  promoted: ["promotion", "group"],
  pinned: ["moves", "group"],
  backgrounded: ["select", "rename"],
};

const IN_MORE: Readonly<Record<ThreadRowMenuKind, readonly Part[]>> = {
  inbox: [],
  promoted: ["select", "rename"],
  pinned: ["background", "select", "rename"],
  backgrounded: ["group"],
};

const IN_ORGANIZE: Readonly<Record<ThreadRowMenuKind, readonly Part[]>> = {
  inbox: ["promotion", "moves"],
  promoted: ["moves"],
  pinned: ["promotion"],
  backgrounded: ["promotion"],
};

export function threadRowMenuKind(row: {
  readonly backgrounded: boolean;
  readonly promoted: boolean;
  readonly pinned: boolean;
}): ThreadRowMenuKind {
  if (row.backgrounded) return "backgrounded";
  if (row.promoted) return "promoted";
  return row.pinned ? "pinned" : "inbox";
}

function menuSection(id: string, actions: MenuAction[]): MenuAction[] {
  return actions.length === 0
    ? []
    : [{ id, title: "", displayInline: true, subactions: actions } satisfies MenuAction];
}

/** Places a row's actions by what the row is: triage first, then the common edits, then Delete. */
export function threadRowMenu(
  input: {
    readonly kind: ThreadRowMenuKind;
    readonly parts: Readonly<Partial<Record<Part, readonly MenuAction[]>>>;
    readonly secondary: readonly MenuAction[];
    readonly organize: readonly MenuAction[];
    readonly handOff: readonly MenuAction[];
    readonly trailing: readonly MenuAction[];
    readonly destructive: readonly MenuAction[];
    /** iOS draws separators between sections; the Android popup would open them as submenus. */
    readonly sections: boolean;
  },
  m: M,
): MenuAction[] {
  const pick = (parts: readonly Part[]) => parts.flatMap((part) => input.parts[part] ?? []);
  const middle = layoutThreadListRowMenuActions<MenuAction>(
    {
      direct: pick(BESIDE_MORE[input.kind]),
      secondary: [...pick(IN_MORE[input.kind]), ...input.secondary],
      organize: [...pick(IN_ORGANIZE[input.kind]), ...input.organize],
      handOff: input.handOff,
      trailing: input.trailing,
    },
    m,
  ).map((action): MenuAction => {
    if (action.id !== "more" || !action.subactions) return action;
    const names = action.subactions.slice(0, 3).map(({ title }) => title.replace(/…$/, ""));
    return {
      ...action,
      subtitle: `${names.join(", ")}${action.subactions.length > names.length ? "…" : ""}`,
    };
  });
  const triage = pick(TRIAGE[input.kind]);
  return input.sections
    ? [
        ...menuSection("triage", triage),
        ...middle,
        ...menuSection("destructive", [...input.destructive]),
      ]
    : [...triage, ...middle, ...input.destructive];
}
