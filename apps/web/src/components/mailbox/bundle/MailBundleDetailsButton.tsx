import { mailMachine, mailThreads } from "@t3tools/client-runtime/state/mailbox";
import type { MailThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ExternalLinkIcon,
  FolderIcon,
  MessageSquareIcon,
  PanelRightIcon,
  ServerIcon,
  ShieldIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
  THREAD_DETAILS_PANEL_ROW_CLASS,
} from "../../chat/threadDetailsPanelStyles";
import { ThreadDetailsSection } from "../../chat/ThreadDetailsSection";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../ui/popover";
import { MailThreadLink, useMailThread } from "../MailThreadLink";
import type { BundleRowState } from "./useMailBundle";

export function MailBundleDetailsButton({
  rows,
}: {
  readonly rows: ReadonlyArray<BundleRowState>;
}) {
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
        <BundleDetails rows={rows} />
      </PopoverPopup>
    </Popover>
  );
}

const LONGEST_RISK_CHIP = 24;

function BundleDetails({ rows }: { readonly rows: ReadonlyArray<BundleRowState> }) {
  const gt = useGT();
  const machines = [...new Set(rows.map(({ summary }) => mailMachine(summary.origin)))];
  const projects = [
    ...new Set(
      rows.flatMap(({ summary }) =>
        summary.origin.claimed.project ? [summary.origin.claimed.project.title] : [],
      ),
    ),
  ];
  const risks = [
    ...new Set(
      rows.flatMap(({ summary, detail }) => {
        const risk = detail?.risk ?? summary.risk;
        return risk === undefined ? [] : [risk];
      }),
    ),
  ];
  const threadMap = new Map<string, MailThreadRef>();
  for (const row of rows) {
    if (row.detail === null) continue;
    for (const thread of mailThreads(row.detail)) {
      const key = JSON.stringify([thread.environmentId, thread.threadId]);
      if (!threadMap.has(key) || threadMap.get(key)?.title === undefined) {
        threadMap.set(key, thread);
      }
    }
  }
  const threads = [...threadMap.values()];

  return (
    <>
      <ThreadDetailsSection headingId="mail-bundle-details" title={gt`Request details`}>
        <div className="flex flex-col">
          {machines.map((machine) => (
            <div
              key={machine}
              className={cn(
                "flex items-center",
                THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                "h-auto min-h-8 sm:h-auto",
              )}
            >
              <ServerIcon
                role="img"
                aria-label={gt`Machine`}
                className={THREAD_DETAILS_PANEL_ICON_CLASS}
              />
              <span className="min-w-0 truncate">{machine}</span>
            </div>
          ))}
          {projects.map((project) => (
            <div
              key={project}
              className={cn(
                "flex items-center",
                THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                "h-auto min-h-8 sm:h-auto",
              )}
            >
              <FolderIcon
                role="img"
                aria-label={gt`Project`}
                className={THREAD_DETAILS_PANEL_ICON_CLASS}
              />
              <span className="min-w-0 truncate">{project}</span>
            </div>
          ))}
          {risks.map((risk) => (
            <div
              key={risk}
              className={cn(
                "flex items-center",
                THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                "h-auto min-h-8 sm:h-auto",
              )}
            >
              <ShieldIcon
                role="img"
                aria-label={gt`Risk`}
                className={THREAD_DETAILS_PANEL_ICON_CLASS}
              />
              <span className="shrink-0">{gt`Risk`}</span>
              {risk.length > LONGEST_RISK_CHIP ? (
                <span className="ms-auto min-w-0 text-end font-normal wrap-anywhere text-muted-foreground">
                  {risk}
                </span>
              ) : (
                <Badge variant="secondary" className="ms-auto">
                  {risk}
                </Badge>
              )}
            </div>
          ))}
        </div>
      </ThreadDetailsSection>
      {threads.length > 0 ? (
        <ThreadDetailsSection headingId="mail-bundle-threads" title={gt`Threads`}>
          <div className="flex flex-col">
            {threads.map((thread) => (
              <BundleThreadRow
                key={`${thread.environmentId}:${thread.threadId}`}
                thread={thread}
              />
            ))}
          </div>
        </ThreadDetailsSection>
      ) : null}
    </>
  );
}

function BundleThreadRow({ thread }: { readonly thread: MailThreadRef }) {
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
