import { threadBudgetNoticeLine } from "@t3tools/client-runtime/state/threadBudgetNotice";
import type { ThreadBudgetNotice } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useMessages } from "gt-react";
import { BellIcon, PauseIcon } from "lucide-react";
import { use } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentIdentities } from "../../state/environments";
import { textDirection } from "../../textDirection";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { TimelineRowTimestamp } from "./TimelineRowParts";
import { TimelineRowCtx } from "./timelineRowContext";
import { WorkLogRow } from "./WorkLog";

export function ThreadBudgetNoticeRow({
  notice,
  at,
}: {
  readonly notice: ThreadBudgetNotice;
  readonly at: DateTime.Utc;
}) {
  const m = useMessages();
  const { timestampFormat, onOpenThread } = use(TimelineRowCtx);
  const machines = useEnvironmentIdentities();
  const { before, link, after } = threadBudgetNoticeLine(
    notice,
    at,
    (iso) =>
      formatUpcomingTimestamp(iso, timestampFormat, DateTime.toEpochMillis(at), undefined, m),
    m,
    (environmentId) =>
      machines.find((machine) => machine.environmentId === environmentId)?.label ?? null,
  );
  const isStopped = notice.kind === "stopped";
  const Icon = isStopped ? PauseIcon : BellIcon;
  return (
    <WorkLogRow
      data-thread-budget-notice={notice.kind}
      wrapLabel
      icon={
        <Icon
          aria-hidden
          className={cn("size-4", isStopped ? "text-warning-foreground" : "text-icon-muted")}
        />
      }
      label={
        <p
          className={cn(
            "min-w-0 flex-1 text-sm leading-relaxed text-pretty wrap-anywhere",
            isStopped ? "text-warning-foreground" : "text-secondary-label",
          )}
        >
          {before}
          {link === null ? null : (
            <button
              type="button"
              dir={textDirection(link.title)}
              className="cursor-pointer rounded-sm text-start font-medium underline underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              onClick={() => onOpenThread(link.thread.threadId, link.thread.environmentId)}
            >
              {link.title}
            </button>
          )}
          {after}
        </p>
      }
      trailing={
        <TimelineRowTimestamp
          createdAt={DateTime.formatIso(at)}
          timestampFormat={timestampFormat}
          className="leading-6"
        />
      }
    />
  );
}
