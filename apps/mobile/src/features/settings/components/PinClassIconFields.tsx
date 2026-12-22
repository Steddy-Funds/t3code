import { groupIconNames } from "@t3tools/client-runtime/thread-group-editor";
import type { PinTagDefinition } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { AppTextInput } from "../../../components/ui/AppText";
import { IconColorGrid, LucideIconGrid } from "../../threads/IconColorGrids";

/** The icons the design offers first; the search reaches the rest. */
const PIN_CLASS_ICONS = [
  "flag",
  "siren",
  "target",
  "calendar-clock",
  "flame",
  "bell",
  "star",
  "zap",
  "pin",
  "folder",
  "terminal",
  "cloud",
];

export function PinClassIconFields(props: {
  readonly value: Pick<PinTagDefinition, "icon" | "color">;
  readonly onChange: (patch: Partial<Pick<PinTagDefinition, "icon" | "color">>) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const { icon, color } = props.value;
  const suggested = PIN_CLASS_ICONS.includes(icon) ? PIN_CLASS_ICONS : [icon, ...PIN_CLASS_ICONS];
  return (
    <>
      <IconColorGrid value={color} onChange={(next) => props.onChange({ color: next })} />
      <AppTextInput
        className="min-h-12 rounded-xl bg-subtle px-4 text-base"
        autoCorrect={false}
        autoCapitalize="none"
        accessibilityLabel={gt`Search icons`}
        placeholder={gt`Search icons`}
        value={search}
        onChangeText={setSearch}
      />
      <LucideIconGrid
        names={search.trim() === "" ? suggested : groupIconNames(search)}
        value={icon}
        color={color}
        onChange={(next) => props.onChange({ icon: next })}
      />
    </>
  );
}
