import { useGT } from "gt-react";

import { useEnvironmentStateHeldFor } from "~/hooks/useEnvironmentDisconnectDelay";
import { useMailboxState } from "~/state/mailbox";

import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";

export function useMailboxAway() {
  const gt = useGT();
  const mailbox = useMailboxState();
  const away = mailbox.state === "ready" && mailbox.away !== null ? mailbox : null;
  const isAwayForLong = useEnvironmentStateHeldFor(
    away?.environmentId ?? null,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  if (away === null || !isAwayForLong) return null;
  return {
    environmentId: away.environmentId,
    says: away.away === "offline" ? gt`The mailbox is offline` : gt`The mailbox is reconnecting`,
  };
}
