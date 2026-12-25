import type { OutageTone } from "@t3tools/client-runtime/provider-outages";

import { cn } from "../../lib/utils";

export function OutageDot({
  tone,
  corner = false,
}: {
  readonly tone: OutageTone;
  readonly corner?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-outage-dot={tone}
      className={cn(
        "size-2 shrink-0 rounded-full",
        tone === "act" ? "bg-destructive" : "border-2 border-muted-foreground bg-background",
        corner && "pointer-events-none absolute -top-0.5 -right-0.5 z-40",
      )}
    />
  );
}
