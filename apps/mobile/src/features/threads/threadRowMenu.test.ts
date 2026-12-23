import type { MenuAction } from "@react-native-menu/menu";
import { mSource } from "gt-react-native";
import { describe, expect, it } from "vite-plus/test";

import { threadRowMenu, threadRowMenuKind } from "./threadRowMenu";

const one = (id: string): MenuAction[] => [{ id, title: id }];
const submenu = (id: string): MenuAction[] => [{ id, title: id, subactions: one(`${id}:choice`) }];

function menu(row: Parameters<typeof threadRowMenuKind>[0], sections = false) {
  return threadRowMenu(
    {
      kind: threadRowMenuKind(row),
      parts: {
        primary: one("settle"),
        snooze: submenu("snooze"),
        pin: submenu("pin-as"),
        background: one(row.backgrounded ? "foreground" : "background"),
        select: one("select"),
        rename: one("rename"),
        moves: [...one("move-up"), ...one("move-down")],
        group: submenu("group-menu"),
        promotion: row.promoted ? one("demote") : [],
      },
      secondary: one("priority"),
      organize: [...one("copy-branch"), ...one("move-workspace")],
      handOff: one("share-guest"),
      trailing: one("archive"),
      destructive: one("delete"),
      sections,
    },
    mSource,
  );
}

const ids = (actions: readonly MenuAction[] | undefined) => (actions ?? []).map(({ id }) => id);
const depth = (actions: readonly MenuAction[]): number =>
  1 + Math.max(0, ...actions.map(({ subactions }) => (subactions ? depth(subactions) : 0)));

const inbox = { backgrounded: false, promoted: false, pinned: false };

describe("threadRowMenu", () => {
  it.each([
    [
      inbox,
      ["settle", "snooze", "pin-as", "background", "select", "rename", "group-menu", "more"],
      "priority, Organize, share-guest…",
    ],
    [
      { ...inbox, pinned: true },
      ["settle", "snooze", "pin-as", "move-up", "move-down", "group-menu", "more"],
      "background, select, rename…",
    ],
    [
      { ...inbox, backgrounded: true, pinned: true },
      ["foreground", "pin-as", "select", "rename", "more"],
      "group-menu, priority, Organize…",
    ],
    [
      { ...inbox, promoted: true, pinned: true },
      ["settle", "snooze", "pin-as", "background", "demote", "group-menu", "more"],
      "select, rename, priority…",
    ],
  ])("puts triage first and Delete last for %o", (row, root, subtitle) => {
    const actions = menu(row);
    expect(ids(actions)).toEqual([...root, "delete"]);
    expect(actions.find(({ id }) => id === "more")?.subtitle).toBe(subtitle);
  });

  it("separates triage and Delete on iOS within its three menu levels", () => {
    const actions = menu(inbox, true);
    expect(actions[0]).toMatchObject({ displayInline: true });
    expect(ids(actions[0]?.subactions)).toEqual(["settle", "snooze", "pin-as", "background"]);
    expect(actions.at(-1)).toMatchObject({ displayInline: true });
    expect(ids(actions.at(-1)?.subactions)).toEqual(["delete"]);
    expect(depth(actions)).toBe(3);
  });
});
