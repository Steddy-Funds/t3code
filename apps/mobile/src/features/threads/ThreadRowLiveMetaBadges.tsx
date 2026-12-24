import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { showsAgentBadge } from "@t3tools/client-runtime/state/thread-shelves";
import type { AgentTreeSummary } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { part, plural, useGT } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useTreeBurnRate } from "../../state/tokenBurnRates";
import { selectedThreadRowColors } from "./thread-list-row-appearance";

/** A row's burn rate, left of its running agent count. */
export function ThreadRowLiveMetaBadges(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly agents: AgentTreeSummary;
  readonly fullLineage: boolean;
  readonly selected: boolean;
  readonly mutedForegroundClassName: string;
  readonly mutedIconTintClassName: string;
  readonly onOpenAgents: () => void;
}) {
  const gt = useGT();
  const ref = useMemo(
    () => scopeThreadRef(props.environmentId, props.threadId),
    [props.environmentId, props.threadId],
  );
  const burnRate = useTreeBurnRate(ref);
  const { agents } = props;
  const showBurn = agents.live > 0 && burnRate > 0;
  const showAgents = showsAgentBadge(agents, props.fullLineage);
  if (!showBurn && !showAgents) return null;

  const formattedBurn = showBurn ? formatTokens(burnRate) : null;
  // Lineage reads muted once every agent below the thread is idle.
  const agentsActive = !props.fullLineage || agents.descendantsLive > 0;
  const agentCountText = props.fullLineage ? `${agents.live}/${agents.size}` : String(agents.live);
  const agentLabel = props.fullLineage
    ? gt`${{ live: agents.live }} of ${{ size: agents.size }} agents working`
    : gt`${plural({ count: agents.live }, { one: part`${{ count: agents.live }} agent working`, other: part`${{ count: agents.live }} agents working` })}`;
  const offlineLabel =
    agents.unreachable > 0
      ? gt`${plural({ count: agents.unreachable }, { one: part`${{ count: agents.unreachable }} agent offline`, other: part`${{ count: agents.unreachable }} agents offline` })}`
      : null;

  return (
    <View className="flex-row items-center gap-2">
      {formattedBurn ? (
        <View
          accessible
          accessibilityLabel={gt`${{ rate: formattedBurn }} tokens per minute`}
          className="flex-row items-center gap-0.5"
        >
          <SymbolView
            name="flame"
            size={12}
            tintColorClassName={
              props.selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : "accent-warning-foreground"
            }
            type="monochrome"
          />
          <Text
            className={cn(
              "text-xs tabular-nums",
              props.selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : props.mutedForegroundClassName,
            )}
          >
            {`${formattedBurn}/m`}
          </Text>
        </View>
      ) : null}
      {showAgents ? (
        <Pressable
          // Padding cancelled by negative margin grows the touch target into
          // the row padding without moving the badge.
          className="-m-2.5 flex-row items-center gap-0.5 p-2.5"
          accessibilityRole="button"
          accessibilityLabel={offlineLabel === null ? agentLabel : `${agentLabel}, ${offlineLabel}`}
          accessibilityHint={gt`Shows this thread's agents`}
          onPress={props.onOpenAgents}
          // Handle long-press so opening the iOS row menu cannot also open the sheet on release.
          onLongPress={() => undefined}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView
            name="robot"
            size={12}
            tintColorClassName={
              props.selected
                ? selectedThreadRowColors.mutedIconTintClassName
                : agentsActive
                  ? "accent-info-foreground"
                  : props.mutedIconTintClassName
            }
            type="monochrome"
          />
          <Text
            className={cn(
              "text-xs tabular-nums",
              props.selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : agentsActive
                  ? "text-info-foreground"
                  : props.mutedForegroundClassName,
            )}
          >
            {agentCountText}
          </Text>
          {offlineLabel === null ? null : (
            <SymbolView
              name="wifi.slash"
              size={12}
              tintColorClassName={
                props.selected
                  ? selectedThreadRowColors.mutedIconTintClassName
                  : props.mutedIconTintClassName
              }
              type="monochrome"
            />
          )}
        </Pressable>
      ) : null}
    </View>
  );
}
