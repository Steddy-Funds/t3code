import { lineageParentRef } from "@t3tools/client-runtime/state/threads";
import { loadPauseCauseOf, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CornerLeftUpIcon, PauseIcon } from "lucide-react";
import type { ComponentType } from "react";

import { useThreadLiveSiteLines } from "../../state/servedSites";
import type { SidebarThreadSummary } from "../../types";
import { ThreadBudgetRowMark } from "../ThreadBudgetMark";
import { ThreadSitesIndicator } from "../ThreadStatusIndicators";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type RowMark = ComponentType<{ readonly thread: SidebarThreadSummary }>;

/** Leads the title of a promoted subagent thread. */
export function ParentThreadLink(props: {
  readonly thread: SidebarThreadSummary;
  readonly onThreadActivate: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const parentRef = props.thread.promotedAt != null ? lineageParentRef(props.thread) : null;
  if (parentRef === null) return null;
  return (
    <SharedTooltipTrigger
      label={gt`Open parent thread`}
      render={
        <InlineButton
          tone="muted"
          aria-label={gt`Open parent thread`}
          onClick={(event) => {
            event.stopPropagation();
            props.onThreadActivate(parentRef);
          }}
        />
      }
    >
      <CornerLeftUpIcon aria-hidden className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

const LoadPauseMark: RowMark = ({ thread }) => {
  const gt = useGT();
  if (loadPauseCauseOf(thread) === undefined) return null;
  return (
    <SharedTooltipTrigger
      render={
        <PauseIcon
          aria-label={gt`Paused for load`}
          className="size-3 shrink-0 text-warning-foreground"
        />
      }
      label={<T>Paused for load</T>}
    />
  );
};

const LiveSitesMark: RowMark = ({ thread }) => (
  <ThreadSitesIndicator
    lines={useThreadLiveSiteLines({ environmentId: thread.environmentId, threadId: thread.id })}
  />
);

export const SidebarBudgetMark: RowMark = ({ thread }) => (
  <ThreadBudgetRowMark
    threadRef={{ environmentId: thread.environmentId, threadId: thread.id }}
    thread={thread.source}
    isSettled={thread.settledOverride === "settled"}
  />
);

const ROW_MARKS: ReadonlyArray<readonly [id: string, Mark: RowMark]> = [
  ["load-pause", LoadPauseMark],
  ["live-sites", LiveSitesMark],
];

/** Marks after a row's title. Each one subscribes for itself, so a change repaints only the mark. */
export function SidebarRowMarks(props: { readonly thread: SidebarThreadSummary }) {
  return ROW_MARKS.map(([id, Mark]) => <Mark key={id} thread={props.thread} />);
}
