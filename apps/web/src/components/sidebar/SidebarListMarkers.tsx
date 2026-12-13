import { m as resolveMessage } from "~/i18n/messages";
import { msg, useGT } from "gt-react";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type PullRequestShelfFilter,
  type SidebarListMarker,
  type WorkingShelfSort,
} from "../Sidebar.logic";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
  /** The rule under the pinned section, drawn while the drag labels are not. */
  rule?: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("pointer-events-none relative mx-0.5 -mb-px", props.rule ? "h-2.5" : "h-0")}
    >
      {props.rule && !props.visible ? (
        <hr
          data-testid="sidebar-pinned-rule"
          className="absolute inset-x-2 top-1 border-sidebar-foreground/15"
        />
      ) : null}
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarSectionHeader(props: {
  marker: "working-header" | "snoozed-header" | "backgrounded-header" | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf = props.marker.slice(0, -"-header".length);
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("relative mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={`shelf:${shelf}`}
        onClick={props.toggle.onToggle}
        expanded={props.toggle.expanded}
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
        data-testid={`sidebar-${shelf}-shelf-toggle`}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {props.label}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}

const REVIEW_FILTERS: ReadonlyArray<{ value: PullRequestShelfFilter; label: string }> = [
  { value: "all", label: resolveMessage(msg("All")) },
  { value: "draft", label: resolveMessage(msg("Draft")) },
  { value: "open", label: resolveMessage(msg("Open")) },
];

export function SidebarReviewShelfHeader(props: {
  count: number;
  className?: string;
  expanded: boolean;
  onToggle: () => void;
  filter: PullRequestShelfFilter;
  filterCounts: Readonly<Record<PullRequestShelfFilter, number>>;
  onFilterChange: (filter: PullRequestShelfFilter) => void;
}) {
  const gt = useGT();

  return (
    <SortableSidebarMarker
      marker="review-header"
      data-testid="sidebar-review-header"
      className={cn("relative mx-0.5", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row="shelf:review"
        onClick={props.onToggle}
        expanded={props.expanded}
        data-testid="sidebar-review-shelf-toggle"
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {gt`PR review`}
      </CollapsibleSectionHeader>
      {props.expanded ? (
        <ToggleGroup
          aria-label={gt`Filter pull requests`}
          className="mx-2 mb-1"
          value={[props.filter]}
          onValueChange={(value) => {
            const next = REVIEW_FILTERS.find((filter) => filter.value === value[0]);
            if (next) props.onFilterChange(next.value);
          }}
        >
          {REVIEW_FILTERS.map(({ value, label }) => (
            <Toggle key={value} value={value}>
              {label}
              <span className="tabular-nums opacity-60">{props.filterCounts[value]}</span>
            </Toggle>
          ))}
        </ToggleGroup>
      ) : null}
    </SortableSidebarMarker>
  );
}

const WORKING_SORTS: ReadonlyArray<{ value: WorkingShelfSort; label: string }> = [
  { value: "recent", label: resolveMessage(msg("Recent")) },
  { value: "burn", label: resolveMessage(msg("Burn rate")) },
];

export function SidebarWorkingShelfHeader(props: {
  count: number;
  className?: string;
  expanded: boolean;
  onToggle: () => void;
  sort: WorkingShelfSort;
  onSortChange: (sort: WorkingShelfSort) => void;
}) {
  const gt = useGT();

  return (
    <SortableSidebarMarker
      marker="working-header"
      data-testid="sidebar-working-header"
      className={cn("relative mx-0.5", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row="shelf:working"
        onClick={props.onToggle}
        expanded={props.expanded}
        data-testid="sidebar-working-shelf-toggle"
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {gt`Working`}
      </CollapsibleSectionHeader>
      {props.expanded && props.count > 1 ? (
        <ToggleGroup
          aria-label={gt`Sort working threads`}
          className="mx-2 mb-1"
          value={[props.sort]}
          onValueChange={(value) => {
            const next = WORKING_SORTS.find((sort) => sort.value === value[0]);
            if (next) props.onSortChange(next.value);
          }}
        >
          {WORKING_SORTS.map(({ value, label }) => (
            <Toggle key={value} value={value}>
              {label}
            </Toggle>
          ))}
        </ToggleGroup>
      ) : null}
    </SortableSidebarMarker>
  );
}
