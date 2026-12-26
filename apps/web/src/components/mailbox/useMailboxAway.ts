import {
  MAILBOX_AWAY_GRACE_MS,
  mailboxAwayTarget,
} from "@t3tools/client-runtime/state/mailbox";
import { useGT } from "gt-react";

import { useEnvironmentStateHeldFor } from "~/hooks/useEnvironmentDisconnectDelay";
import { useMailboxState } from "~/state/mailbox";

export function useMailboxAway() {
  const gt = useGT();
  const away = mailboxAwayTarget(useMailboxState());
  const isAwayForLong = useEnvironmentStateHeldFor(
    away?.environmentId ?? null,
    MAILBOX_AWAY_GRACE_MS,
  );
  if (away === null || !isAwayForLong) return null;
  return {
    environmentId: away.environmentId,
    says: away.away === "offline" ? gt`The mailbox is offline` : gt`The mailbox is reconnecting`,
  };
}
