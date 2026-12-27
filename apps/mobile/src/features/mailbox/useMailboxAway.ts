import { deadlineAfter } from "@t3tools/client-runtime/clock";
import {
  MAILBOX_AWAY_GRACE_MS,
  type MailboxAwayTarget,
  mailboxAwayTarget,
  mailboxReadyAway,
} from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { useDeadlinePassed } from "../../lib/clock";
import { useEnvironmentConnection } from "../../state/presentation";
import { type MailboxState, useMailboxState } from "./mailboxState";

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

function awayTargetFor(
  environmentId: EnvironmentId | undefined,
  mailbox: MailboxState,
  connection: ReturnType<typeof useEnvironmentConnection>["connection"],
): MailboxAwayTarget | null {
  if (environmentId === undefined) return mailboxAwayTarget(mailbox);
  if (connection !== null) {
    const ready = mailboxReadyAway(connection.phase);
    if (ready !== null) {
      return ready.away === null ? null : { environmentId, away: ready.away };
    }
  }
  const selected = mailboxAwayTarget(mailbox);
  return selected !== null && selected.environmentId === environmentId ? selected : null;
}

export function useMailboxAway(environmentId?: EnvironmentId) {
  const gt = useGT();
  const mailbox = useMailboxState();
  const { connection } = useEnvironmentConnection(environmentId ?? null);
  const target = awayTargetFor(environmentId, mailbox, connection);
  const isAwayForLong = useHeldEnvironmentId(target?.environmentId ?? null, MAILBOX_AWAY_GRACE_MS);
  if (target === null || !isAwayForLong) return null;
  return {
    environmentId: target.environmentId,
    says: target.away === "offline" ? gt`The mailbox is offline` : gt`The mailbox is reconnecting`,
  };
}
