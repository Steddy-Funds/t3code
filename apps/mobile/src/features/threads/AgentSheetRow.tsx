import { useGT, useMessages } from "gt-react-native";
import { AuthOrchestrationOperateScope, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { threadPromotionAction } from "@t3tools/client-runtime/state/threads";
import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useQuietThreadShell } from "../../state/entities";
import { Menu } from "../../components/ui/Menu";
import { SymbolView } from "../../components/ui/AppSymbol";
import { changeThreadPromotion } from "./threadPromotion";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import type { SubagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import type { OpenAgentThread } from "./useOpenAgentThread";

const MAX_INDENT_DEPTH = 5;
const INDENT_STEP_PX = 16;

export function AgentSheetRow(props: {
  readonly target: SubagentThreadTarget | null;
  readonly title?: string | null;
  readonly onOpen: OpenAgentThread;
  readonly depth?: number;
  readonly body: ReactNode;
  readonly thread: OrchestrationV2ThreadShell | null;
  readonly trailing?: ReactNode;
  readonly readOnlyHint?: string;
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
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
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
      {target ? <AgentPromotionMenu target={target} thread={props.thread} /> : null}
    </View>
  );
}

export function AgentPromotionMenu({
  target,
  thread,
}: {
  readonly target: SubagentThreadTarget;
  readonly thread: OrchestrationV2ThreadShell | null;
}) {
  const m = useMessages();
  const canOperate = useEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope);
  const remote = useQuietThreadShell(thread === null && !target.linked ? target : null);
  const shell = thread ?? remote?.source;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(target.environmentId),
    (config) => config?.environment.capabilities.threadPromotion,
  );
  const action =
    shell && canOperate && !target.linked ? threadPromotionAction(shell, supported, m) : null;
  if (!action) return null;
  return (
    <Menu
      accessibilityLabel={action.label}
      actions={[
        {
          id: action.id,
          title: action.label,
          image: action.id === "promote" ? "arrow.up" : "arrow.down",
        },
      ]}
      onPressAction={() => void changeThreadPromotion(target, action.id)}
    >
      <View className="size-11 items-center justify-center">
        <SymbolView name="ellipsis" size={18} tintColorClassName="accent-foreground-muted" />
      </View>
    </Menu>
  );
}
