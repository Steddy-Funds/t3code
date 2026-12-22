import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { selectWorkspaceDetail } from "../../features/layout/workspace/workspace-detail-selection";
import { cn } from "../../lib/cn";
import { AppText as Text } from "../ui/AppText";
import { MachineCard, MachineCardTitle } from "./MachineCard";
import { machineThreadsAtom } from "./machineSheetState";

const STATE_CLASS_NAMES = {
  queued: "text-foreground-muted",
  working: "text-adaptive-sky-600-400",
  paused: "text-warning-foreground",
} as const;

/** The threads at work on this machine; a row closes the sheet and opens its thread. */
export function MachineThreads(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const threads = useAtomValue(machineThreadsAtom(props.environmentId));
  if (threads.length === 0) return null;
  const paused = threads.filter((thread) => thread.state === "paused").length;
  const running = threads.length - paused;
  const stateLabels = {
    queued: gt({ context: "agent status" })`Queued`,
    working: gt({ context: "agent status" })`Working`,
    paused: gt`Paused for load`,
  };
  return (
    <MachineCard className="pb-1">
      <MachineCardTitle
        title={gt`Threads on this machine`}
        detail={
          paused === 0
            ? gt`${{ running }} running`
            : gt`${{ running }} running, ${{ paused }} paused`
        }
      />
      {threads.map((thread, index) => (
        <Pressable
          key={thread.id}
          accessibilityRole="button"
          onPress={() => {
            props.onClose();
            navigation.dispatch(
              selectWorkspaceDetail({
                name: "Thread",
                params: { environmentId: props.environmentId, threadId: thread.id },
              }),
            );
          }}
          className={cn(
            "min-h-[44px] flex-row items-center gap-3 active:opacity-70",
            index > 0 && "border-t border-border",
          )}
        >
          <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
            {thread.title}
          </Text>
          <Text className={cn("text-xs font-t3-medium", STATE_CLASS_NAMES[thread.state])}>
            {stateLabels[thread.state]}
          </Text>
        </Pressable>
      ))}
    </MachineCard>
  );
}
