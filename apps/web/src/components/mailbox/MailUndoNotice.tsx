import { useGT } from "gt-react";
import { Undo2Icon } from "lucide-react";

import { Button } from "../ui/button";
import { useNewestHeldMail } from "./mailSend";
import { useUndoMail } from "./useUndoMail";

export function MailUndoNotice() {
  const gt = useGT();
  const held = useNewestHeldMail();
  const { undoing, undo } = useUndoMail();
  if (held === null) return null;

  const isBundle = held.items !== undefined && held.items.length > 1;
  const count = held.items?.length ?? 1;
  const isDone = isBundle
    ? held.items!.every(({ messageId }) => messageId === null)
    : held.messageId === null;
  const said = held.reply?.action?.label ?? held.reply?.text.trim();

  const statusText = isBundle
    ? isDone
      ? gt`Done (${{ count }})`
      : held.label
        ? gt`Sent "${{ label: held.label }}"`
        : gt`Sent to ${{ count }} mails`
    : isDone
      ? gt({ context: "the mail was closed" })`Done`
      : !said
        ? gt({ context: "the reply went" })`Sent`
        : gt`Sent "${{ label: said }}"`;

  return (
    <div
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-2.5 text-xs"
    >
      <Undo2Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{statusText}</span>
      <Button size="xs" variant="ghost" disabled={undoing} onClick={() => void undo(held)}>
        {gt`Undo`}
      </Button>
    </div>
  );
}
