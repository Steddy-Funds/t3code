import type { ProjectIconColor } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { createElement, useState } from "react";

import { cn } from "~/lib/utils";
import { lucideIconByName } from "../../lib/lucideIconByName";
import {
  filterProjectIconNames,
  PROJECT_ICON_COLORS,
  projectIconColorClassName,
} from "../../projectIconOptions";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";

export function LucideIcon({ name, className }: { name: string; className?: string }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { className, "aria-hidden": true }) : null;
}

export function iconLabel(name: string): string {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/** The eighteen icon colours as swatches. */
export function IconColorSwatches({
  value,
  onChange,
}: {
  readonly value: ProjectIconColor;
  readonly onChange: (color: ProjectIconColor) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div>
      <div className="mb-2 text-xs font-medium text-muted-foreground">
        <T>Color</T>
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={gt("Icon color")}>
        {PROJECT_ICON_COLORS.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-label={m(option.label)}
            aria-pressed={value === option.value}
            className={cn(
              "flex size-6 items-center justify-center rounded-full border border-transparent outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              value === option.value && "border-foreground/64",
            )}
            onClick={() => onChange(option.value)}
          >
            <span className={cn("size-4 rounded-full", option.swatchClassName)} />
          </button>
        ))}
      </div>
    </div>
  );
}

/** Any Lucide icon by search, drawn in the chosen colour. */
export function LucideIconSearchGrid({
  value,
  color,
  onChange,
  className,
}: {
  readonly value: string;
  readonly color: ProjectIconColor;
  readonly onChange: (name: string) => void;
  /** Sizes the results area; ScrollArea's own `size-full` beats a height class on it. */
  readonly className?: string;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const icons = filterProjectIconNames(query);
  const selectedColorClassName = projectIconColorClassName(color);
  return (
    <>
      {/* Native search inputs clear on Escape even during IME composition. */}
      <Input
        type="text"
        role="searchbox"
        value={query}
        aria-label={gt("Search Lucide icons")}
        placeholder={gt("Search all Lucide icons")}
        onChange={(event) => setQuery(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
          if (!query && !event.repeat) return;
          event.stopPropagation();
          setQuery("");
        }}
      />
      <div className={className ?? "h-64"}>
        <ScrollArea scrollFade>
          {icons.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              <T>No icons found.</T>
            </p>
          ) : (
            <div className="grid grid-cols-8 gap-1 p-0.5 sm:grid-cols-10">
              {icons.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-label={iconLabel(name)}
                  aria-pressed={value === name}
                  className={cn(
                    "flex aspect-square items-center justify-center rounded-md border border-transparent outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    value === name && "border-border bg-accent",
                    selectedColorClassName,
                  )}
                  onClick={() => onChange(name)}
                >
                  <LucideIcon name={name} className="size-5" />
                </button>
              ))}
            </div>
          )}
        </ScrollArea>
      </div>
    </>
  );
}
