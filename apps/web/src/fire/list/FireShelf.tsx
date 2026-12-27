import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { fireDestinations, fireRoutingStatus } from "@t3tools/client-runtime/fire/presentation";
import type { FireShelfItem } from "@t3tools/client-runtime/state/fire-shelf";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { RelativeTimeLabel } from "~/components/sidebar/SidebarThreadRow";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import type { useFireShelf } from "./useFireShelf";

export function FireMore({
  item,
  showMore,
}: {
  item: Extract<FireShelfItem, { type: "list-fire-more" }>;
  showMore: () => void;
}) {
  const gt = useGT();
  return (
    <>
      {item.state === "offline" && (
        <p className="px-2 py-1 text-xs text-muted-foreground">{gt`Reconnect to load older messages.`}</p>
      )}
      {item.state !== "offline" || item.hasMore ? (
        <button
          type="button"
          disabled={item.state === "loading"}
          data-sidebar-row="fire:more"
          data-sidebar-parent="shelf:fire"
          className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground disabled:cursor-default"
          onClick={showMore}
        >
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />
          {item.state === "loading"
            ? gt`Loading`
            : item.state === "failed"
              ? gt`Could not load older messages. Retry`
              : gt`Show more`}
        </button>
      ) : null}
    </>
  );
}

export function FireShelf({
  shelf,
  onOpen,
  routeKey,
  first,
}: {
  shelf: ReturnType<typeof useFireShelf>;
  onOpen: (ref: ScopedThreadRef) => void;
  routeKey: string | null;
  first: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return shelf.items.map((item) => {
    if (item.type === "list-fire-shelf") {
      return (
        <li key={item.key} className={cn("mx-0.5 list-none", first && "mt-auto")}>
          <CollapsibleSectionHeader
            data-sidebar-row="shelf:fire"
            expanded={item.expanded}
            onClick={shelf.toggle}
            accessory={<span className="font-normal tabular-nums">{item.count ?? "…"}</span>}
          >
            {gt`Fire and forget`}
          </CollapsibleSectionHeader>
        </li>
      );
    }
    if (item.type === "list-fire-more") {
      return (
        <li key={item.key} className="list-none">
          <FireMore item={item} showMore={shelf.showMore} />
        </li>
      );
    }
    const origin = { environmentId: item.environmentId, threadId: item.source.id };
    const active = routeKey === scopedThreadKey(origin);
    const destinations = fireDestinations(item.fired.deliveries, m);
    const title = item.source.title || gt`Fire and forget`;
    const subtitle =
      destinations.map((row) => row.label).join(" · ") || fireRoutingStatus(item.source, m);
    return (
      <li key={item.key} className="mx-0.5 min-w-0 list-none">
        <SharedTooltipTrigger
          label={
            <span className="block max-w-72 whitespace-normal wrap-anywhere">
              {title} · {subtitle}
            </span>
          }
          onlyWhenTruncated
          side="right"
          render={
            <button
              type="button"
              data-sidebar-row={item.key}
              data-sidebar-parent="shelf:fire"
              aria-current={active ? "page" : undefined}
              onClick={() => onOpen(origin)}
              className={cn(
                "flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                active &&
                  "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
              )}
            />
          }
        >
          <span className="flex w-full min-w-0 items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
            <time
              className="shrink-0 text-2xs text-sidebar-muted-foreground tabular-nums"
              dateTime={item.fired.firedAt}
            >
              <RelativeTimeLabel timestamp={item.fired.firedAt} />
            </time>
          </span>
          <span className="w-full truncate text-xs text-sidebar-muted-foreground">{subtitle}</span>
        </SharedTooltipTrigger>
      </li>
    );
  });
}
