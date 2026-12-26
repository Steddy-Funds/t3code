import { useGT, useMessages } from "gt-react";
import { ClockIcon, Undo2Icon } from "lucide-react";

import { useNowMinuteMs } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { formatUpcomingTimestamp } from "~/timestampFormat";

import { Button } from "../ui/button";
import { useOpenMailId } from "./MailQueue";
import { useNewestHeldMail } from "./mailSend";
import { useUndoMail } from "./useUndoMail";

export function MailUndoNotice() {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const now = useNowMinuteMs();
  const openMailId = useOpenMailId();
  const held = useNewestHeldMail(openMailId);
  const { undoing, undo } = useUndoMail();
  if (held === null) return null;
  const Icon = held.kind === "delay" ? ClockIcon : Undo2Icon;
  const isBundle = held.kind !== "delay" && held.items !== undefined && held.items.length > 1;
  const count = held.kind !== "delay" ? (held.items?.length ?? 1) : 1;
  const said = held.kind === "reply" ? (held.reply.action?.label ?? held.reply.text.trim()) : null;
  const text =
    held.kind === "delay"
      ? gt`Put off until ${{ when: formatUpcomingTimestamp(held.until, timestampFormat, now, undefined, m) }}`
      : held.kind === "done"
        ? isBundle
          ? gt`Done (${{ count }})`
          : gt({ context: "the mail was closed" })`Done`
        : isBundle
          ? held.label
            ? gt`Sent "${{ label: held.label }}"`
            : gt`Sent to ${{ count }} mails`
          : !said
            ? gt({ context: "the reply went" })`Sent`
            : gt`Sent "${{ label: said }}"`;
  return (
    <div
      role="status"
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-background py-1 pr-1 pl-2.5 text-xs"
    >
      <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <Button size="xs" variant="ghost" disabled={undoing} onClick={() => void undo(held)}>
        {gt`Undo`}
      </Button>
    </div>
  );
}
