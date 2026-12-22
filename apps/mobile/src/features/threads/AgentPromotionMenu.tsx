import { useMessages } from "gt-react-native";
import { AuthOrchestrationOperateScope, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { threadPromotionAction } from "@t3tools/client-runtime/state/threads";
import type { SubagentThreadTarget } from "@t3tools/client-runtime/state/thread-subagents";
import { useAtomValue } from "@effect/atom-react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useQuietThreadShell } from "../../state/entities";
import { changeThreadPromotion } from "./threadPromotion";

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
      onPressAction={() => void changeThreadPromotion(m, target, action.id)}
    >
      <View className="size-11 items-center justify-center">
        <SymbolView name="ellipsis" size={18} tintColorClassName="accent-foreground-muted" />
      </View>
    </Menu>
  );
}
