import { mailAgentName, mailMachine, mailThreads } from "@t3tools/client-runtime/state/mailbox";
import type { MailDetail, MailThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  BotIcon,
  ExternalLinkIcon,
  FolderIcon,
  GlobeIcon,
  type LucideIcon,
  MessageSquareIcon,
  PanelRightIcon,
  ServerIcon,
  ShieldIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { MailThreadLink, useMailThread } from "./MailThreadLink";

export function MailDetailsButton({ mail }: { mail: MailDetail }) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            className="[-webkit-app-region:no-drag]"
            aria-label={gt`Request details`}
          />
        }
      >
        <PanelRightIcon />
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="none">
        <MailDetails mail={mail} />
      </PopoverPopup>
    </Popover>
  );
}

function MailDetails({ mail }: { mail: MailDetail }) {
  const gt = useGT();
  const { claimed } = mail.origin;
  const machine = mailMachine(mail.origin);
  const threads = mailThreads(mail);
  const isExternal = claimed.origin === "external";
  const senderThreadId = claimed.origin === "internal" ? (claimed.thread?.threadId ?? null) : null;
  const senderEnvironmentId = claimed.origin === "internal" ? claimed.environmentId : null;
  const hasUserReply = mail.messages.some((message) => message.by === "user");
  return (
    <>
      <ThreadDetailsSection headingId="mail-details" title={gt`Request details`}>
        <div className="flex flex-col">
          <DetailRow icon={isExternal ? GlobeIcon : BotIcon} what={gt`Agent`}>
            <span className="min-w-0 truncate">{mailAgentName(mail.origin)}</span>
            {isExternal ? (
              <Badge variant="secondary" className="ml-auto">
                {gt({ context: "mail from an agent outside this app" })`External`}
              </Badge>
            ) : null}
          </DetailRow>
          <DetailRow icon={ServerIcon} what={gt`Machine`}>
            <span className="min-w-0 truncate">{machine}</span>
            {claimed.machine === machine ? null : (
              <span className="min-w-0 truncate font-normal text-muted-foreground">
                {gt`calls itself ${{ name: claimed.machine }}`}
              </span>
            )}
          </DetailRow>
          {claimed.project ? (
            <DetailRow icon={FolderIcon} what={gt`Project`}>
              <span className="min-w-0 truncate">{claimed.project.title}</span>
            </DetailRow>
          ) : null}
          {mail.risk === undefined ? null : (
            <DetailRow icon={ShieldIcon} what={gt`Risk`}>
              <span className="shrink-0">{gt`Risk`}</span>
              <RiskValue risk={mail.risk} />
            </DetailRow>
          )}
        </div>
      </ThreadDetailsSection>
      {threads.length > 0 ? (
        <ThreadDetailsSection headingId="mail-threads" title={gt`Threads`}>
          <div className="flex flex-col">
            {threads.map((thread) => (
              <ThreadRow
                key={`${thread.environmentId}:${thread.threadId}`}
                thread={thread}
                mailId={mail.id}
                isSender={
                  senderThreadId !== null &&
                  senderEnvironmentId !== null &&
                  thread.threadId === senderThreadId &&
                  thread.environmentId === senderEnvironmentId
                }
                senderSelfSettled={mail.senderSelfSettled === true}
                hasUserReply={hasUserReply}
              />
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
    </>
  );
}

const LONGEST_RISK_CHIP = 24;

const RiskValue = ({ risk }: { risk: string }) =>
  risk.length > LONGEST_RISK_CHIP ? (
    <span className="ml-auto min-w-0 text-end font-normal wrap-anywhere text-muted-foreground">
      {risk}
    </span>
  ) : (
    <Badge variant="secondary" className="ml-auto">
      {risk}
    </Badge>
  );

function DetailRow({
  icon: Icon,
  what,
  children,
}: {
  icon: LucideIcon;
  what: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-center",
        THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
        "h-auto min-h-8 sm:h-auto",
      )}
    >
      <Icon role="img" aria-label={what} className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      {children}
    </div>
  );
}

function ThreadRow({
  thread,
  mailId,
  isSender,
  senderSelfSettled,
  hasUserReply,
}: {
  readonly thread: MailThreadRef;
  readonly mailId: MailDetail["id"];
  readonly isSender: boolean;
  readonly senderSelfSettled: boolean;
  readonly hasUserReply: boolean;
}) {
  const gt = useGT();
  const { title, isInThisApp, hasShell, settled, mailAndSettle } = useMailThread(thread);
  const showSelfSettledBadge =
    isSender &&
    (hasShell
      ? settled &&
        (mailAndSettle?.state === "settled" ? mailAndSettle.mailId === mailId : senderSelfSettled)
      : senderSelfSettled && !hasUserReply);
  const selfSettledBadge = showSelfSettledBadge ? (
    <SharedTooltipTrigger
      render={
        <Badge
          variant="secondary"
          size="sm"
          data-mail-sender-self-settled="true"
          className="shrink-0 whitespace-nowrap"
        />
      }
      label={gt`Reopens automatically if you reply.`}
    >
      {gt`Self-settled`}
    </SharedTooltipTrigger>
  ) : null;
  const content = (
    <>
      <MessageSquareIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {selfSettledBadge}
    </>
  );
  if (!isInThisApp) {
    return (
      <div className={cn("flex items-center", THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS)}>
        {content}
      </div>
    );
  }
  return (
    <MailThreadLink
      thread={thread}
      className={cn(
        "flex items-center outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        THREAD_DETAILS_PANEL_ROW_CLASS,
      )}
    >
      {content}
      <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
    </MailThreadLink>
  );
}
