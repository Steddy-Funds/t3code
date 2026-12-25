import { useGT } from "gt-react";
import { WifiOffIcon } from "lucide-react";

import { environmentCatalog } from "~/connection/catalog";
import { useEnvironmentStateHeldFor } from "~/hooks/useEnvironmentDisconnectDelay";
import { useMailboxState } from "~/state/mailbox";
import { useAtomCommand } from "~/state/use-atom-command";

import { ENVIRONMENT_RECONNECT_WARNING_GRACE_MS } from "../ChatView.logic";
import { Button } from "../ui/button";

export function MailboxAwayNotice() {
  const gt = useGT();
  const mailbox = useMailboxState();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const away = mailbox.state === "ready" && mailbox.away !== null ? mailbox : null;
  const isAwayForLong = useEnvironmentStateHeldFor(
    away?.environmentId ?? null,
    ENVIRONMENT_RECONNECT_WARNING_GRACE_MS,
  );
  if (away === null || !isAwayForLong) return null;
  return (
    <div
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-2.5 text-xs"
    >
      <WifiOffIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {away.away === "offline"
          ? gt`${{ environment: away.name }} is offline`
          : gt`${{ environment: away.name }} is reconnecting`}
      </span>
      <Button size="xs" variant="ghost" onClick={() => void retryNow(away.environmentId)}>
        {gt`Retry now`}
      </Button>
    </div>
  );
}
