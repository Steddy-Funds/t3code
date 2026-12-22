import { formatPercent } from "@t3tools/client-runtime/state/machineFormat";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { cn } from "../../lib/cn";
import { BurnRate } from "../BurnRate";
import { AppText as Text } from "../ui/AppText";
import { MachineCard } from "./MachineCard";
import { SegmentBar } from "./SegmentBar";

export const UNMEASURED = "-";

interface FleetMeter {
  readonly percent: number;
  /** In place of the percent, such as used of total. */
  readonly text?: string;
}

export interface FleetCardProps {
  readonly icon: ReactNode;
  readonly name: string;
  /** What it is, beside the name, where the icon doesn't say. */
  readonly kind?: string;
  /** Why it stands where it stands: its load, its trouble, when it was seen. */
  readonly state: string | null;
  /** "stale" dims a card whose numbers are old or missing. */
  readonly tone: "ok" | "stressed" | "stale";
  /** Null, here and below, is unmeasured. */
  readonly cpu: FleetMeter | null;
  readonly memory: FleetMeter | null;
  readonly detail: ReactNode;
  readonly burnRate: number;
  readonly threads: number;
  readonly onPress: (() => void) | null;
}

/** One thing that runs work: a machine or a sandbox. */
export function FleetCard(props: FleetCardProps) {
  const gt = useGT();
  const { onPress, tone, threads } = props;
  const stressed = tone === "stressed";
  const card = (
    <MachineCard tone={stressed ? "danger" : "plain"} className="gap-1.5">
      <View className="flex-row flex-wrap items-center gap-x-2">
        {props.icon}
        <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text className="min-w-0 shrink font-t3-bold text-foreground" numberOfLines={1}>
            {props.name}
          </Text>
          {props.kind === undefined ? null : (
            <Text className="text-xs text-foreground-muted">{props.kind}</Text>
          )}
        </View>
        {props.state === null ? null : (
          <Text
            className={cn(
              "text-xs font-t3-medium tabular-nums",
              stressed ? "text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {props.state}
          </Text>
        )}
      </View>
      <View className="flex-row gap-3">
        <Meter name="CPU" meter={props.cpu} stressed={stressed} />
        <Meter
          name={gt({ context: "short for memory" })`Mem`}
          meter={props.memory}
          stressed={stressed}
        />
      </View>
      <View className="flex-row items-center gap-2">
        <View className="min-w-0 flex-1">{props.detail}</View>
        <BurnRate rate={props.burnRate} />
        <Text className="text-xs tabular-nums text-foreground-muted">
          {gt({ context: "short for threads" })`${{ threads }} thr`}
        </Text>
      </View>
    </MachineCard>
  );
  const dim = tone === "stale" && "opacity-60";
  return onPress === null ? (
    <View className={cn(dim)}>{card}</View>
  ) : (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      className={cn("active:opacity-70", dim)}
    >
      {card}
    </Pressable>
  );
}

function Meter(props: {
  readonly name: string;
  readonly meter: FleetMeter | null;
  readonly stressed: boolean;
}) {
  const { meter } = props;
  return (
    <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
      <Text className="text-xs text-foreground-muted">{props.name}</Text>
      {meter === null ? null : (
        <View className="min-w-0 flex-1">
          <SegmentBar percent={meter.percent} tripped={props.stressed} />
        </View>
      )}
      <Text className="text-xs tabular-nums text-foreground">
        {meter === null ? UNMEASURED : (meter.text ?? formatPercent(meter.percent))}
      </Text>
    </View>
  );
}
