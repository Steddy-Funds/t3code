import { useGT } from "gt-react";
import { MailCheckIcon, MailIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function MailAndSettleToggle(props: {
  readonly armed: boolean;
  readonly compact: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const label = gt`Mail & settle`;
  const tooltip = props.armed
    ? gt`Armed for next send; replies to the mail reopen this thread.`
    : gt`Sends the answer to your mailbox when done; replies reopen this thread.`;

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant={props.armed ? "primary-outline" : "ghost-muted"}
          size={props.compact ? "icon-sm" : "compact"}
          aria-pressed={props.armed}
          aria-label={label}
          disabled={props.disabled}
          data-chat-mail-and-settle-toggle="true"
          data-armed={props.armed ? "true" : "false"}
          onPointerDown={(event) => event.preventDefault()}
          onClick={props.onToggle}
        />
      }
      label={tooltip}
    >
      {props.armed ? <MailCheckIcon aria-hidden /> : <MailIcon aria-hidden />}
      {props.compact ? null : <span>{label}</span>}
    </SharedTooltipTrigger>
  );
}
