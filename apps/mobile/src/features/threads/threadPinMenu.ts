import type { MenuAction } from "@react-native-menu/menu";
import type { PinTagDefinition, PinTagSlug } from "@t3tools/contracts";
import { type M, msg } from "gt-react-native";

import { pinClassSymbol } from "./pinClassSymbol";

export const EDIT_PIN_CLASSES_ACTION = "edit-pin-classes";

/** Pin or Unpin, plus the class choice when the server has more than one class. */
export function threadPinMenu(
  input: {
    readonly pinned: boolean;
    readonly pinClass: PinTagSlug | null;
    /** Undefined when the server can't pin into a class. */
    readonly classes: ReadonlyArray<PinTagDefinition> | undefined;
  },
  m: M,
): MenuAction[] {
  const classes = input.classes !== undefined && input.classes.length > 1 ? input.classes : null;
  const current = classes?.find(({ slug }) => slug === input.pinClass);
  const choices = classes && [
    ...classes.map(({ slug, label }): MenuAction => ({
      id: `pin-as:${slug}`,
      title: label,
      state: slug === input.pinClass ? "on" : "off",
    })),
    { id: EDIT_PIN_CLASSES_ACTION, title: m(msg("Edit classes")), image: "pencil" },
  ];
  if (!input.pinned)
    return choices
      ? [
          {
            id: "pin-as",
            title: m(msg({ context: "submenu: pin a thread into a class" })`Pin as`),
            image: "pin",
            subactions: choices,
          },
        ]
      : [{ id: "pin", title: m(msg({ context: "verb, thread action" })`Pin`), image: "pin" }];
  return [
    ...(choices
      ? [
          {
            id: "pin-as",
            title: m(msg("Change pin class")),
            subtitle: current?.label,
            image: current ? pinClassSymbol(current.icon) : "pin",
            subactions: choices,
          },
        ]
      : []),
    {
      id: "unpin",
      title: m(msg({ context: "verb, thread action" })`Unpin`),
      image: "pin.slash",
    },
  ];
}
