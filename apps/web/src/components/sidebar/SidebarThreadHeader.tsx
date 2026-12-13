import { useGT } from "gt-react";
import { CalendarClockIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import { HistoryIcon } from "lucide-react";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useState,
} from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { useSearchQueryHistoryStore } from "../../searchQueryHistoryStore";

export interface SidebarThreadHeaderProps {
  hasProjects: boolean;
  projectScope: ReactNode;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
  /** Off: search is a button that opens the field in the chips' slot. */
  searchBar: boolean;
  /** The pin chip bar, or null while no pinned thread has a class to show. */
  pinChips: ReactNode | null;
  createdView: boolean;
  onToggleCreatedView: () => void;
}

export function SidebarThreadHeader({
  hasProjects,
  projectScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
  searchBar,
  pinChips,
  createdView,
  onToggleCreatedView,
}: SidebarThreadHeaderProps) {
  const gt = useGT();
  const [searchOpened, setSearchOpened] = useState(false);
  const fieldShown = searchBar || searchOpened || isSearching;
  const history = useSearchQueryHistoryStore();
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadShortcutLabel
    ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
    : gt`New thread`;
  const closeSearch = () => {
    onClearSearch();
    setSearchOpened(false);
  };

  const searchField = (
    <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
      <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
      <SidebarInput
        ref={searchInputRef}
        nativeInput
        type="search"
        // Opened from its button, the field takes focus at once.
        autoFocus={!searchBar}
        value={searchQuery}
        onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (!searchBar && event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            closeSearch();
            return;
          }
          onSearchKeyDown(event);
        }}
        onBlur={(event) => {
          if (!searchBar && event.currentTarget.value === "") setSearchOpened(false);
        }}
        placeholder={gt({ context: "search field placeholder" })`Search`}
        aria-label={gt`Search threads`}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={resultsVisible}
        aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
        aria-activedescendant={
          activeResultExists ? `sidebar-thread-search-result-${activeSearchResultIndex}` : undefined
        }
        className="min-w-0 flex-1"
      />
      {history.queries.length > 0 ? (
        <Menu>
          <MenuTrigger
            render={
              <Button size="icon-micro" variant="ghost-muted" aria-label={gt`Recent searches`} />
            }
          >
            <HistoryIcon className="size-3" />
          </MenuTrigger>
          <MenuPopup align="end" finalFocus={searchInputRef}>
            {history.queries.map((query) => (
              <MenuItem key={query} onClick={() => onSearchQueryChange(query)}>
                <MenuItemLabel>{query}</MenuItemLabel>
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                onSearchQueryChange("");
                history.clear();
              }}
            >
              <MenuItemLabel>{gt`Clear search history`}</MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
      {isSearching || !searchBar ? (
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          className="shrink-0"
          aria-label={gt`Clear thread search`}
          // Keeps the field from blurring closed before the click lands.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (searchBar) {
              onClearSearch();
              searchInputRef.current?.focus();
            } else {
              closeSearch();
            }
          }}
        >
          <XIcon className="size-3" />
        </Button>
      ) : null}
    </div>
  );

  const actions = (
    <div className="flex shrink-0 items-center">
      {searchBar ? null : (
        <SidebarHeaderIconButton
          label={gt`Search threads`}
          aria-expanded={fieldShown}
          isActive={fieldShown}
          onClick={() => {
            if (fieldShown) searchInputRef.current?.focus();
            else setSearchOpened(true);
          }}
        >
          <SearchIcon />
        </SidebarHeaderIconButton>
      )}
      <SidebarHeaderIconButton
        label={gt`Threads by date created`}
        tooltip={createdView ? gt`Back to threads by status` : gt`Show threads by date created`}
        aria-pressed={createdView}
        isActive={createdView}
        onClick={onToggleCreatedView}
      >
        <CalendarClockIcon />
      </SidebarHeaderIconButton>
      {hasProjects ? projectScope : null}
      <SidebarHeaderIconButton
        label={gt`New thread`}
        tooltip={
          showNewThreadInProjectHint ? (
            <span className="flex flex-col gap-0.5">
              <span>{newThreadLabel}</span>
              <span className="text-muted-foreground">
                {newThreadInProjectShortcutLabel
                  ? gt`New thread in current project: Shift+click (${{ shortcut: newThreadInProjectShortcutLabel }})`
                  : gt`New thread in current project: Shift+click`}
              </span>
            </span>
          ) : (
            newThreadLabel
          )
        }
        disabled={newThreadDisabled}
        onClick={onNewThread}
      >
        <SquarePenIcon />
      </SidebarHeaderIconButton>
    </div>
  );

  if (searchBar) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1">
          {searchField}
          {actions}
        </div>
        {pinChips}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1">
      {fieldShown ? searchField : (pinChips ?? <div className="min-w-0 flex-1" />)}
      {actions}
    </div>
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-7 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
