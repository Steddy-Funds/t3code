import { cn } from "../../lib/utils";

export type UsageTone = "error" | "warning" | null;

export function limitTone(left: number, ahead = false): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20 || ahead) return "warning";
  return null;
}

/** A hairline filled from 0 to 100, with an optional marker. */
export function UsageBar({
  fill,
  tone,
  tick = null,
  muted = false,
  color,
}: {
  readonly fill: number;
  readonly tone: UsageTone;
  readonly tick?: number | null;
  readonly muted?: boolean;
  /** Fill while no tone applies, such as a provider's colour. */
  readonly color?: string;
}) {
  return (
    <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
      {fill > 0 ? (
        <span
          className={cn(
            "absolute inset-y-0 start-0 rounded-full",
            "forced-colors:bg-[Highlight]",
            tone === "error"
              ? "bg-error"
              : tone === "warning"
                ? "bg-warning"
                : muted
                  ? "bg-muted-foreground"
                  : "bg-foreground/80",
          )}
          style={{
            width: `max(${fill}%, 6px)`,
            ...(tone === null && color ? { backgroundColor: color } : {}),
          }}
        />
      ) : null}
      {tick !== null ? (
        <span
          aria-hidden
          className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75 rtl:translate-x-1/2"
          style={{ insetInlineStart: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
        />
      ) : null}
    </span>
  );
}
