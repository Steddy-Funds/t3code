import { useGT } from "gt-react";
import { WifiOffIcon } from "lucide-react";

import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../ui/button";
import { useMailboxAway } from "./useMailboxAway";

export function MailboxAwayNotice() {
  const gt = useGT();
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const away = useMailboxAway();
  if (away === null) return null;
  return (
    <div
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-2.5 text-xs"
    >
      <WifiOffIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {away.away === "offline" ? gt`The mailbox is offline` : gt`The mailbox is reconnecting`}
      </span>
      <Button size="xs" variant="ghost" onClick={() => void retryNow(away.environmentId)}>
        {gt`Retry now`}
      </Button>
    </div>
  );
}
