import { useAtomValue } from "@effect/atom-react";
import { threadPromotionAction } from "@t3tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { ArrowUpFromLineIcon, CornerDownRightIcon } from "lucide-react";

import { useThreadPromotion } from "../hooks/useThreadPromotion";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function ThreadPromotionButton({
  environmentId,
  thread,
}: {
  readonly environmentId: EnvironmentId;
  readonly thread: OrchestrationV2ThreadShell;
}) {
  const m = useMessages();
  const changePromotion = useThreadPromotion();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.threadPromotion,
  );
  const action = threadPromotionAction(thread, supported, m);
  if (!action) return null;
  const Icon = action.id === "promote" ? ArrowUpFromLineIcon : CornerDownRightIcon;
  return (
    <SharedTooltipTrigger
      label={action.label}
      render={
        <Button
          variant="ghost"
          size="icon-micro"
          className="relative shrink-0"
          data-subagent-action=""
          aria-label={action.label}
          disabled={!canOperate}
          onClick={(event) => {
            event.stopPropagation();
            void changePromotion({ environmentId, threadId: thread.id }, action.id);
          }}
        >
          <Icon aria-hidden className="size-3.5" />
        </Button>
      }
    />
  );
}
