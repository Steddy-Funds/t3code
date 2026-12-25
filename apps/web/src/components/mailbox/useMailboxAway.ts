import { useEnvironmentStateHeldFor } from "~/hooks/useEnvironmentDisconnectDelay";
import { useMailboxState } from "~/state/mailbox";

import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";

export function useMailboxAway() {
  const mailbox = useMailboxState();
  const away = mailbox.state === "ready" && mailbox.away !== null ? mailbox : null;
  const isAwayForLong = useEnvironmentStateHeldFor(
    away?.environmentId ?? null,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  return isAwayForLong ? away : null;
}
