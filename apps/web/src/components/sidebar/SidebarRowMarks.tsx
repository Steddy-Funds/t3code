import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { lineageParentRef } from "@t3tools/client-runtime/state/threads";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CornerLeftUpIcon, InboxIcon, PauseIcon } from "lucide-react";
import type { ComponentType } from "react";

import { useRightPanelStore } from "../../rightPanelStore";
import { useMailboxRootThreadRef, useThreadWaitingMailCount } from "../../state/mailbox";
import { useThreadLiveSiteLines } from "../../state/servedSites";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { SidebarThreadSummary } from "../../types";
import { ThreadSitesIndicator } from "../ThreadStatusIndicators";
import { InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebarMobile } from "../ui/sidebar";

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
  if (!thread.loadPause) return null;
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

const ThreadMailboxMark: RowMark = ({ thread }) => {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const rootRef = useMailboxRootThreadRef(threadRef);
  const isRoot = rootRef.threadId === thread.id;
  const waiting = useThreadWaitingMailCount(isRoot ? threadRef : null);
  if (!isRoot || waiting === 0) return null;
  return (
    <SharedTooltipTrigger
      label={gt`Thread mailbox`}
      render={
        <button
          type="button"
          data-sidebar-thread-mailbox=""
          aria-label={gt`Thread mailbox, ${{ count: waiting }} waiting`}
          onClick={(event) => {
            event.stopPropagation();
            useRightPanelStore.getState().open(threadRef, "mailbox");
            if (isMobile) setOpenMobile(false);
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            });
          }}
          className="inline-flex h-4 shrink-0 cursor-pointer items-center gap-0.5 rounded bg-sidebar-foreground/8 px-1 text-2xs leading-none tabular-nums text-sidebar-muted-foreground transition-colors hover:bg-sidebar-foreground/15 hover:text-sidebar-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
    >
      <InboxIcon aria-hidden className="size-2.5 shrink-0" />
      <span>{waiting}</span>
    </SharedTooltipTrigger>
  );
};

const ROW_MARKS: ReadonlyArray<readonly [id: string, Mark: RowMark]> = [
  ["load-pause", LoadPauseMark],
  ["live-sites", LiveSitesMark],
  ["thread-mailbox", ThreadMailboxMark],
];

/** Marks after a row's title. Each one subscribes for itself, so a change repaints only the mark. */
export function SidebarRowMarks(props: { readonly thread: SidebarThreadSummary }) {
  return ROW_MARKS.map(([id, Mark]) => <Mark key={id} thread={props.thread} />);
}
