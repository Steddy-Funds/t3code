import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import { mailboxStateAtom } from "../mailbox/mailboxState";
import { isBudgetAlertHandledByMailbox } from "./foregroundNotificationBehavior";

export function connectedMailboxEnvironmentId(
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): EnvironmentId | null {
  const mailbox = registry.get(mailboxStateAtom);
  return mailbox.state === "ready" && mailbox.away === null ? mailbox.environmentId : null;
}

export function isForegroundThreadBudgetAlertHandledByMailbox(
  ref: {
    readonly environmentId: string;
    readonly threadId: string;
  },
  registry: AtomRegistry.AtomRegistry = appAtomRegistry,
): boolean {
  const mailboxId = connectedMailboxEnvironmentId(registry);
  if (mailboxId === null) return false;
  const environmentId = EnvironmentId.make(ref.environmentId);
  const shell = registry.get(environmentShell.stateValueAtom(environmentId));
  if (shell.status !== "live" || Option.isNone(shell.snapshot)) return false;
  const threadId = ThreadId.make(ref.threadId);
  const thread = shell.snapshot.value.threads.find((candidate) => candidate.id === threadId);
  if (thread === undefined) return false;
  const pending = registry
    .get(environmentThreadShells.pendingSubagentRequestsAtom(environmentId))
    .get(threadId);
  return isBudgetAlertHandledByMailbox({
    thread,
    pendingSubagentRequest:
      pending === undefined
        ? null
        : {
            requestId: pending.id,
            updatedAt: Option.getOrElse(DateTime.make(pending.createdAt), () => thread.updatedAt),
            waitsForInput: pending.kind === "user_input",
          },
    connectedMailboxEnvironmentId: mailboxId,
  });
}
