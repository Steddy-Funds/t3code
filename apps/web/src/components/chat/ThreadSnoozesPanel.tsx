import { useGT } from "gt-react";
import {
  type EnvironmentId,
  formatSnoozeDuration,
  snoozeLogEntryAsOf,
  type ThreadId,
  SNOOZE_END_LABELS,
  type ThreadSnoozeLogEntry,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { AlarmClockIcon, HistoryIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentQueryRefresh, useEnvironmentQuerySelector } from "../../state/query";
import { orchestrationEnvironment } from "../../state/orchestration";
import { RelativeTime } from "../RelativeTime";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
} from "./threadDetailsPanelStyles";

const NO_ENTRIES: ReadonlyArray<ThreadSnoozeLogEntry> = [];
// Most threads were never snoozed: their empty answer reads like no answer yet, and renders nothing.
const selectEntries = (
  result: AsyncResult.AsyncResult<
    { readonly entries: ReadonlyArray<ThreadSnoozeLogEntry> },
    unknown
  >,
) => {
  const entries = AsyncResult.getOrElse(result, () => null)?.entries ?? NO_ENTRIES;
  return entries.length === 0 ? NO_ENTRIES : entries;
};

/** When, how long, and why this thread was snoozed. Hidden until it has been. */
export function ThreadSnoozesPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}Z`);
  // A server without the snooze log fails this read; the section then stays hidden.
  const log = orchestrationEnvironment.snoozeLog({
    environmentId: props.environmentId,
    input: { threadId: props.threadId },
  });
  const logged = useEnvironmentQuerySelector(log, selectEntries);
  const { refresh } = useEnvironmentQueryRefresh(log);
  const snoozedUntil =
    useQuietThreadShell({ environmentId: props.environmentId, threadId: props.threadId })
      ?.snoozedUntil ?? null;
  const readUnder = useRef(snoozedUntil);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the log lives on the server; reread it when this thread's snooze starts or ends, from any client.
  useEffect(() => {
    if (readUnder.current === snoozedUntil) return;
    readUnder.current = snoozedUntil;
    refresh();
  }, [refresh, snoozedUntil]);
  const entries = logged.map((entry) => snoozeLogEntryAsOf(entry, nowMs));
  if (entries.length === 0) return null;

  return (
    <ThreadDetailsSection
      headingId="thread-details-snoozes-heading"
      title={gt`Snoozes`}
      actions={
        <Tooltip>
          <TooltipTrigger
            render={
              <ThreadDetailsControl
                size="icon-xs"
                variant="ghost"
                part="icon"
                aria-label={gt`Snooze history`}
                onClick={() => void navigate({ to: "/settings/snoozes" })}
              >
                <HistoryIcon className="size-3.5" />
              </ThreadDetailsControl>
            }
          />
          <TooltipPopup>{gt`Snooze history`}</TooltipPopup>
        </Tooltip>
      }
    >
      <ul className="m-0 max-h-[13.5rem] list-none overflow-y-auto p-0">
        {entries.map((entry) => {
          const spent = entry.snoozedMs ?? nowMs - Date.parse(entry.snoozedAt);
          return (
            <li
              key={entry.snoozeId}
              className={cn(
                "flex items-center rounded-lg py-1.5",
                THREAD_DETAILS_PANEL_ROW_CONTENT_CLASS,
              )}
            >
              <AlarmClockIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} />
              <div className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground/80">
                  {entry.reasonLabel ?? gt`No reason`}
                  {entry.reasonNote ? (
                    <span className="font-normal text-muted-foreground">
                      {` · ${entry.reasonNote}`}
                    </span>
                  ) : null}
                </span>
                <p className="truncate text-2xs text-muted-foreground">
                  <RelativeTime timestamp={entry.snoozedAt} />
                  {gt` · ${{ spent: formatSnoozeDuration(spent) }} of ${{ requested: formatSnoozeDuration(entry.requestedMs) }}`}
                  {entry.endKind
                    ? gt` · ${{ outcome: SNOOZE_END_LABELS[entry.endKind] }}`
                    : gt` · still snoozed`}
                </p>
              </div>
            </li>
          );
        })}
      </ul>
    </ThreadDetailsSection>
  );
}
