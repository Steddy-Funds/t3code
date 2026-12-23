import type { ClusterMachine } from "@t3tools/client-runtime/state/machineCluster";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText as Text } from "../ui/AppText";

const GIB = 1024 ** 3;
const GAP = 4;
/** Narrower than this, "44/64G" would be cut short. */
const NUMBER_WIDTH = 44;

/**
 * One block a machine, as wide as its share of the cluster's memory and as full as its memory is.
 * The tiles' elements already read this to a screen reader.
 */
export function MemoryBlocks(props: {
  readonly machines: ReadonlyArray<ClusterMachine>;
  readonly width: number;
}) {
  const blocks = props.machines.flatMap(({ id, stressed, memory }) =>
    memory === null ? [] : [{ id, stressed, ...memory }],
  );
  const whole = blocks.reduce((sum, { total }) => sum + total, 0);
  const room = props.width - GAP * (blocks.length - 1);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row"
      style={{ gap: GAP, direction: "ltr" }}
    >
      {blocks.map(({ id, stressed, used, total }) => (
        <View key={id} className="min-w-1.5 basis-0 gap-0.5" style={{ flexGrow: total / GIB }}>
          <Text
            className={cn(
              "text-2xs tabular-nums",
              stressed ? "text-danger-foreground" : "text-foreground-muted",
            )}
            maxFontSizeMultiplier={1}
            numberOfLines={1}
          >
            {(room * total) / whole < NUMBER_WIDTH
              ? ""
              : `${Math.round(used / GIB)}/${Math.round(total / GIB)}G`}
          </Text>
          <View className="h-5 justify-end overflow-hidden rounded-sm border border-border">
            <View
              className={cn(
                "border-t",
                stressed
                  ? "border-danger-foreground bg-danger-foreground/40"
                  : "border-primary bg-primary/40",
              )}
              style={{ height: `${Math.min(1, used / total) * 100}%` }}
            />
          </View>
        </View>
      ))}
    </View>
  );
}
