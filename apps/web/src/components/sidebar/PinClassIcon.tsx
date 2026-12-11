import type { PinTagDefinition } from "@t3tools/contracts";
import {
  CalendarClockIcon,
  CrosshairIcon,
  type LucideIcon,
  PinIcon,
  ReplyIcon,
  SirenIcon,
  TargetIcon,
} from "lucide-react";
import { createElement, lazy, Suspense } from "react";

import { cn } from "~/lib/utils";
import { projectIconColorClassName } from "../../projectIconColors";

// The presets render without loading every Lucide icon; a custom class's icon loads them once.
// Crosshair and reply are the earlier presets, still in catalogs users edited.
const PRESET_ICONS: Readonly<Record<string, LucideIcon>> = {
  "calendar-clock": CalendarClockIcon,
  crosshair: CrosshairIcon,
  pin: PinIcon,
  reply: ReplyIcon,
  siren: SirenIcon,
  target: TargetIcon,
};

const LazyLucideIcon = lazy(() =>
  import("../../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LazyLucideIcon(props: { name: string; className: string }) {
      return createElement(lucideIconByName(props.name) ?? PinIcon, {
        className: props.className,
        "aria-hidden": true,
      });
    },
  })),
);

/** A pin class's Lucide icon in its colour. */
export function PinClassIcon({
  definition,
  className,
}: {
  definition: Pick<PinTagDefinition, "icon" | "color">;
  className?: string;
}) {
  // The class colour wins over a caller's muted icon colour.
  const iconClassName = cn("shrink-0", className, projectIconColorClassName(definition.color));
  const Preset = PRESET_ICONS[definition.icon];
  if (Preset !== undefined) return <Preset aria-hidden className={iconClassName} />;
  return (
    <Suspense fallback={<PinIcon aria-hidden className={iconClassName} />}>
      <LazyLucideIcon name={definition.icon} className={iconClassName} />
    </Suspense>
  );
}
