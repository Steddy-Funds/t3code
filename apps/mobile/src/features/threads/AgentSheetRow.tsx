import type { EnvironmentId, OrchestrationV2Subagent } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SubagentStopButton } from "./SubagentStopButton";
import type { SubagentThreadTarget } from "./threadAgentsPresentation";
import type { OpenAgentThread } from "./useOpenAgentThread";

const MAX_INDENT_DEPTH = 5;
const INDENT_STEP_PX = 16;

export function AgentSheetRow(props: {
  readonly target: SubagentThreadTarget | null;
  readonly title?: string | null;
  readonly onOpen: OpenAgentThread;
  readonly depth?: number;
  readonly body: ReactNode;
  readonly trailing?: ReactNode;
  readonly readOnlyHint?: string;
  readonly stop?: {
    readonly environmentId: EnvironmentId;
    readonly subagent: OrchestrationV2Subagent;
  };
}) {
  const gt = useGT();
  const { target } = props;
  const indent = props.depth ? Math.min(props.depth, MAX_INDENT_DEPTH) * INDENT_STEP_PX : 0;

  const row = (
    <View
      className="flex-row items-center gap-2 py-3.5"
      style={indent > 0 ? { paddingLeft: indent } : undefined}
    >
      <View className="min-w-0 flex-1">{props.body}</View>
      {props.trailing}
    </View>
  );

  const content =
    target === null ? (
      <View accessible className="min-w-0 flex-1" accessibilityHint={props.readOnlyHint}>
        {row}
      </View>
    ) : (
      <Pressable
        accessibilityRole="link"
        accessibilityHint={
          target.linked === undefined
            ? gt("Opens this agent's thread")
            : gt("Opens a read-only view of this agent's thread on {label}", {
                label: target.linked.label,
              })
        }
        onPress={() => props.onOpen(target, props.title ?? null)}
        className="min-w-0 flex-1 active:opacity-70"
      >
        {row}
      </Pressable>
    );

  return (
    <View className="flex-row items-center">
      {content}
      {props.stop ? (
        <SubagentStopButton
          environmentId={props.stop.environmentId}
          subagent={props.stop.subagent}
        />
      ) : null}
    </View>
  );
}
