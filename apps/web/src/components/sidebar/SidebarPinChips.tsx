import type { PinChip } from "@t3tools/client-runtime/state/pin-chips";
import type { PinTagSlug, ProjectIconColor } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { type MouseEvent as ReactMouseEvent, useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "../../projectIconColors";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PinClassIcon } from "./PinClassIcon";
import {
  foldPinChips,
  PIN_CHIP_FOLD_WIDTH,
  pinChipCountLabel,
  pinChipFilled,
  pinChipWidth,
} from "./pinChips.logic";

// Literal class names, so Tailwind keeps them.
const FILLED_CLASS_NAMES: Record<ProjectIconColor, { fill: string; border: string; dot: string }> =
  {
    gray: { fill: "bg-gray-500/15", border: "border-gray-500", dot: "bg-gray-500" },
    red: { fill: "bg-red-500/15", border: "border-red-500", dot: "bg-red-500" },
    orange: { fill: "bg-orange-500/15", border: "border-orange-500", dot: "bg-orange-500" },
    amber: { fill: "bg-amber-500/15", border: "border-amber-500", dot: "bg-amber-500" },
    yellow: { fill: "bg-yellow-500/15", border: "border-yellow-500", dot: "bg-yellow-500" },
    lime: { fill: "bg-lime-500/15", border: "border-lime-500", dot: "bg-lime-500" },
    green: { fill: "bg-green-500/15", border: "border-green-500", dot: "bg-green-500" },
    emerald: { fill: "bg-emerald-500/15", border: "border-emerald-500", dot: "bg-emerald-500" },
    teal: { fill: "bg-teal-500/15", border: "border-teal-500", dot: "bg-teal-500" },
    cyan: { fill: "bg-cyan-500/15", border: "border-cyan-500", dot: "bg-cyan-500" },
    sky: { fill: "bg-sky-500/15", border: "border-sky-500", dot: "bg-sky-500" },
    blue: { fill: "bg-blue-500/15", border: "border-blue-500", dot: "bg-blue-500" },
    indigo: { fill: "bg-indigo-500/15", border: "border-indigo-500", dot: "bg-indigo-500" },
    violet: { fill: "bg-violet-500/15", border: "border-violet-500", dot: "bg-violet-500" },
    purple: { fill: "bg-purple-500/15", border: "border-purple-500", dot: "bg-purple-500" },
    fuchsia: { fill: "bg-fuchsia-500/15", border: "border-fuchsia-500", dot: "bg-fuchsia-500" },
    pink: { fill: "bg-pink-500/15", border: "border-pink-500", dot: "bg-pink-500" },
    rose: { fill: "bg-rose-500/15", border: "border-rose-500", dot: "bg-rose-500" },
  };

const SELECTED_CLASS_NAME = "border-sidebar-foreground ring-1 ring-inset ring-sidebar-foreground";

function isMultiSelectClick(event: Pick<ReactMouseEvent, "metaKey" | "ctrlKey" | "shiftKey">) {
  return event.metaKey || event.ctrlKey || event.shiftKey;
}

function usePinChipTooltip() {
  const gt = useGT();
  return (chip: PinChip) => {
    const counts = [
      chip.attention.length > 0
        ? gt("{count} waiting on you", { count: chip.attention.length })
        : null,
      chip.working.length > 0 ? gt("{count} working", { count: chip.working.length }) : null,
      chip.snoozed.length > 0 ? gt("{count} snoozed", { count: chip.snoozed.length }) : null,
    ].filter((part) => part !== null);
    return (
      <span className="flex max-w-60 flex-col gap-0.5">
        <span className="font-medium">
          {counts.length > 0
            ? gt("{label}: {counts}", { label: chip.definition.label, counts: counts.join(", ") })
            : chip.definition.label}
        </span>
        {chip.definition.description ? (
          <span className="text-muted-foreground">{chip.definition.description}</span>
        ) : null}
      </span>
    );
  };
}

/** One finite play when the count rises; nothing under reduced motion. */
function usePlayOnRise(count: number) {
  const [last, setLast] = useState({ count, plays: 0 });
  if (last.count !== count) {
    setLast({ count, plays: count > last.count ? last.plays + 1 : last.plays });
  }
  return last.plays;
}

function PinChipButton({
  chip,
  selected,
  tooltip,
  onClick,
}: {
  chip: PinChip;
  selected: boolean;
  tooltip: ReturnType<ReturnType<typeof usePinChipTooltip>>;
  onClick: (slug: PinTagSlug, multi: boolean) => void;
}) {
  const gt = useGT();
  const { definition } = chip;
  const filled = pinChipFilled(chip);
  const colors = FILLED_CLASS_NAMES[definition.color];
  const countLabel = pinChipCountLabel(chip.shown);
  const plays = usePlayOnRise(chip.shown);
  const animate = plays > 0 && definition.animation !== "none";
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          data-pin-chip={chip.slug}
          aria-pressed={selected}
          aria-label={
            countLabel === null
              ? definition.label
              : gt("{label}, {count}", { label: definition.label, count: countLabel })
          }
          onClick={(event) => onClick(chip.slug, isMultiSelectClick(event))}
          style={{ width: pinChipWidth(chip.shown) }}
          className={cn(
            "relative inline-flex h-6 shrink-0 cursor-pointer items-center justify-center gap-0.75 rounded-md border text-xs tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            filled
              ? cn(colors.fill, "font-semibold", projectIconColorClassName(definition.color))
              : "border-sidebar-border text-sidebar-muted-foreground hover:bg-sidebar-row-hover",
            filled &&
              (selected
                ? cn(colors.border, "ring-1 ring-inset ring-current")
                : "border-transparent"),
            !filled && selected && SELECTED_CLASS_NAME,
          )}
        />
      }
      label={tooltip}
    >
      <span
        key={animate && definition.animation === "ring" ? plays : undefined}
        className={cn(
          "inline-flex",
          animate && definition.animation === "ring" && "motion-safe:animate-pin-chip-ring",
        )}
      >
        <PinClassIcon definition={definition} className="size-3.5" />
      </span>
      {countLabel === null ? null : <span>{countLabel}</span>}
      {animate && definition.animation === "pop" ? (
        <span
          key={plays}
          aria-hidden
          className={cn(
            "pointer-events-none absolute -inset-px rounded-md border-2 opacity-0 motion-safe:animate-step-ping",
            colors.border,
          )}
        />
      ) : null}
    </SharedTooltipTrigger>
  );
}

function PinChipFold({
  chips,
  shown,
  tooltipOf,
  onChipClick,
}: {
  chips: ReadonlyArray<PinChip>;
  shown: ReadonlyArray<PinTagSlug>;
  tooltipOf: (chip: PinChip) => ReturnType<ReturnType<typeof usePinChipTooltip>>;
  onChipClick: (slug: PinTagSlug, multi: boolean) => void;
}) {
  const gt = useGT();
  const selected = chips.some((chip) => shown.includes(chip.slug));
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <button
                type="button"
                data-pin-chip-fold
                aria-label={gt("More pin tags")}
                style={{ width: PIN_CHIP_FOLD_WIDTH }}
                className={cn(
                  "inline-flex h-6 shrink-0 cursor-pointer items-center justify-center rounded-md border border-sidebar-border outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  selected && SELECTED_CLASS_NAME,
                )}
              />
            }
          />
        }
        label={gt("More pin tags")}
      >
        <span aria-hidden className="flex -space-x-1">
          {chips.slice(0, 3).map((chip) => (
            <span
              key={chip.slug}
              className={cn(
                "size-2 rounded-full ring-1 ring-sidebar",
                FILLED_CLASS_NAMES[chip.definition.color].dot,
              )}
            />
          ))}
        </span>
      </SharedTooltipTrigger>
      <MenuPopup side="bottom" align="start">
        {chips.map((chip) => (
          <SharedTooltipTrigger
            key={chip.slug}
            render={
              <MenuItem
                data-pin-chip={chip.slug}
                aria-checked={shown.includes(chip.slug)}
                onClick={(event) => onChipClick(chip.slug, isMultiSelectClick(event))}
              />
            }
            label={tooltipOf(chip)}
          >
            <PinClassIcon definition={chip.definition} className="size-4" />
            <span className={cn(shown.includes(chip.slug) && "font-semibold")}>
              {chip.definition.label}
            </span>
            <MenuItemDetail>{pinChipCountLabel(chip.shown) ?? ""}</MenuItemDetail>
          </SharedTooltipTrigger>
        ))}
      </MenuPopup>
    </Menu>
  );
}

/**
 * The header's chip bar: one chip per pin class with members, in priority order. What does not
 * fit the slot folds, lowest priority first, into one menu.
 */
export function SidebarPinChips({
  chips,
  shown,
  onChipClick,
}: {
  chips: ReadonlyArray<PinChip>;
  shown: ReadonlyArray<PinTagSlug>;
  onChipClick: (slug: PinTagSlug, multi: boolean) => void;
}) {
  const gt = useGT();
  const tooltipOf = usePinChipTooltip();
  const slotRef = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(Number.POSITIVE_INFINITY);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the slot's width from the DOM as the sidebar resizes
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (slot === null) return;
    const measure = () => setAvailable(slot.clientWidth - 4);
    measure();
    return observeResize(slot, measure);
  }, []);
  const visibleCount = foldPinChips(
    chips.map((chip) => pinChipWidth(chip.shown)),
    available,
  );
  const visible = chips.slice(0, visibleCount);
  const folded = chips.slice(visibleCount);
  return (
    <div
      ref={slotRef}
      role="toolbar"
      aria-label={gt("Pin tags")}
      data-testid="sidebar-pin-chips"
      className="flex h-8 min-w-0 flex-1 items-center gap-1 px-0.5"
    >
      {visible.map((chip) => (
        <PinChipButton
          key={chip.slug}
          chip={chip}
          selected={shown.includes(chip.slug)}
          tooltip={tooltipOf(chip)}
          onClick={onChipClick}
        />
      ))}
      {folded.length > 0 ? (
        <PinChipFold chips={folded} shown={shown} tooltipOf={tooltipOf} onChipClick={onChipClick} />
      ) : null}
    </div>
  );
}
