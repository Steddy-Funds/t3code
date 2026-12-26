import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type MailId,
  type MailScope,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { mailboxEnvironment } from "~/state/mailbox";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";

export function useMailScopeAction({
  environmentId,
  mailId,
  onChanged,
}: {
  environmentId: EnvironmentId;
  mailId: MailId;
  onChanged?: ((scope: MailScope) => void) | undefined;
}) {
  const gt = useGT();
  const canChangeScope = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setScopeCommand = useAtomCommand(mailboxEnvironment.setScope, { reportFailure: false });
  const [isChangingScope, setIsChangingScope] = useState(false);

  const changeScope = async (scope: MailScope) => {
    if (!canChangeScope || isChangingScope) return;
    setIsChangingScope(true);
    const result = await setScopeCommand({
      environmentId,
      input: { mailId, scope },
    });
    setIsChangingScope(false);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title:
          scope === "global"
            ? gt`Could not escalate to global mailbox`
            : gt`Could not move to thread mailbox`,
        description: error instanceof Error ? error.message : gt`An error occurred.`,
      });
      return;
    }
    toastManager.add({
      type: "success",
      title: scope === "global" ? gt`Escalated to global mailbox` : gt`Moved to thread mailbox`,
    });
    onChanged?.(scope);
  };

  return {
    canChangeScope,
    isChangingScope,
    escalateToGlobal: () => void changeScope("global"),
    demoteToThread: () => void changeScope("thread"),
  };
}
