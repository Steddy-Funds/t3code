import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import {
  type PullRequestShelfFilter,
  pullRequestShelfMatches,
  type WorkingShelfSort,
} from "../Sidebar.logic";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { SortableSidebarMarker } from "./SidebarListMarkers";
import type { SidebarForkShelves } from "./useSidebarForkShelves";

function ShelfHeader(props: {
  shelf: "review" | "working";
  label: string;
  count: number;
  className?: string;
  expanded: boolean;
  onToggle: () => void;
  /** Choices under an expanded header. */
  children: ReactNode;
}) {
  return (
    <SortableSidebarMarker
      marker={`${props.shelf}-header`}
      data-testid={`sidebar-${props.shelf}-header`}
      className={cn("relative mx-0.5", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={`shelf:${props.shelf}`}
        onClick={props.onToggle}
        expanded={props.expanded}
        data-testid={`sidebar-${props.shelf}-shelf-toggle`}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {props.label}
      </CollapsibleSectionHeader>
      {props.expanded ? props.children : null}
    </SortableSidebarMarker>
  );
}

const REVIEW_FILTERS: ReadonlyArray<{ value: PullRequestShelfFilter; label: string }> = [
  { value: "all", label: msg("All") },
  { value: "draft", label: msg("Draft") },
  { value: "open", label: msg("Open") },
];

export function SidebarReviewShelfHeader(props: {
  threads: readonly EnvironmentThreadShell[];
  className?: string;
  shelves: Pick<
    SidebarForkShelves,
    "reviewExpanded" | "toggleReview" | "reviewFilter" | "setReviewFilter"
  >;
}) {
  const gt = useGT();
  const m = useMessages();
  const { shelves, threads } = props;
  return (
    <ShelfHeader
      shelf="review"
      label={gt`PR review`}
      count={threads.length}
      {...(props.className === undefined ? {} : { className: props.className })}
      expanded={shelves.reviewExpanded}
      onToggle={shelves.toggleReview}
    >
      <ToggleGroup
        aria-label={gt`Filter pull requests`}
        className="mx-2 mb-1"
        value={[shelves.reviewFilter]}
        onValueChange={(value) => {
          const next = REVIEW_FILTERS.find((filter) => filter.value === value[0]);
          if (next) shelves.setReviewFilter(next.value);
        }}
      >
        {REVIEW_FILTERS.map(({ value, label }) => (
          <Toggle key={value} value={value}>
            {m(label)}
            <span className="tabular-nums opacity-60">
              {threads.filter((thread) => pullRequestShelfMatches(thread, value)).length}
            </span>
          </Toggle>
        ))}
      </ToggleGroup>
    </ShelfHeader>
  );
}

const WORKING_SORTS: ReadonlyArray<{ value: WorkingShelfSort; label: string }> = [
  { value: "recent", label: msg("Recent") },
  { value: "burn", label: msg("Burn rate") },
];

export function SidebarWorkingShelfHeader(props: {
  count: number;
  className?: string;
  expanded: boolean;
  onToggle: () => void;
  shelves: Pick<SidebarForkShelves, "workingSort" | "setWorkingSort">;
}) {
  const gt = useGT();
  const m = useMessages();
  const { shelves, ...header } = props;
  return (
    <ShelfHeader shelf="working" label={gt({ context: "sidebar section" })`Working`} {...header}>
      {props.count > 1 ? (
        <ToggleGroup
          aria-label={gt`Sort working threads`}
          className="mx-2 mb-1"
          value={[shelves.workingSort]}
          onValueChange={(value) => {
            const next = WORKING_SORTS.find((sort) => sort.value === value[0]);
            if (next) shelves.setWorkingSort(next.value);
          }}
        >
          {WORKING_SORTS.map(({ value, label }) => (
            <Toggle key={value} value={value}>
              {m(label)}
            </Toggle>
          ))}
        </ToggleGroup>
      ) : null}
    </ShelfHeader>
  );
}
