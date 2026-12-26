import type { MailId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Undo2Icon } from "lucide-react";

import { Button } from "../ui/button";
import { useNewestHeldMail } from "./mailSend";
import { useUndoMail } from "./useUndoMail";

export function MailUndoNotice({
  onUndone,
}: {
  onUndone?: ((mailId: MailId) => void) | undefined;
}) {
  const gt = useGT();
  const held = useNewestHeldMail();
  const { undoing, undo } = useUndoMail({ onUndone });
  if (held === null) return null;
  const said = held.reply?.action?.label ?? held.reply?.text.trim();
  return (
    <div
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-2.5 text-xs"
    >
      <Undo2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">
        {held.messageId === null
          ? gt({ context: "the mail was closed" })`Done`
          : !said
            ? gt({ context: "the reply went" })`Sent`
            : gt`Sent "${{ label: said }}"`}
      </span>
      <Button size="xs" variant="ghost" disabled={undoing} onClick={() => void undo(held)}>
        {gt`Undo`}
      </Button>
    </div>
  );
}
