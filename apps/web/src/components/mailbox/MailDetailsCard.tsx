import { mailAgentName, mailMachine, mailThreads } from "@t3tools/client-runtime/state/mailbox";
import type { EnvironmentId, MailDetail, MailThreadRef, ServerProvider } from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import {
  BotIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  type LucideIcon,
  MessageSquareIcon,
  PanelRightIcon,
  ServerIcon,
  ShieldIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";

import { getDisplayModelName } from "../chat/providerIconUtils";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { MailThreadLink, useMailThread } from "./MailThreadLink";

export function MailDetailsButton({
  environmentId,
  mail,
  showOriginal,
  onToggleOriginal,
}: {
  environmentId: EnvironmentId;
  mail: MailDetail;
  showOriginal: boolean;
  onToggleOriginal: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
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
        <MailDetails
          environmentId={environmentId}
          mail={mail}
          showOriginal={showOriginal}
          onToggleOriginal={() => {
            onToggleOriginal();
            setOpen(false);
          }}
        />
      </PopoverPopup>
    </Popover>
  );
}

function mailWriterLabel(
  writtenBy: string,
  providers: ReadonlyArray<ServerProvider> | undefined,
): string | null {
  const trimmed = writtenBy.trim();
  if (trimmed.length === 0) return null;
  const slash = trimmed.indexOf("/");
  const instanceId = slash === -1 ? null : trimmed.slice(0, slash);
  const model = (slash === -1 ? trimmed : trimmed.slice(slash + 1)).trim();
  if (model.length === 0) return trimmed;
  const provider =
    instanceId === null
      ? undefined
      : providers?.find((candidate) => candidate.instanceId === instanceId);
  const slug = provider ? resolveSelectableModel(provider.driver, model, provider.models) : model;
  const catalogModel = provider?.models.find((candidate) => candidate.slug === slug);
  if (catalogModel !== undefined) {
    return getDisplayModelName(catalogModel, { preferShortName: true });
  }
  return formatModelSlugName(model);
}

function MailDetails({
  environmentId,
  mail,
  showOriginal,
  onToggleOriginal,
}: {
  environmentId: EnvironmentId;
  mail: MailDetail;
  showOriginal: boolean;
  onToggleOriginal: () => void;
}) {
  const gt = useGT();
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId);
  const { claimed } = mail.origin;
  const machine = mailMachine(mail.origin);
  const threads = mailThreads(mail);
  const isExternal = claimed.origin === "external";
  const writerLabel = mail.written ? mailWriterLabel(mail.written.writtenBy, providers) : null;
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
              <ThreadRow key={`${thread.environmentId}:${thread.threadId}`} thread={thread} />
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
      {mail.written !== null ? (
        <ThreadDetailsSection
          headingId="mail-message"
          title={gt`Message`}
          actions={
            writerLabel === null ? undefined : (
              <span className="truncate text-2xs font-medium text-muted-foreground select-none">
                {gt({ context: "model that summarized the mail" })`By ${{ writer: writerLabel }}`}
              </span>
            )
          }
        >
          <div className="flex flex-col">
            <ThreadDetailsControl part="row" onClick={onToggleOriginal}>
              <FileTextIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <span className="min-w-0 flex-1 truncate">
                {showOriginal ? gt`View summarized message` : gt`Original message`}
              </span>
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            </ThreadDetailsControl>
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

function ThreadRow({ thread }: { thread: MailThreadRef }) {
  const { title, isInThisApp } = useMailThread(thread);
  const content = (
    <>
      <MessageSquareIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <span className="min-w-0 flex-1 truncate">{title}</span>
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
