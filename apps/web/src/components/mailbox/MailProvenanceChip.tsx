import { isEscalatedMail } from "@t3tools/client-runtime/state/mailbox";
import type { MailSummary } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import { cn } from "~/lib/utils";

import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { MailThreadLink, useMailThread } from "./MailThreadLink";

export function MailProvenanceChip({
  mail,
  interactive = false,
  className,
}: {
  mail: Pick<MailSummary, "scope" | "rootThread" | "escalation">;
  interactive?: boolean;
  className?: string | undefined;
}) {
  if (!isEscalatedMail(mail) || mail.rootThread === undefined || mail.escalation === undefined) {
    return null;
  }
  return (
    <MailProvenanceChipInner
      rootThread={mail.rootThread}
      escalation={mail.escalation}
      interactive={interactive}
      className={className}
    />
  );
}

function MailProvenanceChipInner({
  rootThread,
  escalation,
  interactive,
  className,
}: {
  rootThread: NonNullable<MailSummary["rootThread"]>;
  escalation: NonNullable<MailSummary["escalation"]>;
  interactive: boolean;
  className?: string | undefined;
}) {
  const gt = useGT();
  const { title, isInThisApp } = useMailThread(rootThread);
  const actor = escalation.by === "agent" ? gt`Escalated by agent` : gt`Escalated by you`;
  const tooltip = escalation.reason === undefined ? actor : `${actor} · ${escalation.reason}`;
  const chipClassName = cn(
    "inline-flex max-w-44 shrink-0 items-center gap-1 rounded-sm border border-border/70 bg-muted/70 px-1.5 text-2xs leading-4.5 whitespace-nowrap text-muted-foreground",
    interactive && isInThisApp && "transition-colors hover:border-border hover:text-foreground",
    className,
  );
  const content = (
    <>
      <ArrowUpRightIcon aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{title}</span>
    </>
  );

  if (interactive && isInThisApp) {
    return (
      <SharedTooltipTrigger
        label={tooltip}
        render={
          <MailThreadLink
            thread={rootThread}
            className={cn(
              chipClassName,
              "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            )}
          />
        }
      >
        {content}
      </SharedTooltipTrigger>
    );
  }

  return (
    <SharedTooltipTrigger
      label={tooltip}
      render={<span data-mail-provenance="" className={chipClassName} />}
    >
      {content}
    </SharedTooltipTrigger>
  );
}
