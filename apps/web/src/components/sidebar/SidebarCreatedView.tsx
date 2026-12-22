import { DndContext, type SensorDescriptor, type SensorOptions } from "@dnd-kit/core";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ComponentProps } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentMachines } from "../../state/environments";
import { formatDayHeading, formatShortTimestamp } from "../../timestampFormat";
import type { groupThreadsByCreatedDay } from "../Sidebar.logic";
import { type SidebarProviderEntry, SidebarSearchResultRow } from "./SidebarThreadRow";

type SearchResultRowProps = ComponentProps<typeof SidebarSearchResultRow>;

const NO_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();
const noop = () => {};

/** Every thread below the pinned section by the day it was created. Rows only drag out as context. */
export function SidebarCreatedView(props: {
  days: ReturnType<typeof groupThreadsByCreatedDay<EnvironmentThreadShell>>;
  /** Pinned rows draw above in their own list; the empty line speaks only for an empty view. */
  hasPinnedRows: boolean;
  /** Null once every thread is loaded. */
  older: { loading: boolean; failed: boolean; onShow: () => void } | null;
  settledThreadKeys: ReadonlySet<string>;
  routeThreadKey: string | null;
  projectByKey: ReadonlyMap<string, EnvironmentProject>;
  projectIconFallbacksByKey: ReadonlyMap<string, ReadonlyArray<EnvironmentProject>>;
  projectDisplayNameByKey: ReadonlyMap<string, string>;
  environmentLabelById: ReadonlyMap<string, string>;
  providerEntriesByEnvironment: ReadonlyMap<string, ReadonlyMap<string, SidebarProviderEntry>>;
  sensors: SensorDescriptor<SensorOptions>[];
  onDragStart: (threadKey: string) => void;
  onSelect: (threadRef: ScopedThreadRef) => void;
  onContextMenu: SearchResultRowProps["onContextMenu"];
  onFileDropThreads: SearchResultRowProps["onFileDropThreads"];
  revealRowClassName: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const environmentMachineById = useEnvironmentMachines();
  const { older } = props;
  return (
    <DndContext
      sensors={props.sensors}
      autoScroll={false}
      onDragStart={(event) => props.onDragStart(String(event.active.id))}
    >
      <div className="flex flex-col gap-2">
        {props.days.length === 0 && !props.hasPinnedRows ? (
          <p className="px-2 py-6 text-center text-xs text-sidebar-muted-foreground">
            {older ? gt`No threads created recently` : gt`No threads yet`}
          </p>
        ) : null}
        {props.days.map((day) => {
          const heading = formatDayHeading(day.threads[0]!.createdAt, undefined, messages);
          return (
            <section key={day.dayKey} aria-label={heading}>
              <h3 className="px-2.5 pt-1 pb-1 text-2xs font-medium text-sidebar-muted-foreground">
                {heading}
              </h3>
              <ul role="listbox" className="flex flex-col gap-px">
                {day.threads.map((thread) => {
                  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
                  const threadKey = scopedThreadKey(threadRef);
                  const projectKey = `${thread.environmentId}:${thread.projectId}`;
                  return (
                    <SidebarSearchResultRow
                      key={threadKey}
                      scrollIntoView={false}
                      isSettled={props.settledThreadKeys.has(threadKey)}
                      thread={thread}
                      project={props.projectByKey.get(projectKey) ?? null}
                      projectIconFallbacks={props.projectIconFallbacksByKey.get(projectKey)}
                      projectDisplayName={props.projectDisplayNameByKey.get(projectKey) ?? null}
                      environmentLabel={
                        props.environmentLabelById.get(thread.environmentId) ?? null
                      }
                      environmentMachine={
                        environmentMachineById.get(thread.environmentId) ?? "server"
                      }
                      providerEntryByInstanceId={
                        props.providerEntriesByEnvironment.get(thread.environmentId) ??
                        NO_PROVIDER_ENTRIES
                      }
                      isHighlighted={false}
                      isRouteActive={props.routeThreadKey === threadKey}
                      resultId={`sidebar-created-${thread.environmentId}-${thread.id}`}
                      searchMatch={null}
                      searchQuery=""
                      timeLabel={formatShortTimestamp(thread.createdAt, timestampFormat)}
                      onHighlight={noop}
                      onSelect={() => props.onSelect(threadRef)}
                      onContextMenu={props.onContextMenu}
                      onFileDropThreads={props.onFileDropThreads}
                    />
                  );
                })}
              </ul>
            </section>
          );
        })}
        {older ? (
          <button
            type="button"
            aria-disabled={older.loading}
            onClick={() => {
              if (!older.loading) older.onShow();
            }}
            className={props.revealRowClassName}
          >
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
            {older.loading
              ? gt`Loading`
              : older.failed
                ? gt`Could not load older threads. Retry`
                : gt`Show older threads`}
          </button>
        ) : null}
      </div>
    </DndContext>
  );
}
