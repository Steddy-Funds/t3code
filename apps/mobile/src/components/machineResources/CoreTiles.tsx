import {
  CLUSTER_HISTORY_MS,
  type ClusterMachine,
} from "@t3tools/client-runtime/state/machineCluster";
import {
  coreTilePaths,
  layoutCoreTiles,
  TILE_NAME_HEIGHT,
} from "@t3tools/client-runtime/state/machineCoreTiles";
import { Pressable, View } from "react-native";
import Svg from "react-native-svg";

import { cn } from "../../lib/cn";
import { AppText as Text } from "../ui/AppText";
import { ThemedPath } from "./ThemedPath";

/**
 * Every core of the cluster as a tile, grouped by machine. All tiles are one drawing; over it lies
 * one element a machine, which names it, opens it and is all a screen reader hears.
 */
export function CoreTiles(props: {
  readonly machines: ReadonlyArray<ClusterMachine>;
  readonly nowMs: number;
  readonly width: number;
  readonly describe: (machine: ClusterMachine) => string;
  readonly opens: (id: string) => (() => void) | null;
}) {
  const { machines, width } = props;
  const layout = layoutCoreTiles(
    machines.map(({ perCore }) => perCore.length),
    width,
  );
  const { height } = layout;
  const paths = coreTilePaths(layout, machines, {
    nowMs: props.nowMs,
    spanMs: CLUSTER_HISTORY_MS,
  });
  return (
    // The drawing counts from the left, whatever the app's direction.
    <View style={{ height, direction: "ltr" }}>
      <Svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
        <ThemedPath
          d={paths.outline}
          colorClassName="accent-border"
          stroke="currentColor"
          fill="none"
        />
        <ThemedPath
          d={paths.normal.area}
          colorClassName="accent-primary"
          fill="currentColor"
          opacity={0.4}
        />
        <ThemedPath
          d={paths.normal.line}
          colorClassName="accent-primary"
          stroke="currentColor"
          fill="none"
        />
        <ThemedPath
          d={paths.stressed.area}
          colorClassName="accent-danger-foreground"
          fill="currentColor"
          opacity={0.4}
        />
        <ThemedPath
          d={paths.stressed.line}
          colorClassName="accent-danger-foreground"
          stroke="currentColor"
          fill="none"
        />
      </Svg>
      {machines.map((machine, index) => {
        const group = layout.groups[index]!;
        const onPress = props.opens(machine.id);
        return (
          <Pressable
            key={machine.id}
            accessible
            accessibilityRole={onPress === null ? "image" : "button"}
            accessibilityLabel={props.describe(machine)}
            disabled={onPress === null}
            onPress={onPress ?? undefined}
            className="absolute active:opacity-60"
            style={{
              left: group.x,
              top: group.y - TILE_NAME_HEIGHT,
              width: group.width,
              height: group.height + TILE_NAME_HEIGHT,
            }}
          >
            <Text
              className={cn(
                "text-2xs",
                machine.stressed ? "text-danger-foreground" : "text-foreground-muted",
              )}
              maxFontSizeMultiplier={1}
              numberOfLines={1}
            >
              {machine.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
