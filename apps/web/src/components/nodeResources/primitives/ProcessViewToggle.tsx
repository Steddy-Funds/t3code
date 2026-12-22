import { type Msg, msg, useGT, useMessages } from "gt-react";
import { ToggleGroup, ToggleGroupItem } from "~/components/ui/toggle-group";

export type ProcessViewMode = "raw" | "tree" | "grouped";

const MODES: ReadonlyArray<{ readonly value: ProcessViewMode; readonly label: string | Msg }> = [
  { value: "raw", label: msg("Flat") },
  { value: "tree", label: msg("Tree") },
  { value: "grouped", label: msg("Grouped") },
];

function isProcessViewMode(value: unknown): value is ProcessViewMode {
  return MODES.some((mode) => mode.value === value);
}

/** Raw list, process tree, or one row per group. Always one mode selected. */
export function ProcessViewToggle({
  value,
  onValueChange,
}: {
  readonly value: ProcessViewMode;
  readonly onValueChange: (mode: ProcessViewMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <ToggleGroup
      aria-label={gt`Process view`}
      variant="segmented"
      value={[value]}
      onValueChange={(next) => {
        const mode = next[0];
        if (isProcessViewMode(mode)) onValueChange(mode);
      }}
    >
      {MODES.map((mode) => (
        <ToggleGroupItem key={mode.value} value={mode.value}>
          {m(mode.label)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
