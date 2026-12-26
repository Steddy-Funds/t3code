import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { MAILBOX_AWAY_GRACE_MS, mailboxAwayTarget } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { useDeadlinePassed } from "../../lib/clock";
import { useMailboxState } from "./mailboxState";

function useHeldEnvironmentId(environmentId: EnvironmentId | null, delayMs: number): boolean {
  const [held, setHeld] = useState(() => ({
    environmentId,
    deadline: deadlineAfter(delayMs),
  }));
  if (held.environmentId !== environmentId) {
    setHeld({ environmentId, deadline: deadlineAfter(delayMs) });
  }
  const elapsed = useDeadlinePassed(held.environmentId === null ? null : held.deadline);
  return environmentId !== null && held.environmentId === environmentId && elapsed;
}

export function useMailboxAway() {
  const gt = useGT();
  const away = mailboxAwayTarget(useMailboxState());
  const isAwayForLong = useHeldEnvironmentId(away?.environmentId ?? null, MAILBOX_AWAY_GRACE_MS);
  if (away === null || !isAwayForLong) return null;
  return {
    environmentId: away.environmentId,
    says: away.away === "offline" ? gt`The mailbox is offline` : gt`The mailbox is reconnecting`,
  };
}
