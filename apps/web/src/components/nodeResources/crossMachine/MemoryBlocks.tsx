import type { ClusterMachine } from "@t3tools/client-runtime/state/machineCluster";

import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";

const GIB = 1024 ** 3;

/**
 * One block a machine, as wide as its share of the cluster's memory and as full as its memory is.
 * The tiles' elements already read this to a screen reader.
 */
export function MemoryBlocks({
  machines,
  describe,
}: {
  readonly machines: ReadonlyArray<ClusterMachine>;
  readonly describe: (machine: ClusterMachine) => string;
}) {
  return (
    <div aria-hidden dir="ltr" className="flex min-w-0 gap-1">
      {machines.map((machine) => {
        const { id, label, stressed, memory } = machine;
        if (memory === null) return null;
        const share = Math.min(1, memory.used / memory.total);
        return (
          <Tooltip key={id}>
            <TooltipTrigger
              render={
                <div
                  className="@container/block flex min-w-1.5 basis-0 flex-col"
                  style={{ flexGrow: memory.total / GIB }}
                />
              }
            >
              <span
                className={cn(
                  "hidden h-4 truncate text-2xs @2xl/fleet:block",
                  stressed ? "text-error-foreground" : "text-muted-foreground",
                )}
              >
                <span className="hidden @min-[2.25rem]/block:inline">{label}</span>
              </span>
              <span className="relative block h-6 overflow-hidden rounded-xs border @2xl/fleet:h-13.5">
                <span
                  className={cn(
                    "absolute inset-x-0 bottom-0 border-t",
                    stressed
                      ? "border-(--machine-stress) bg-(--machine-stress)/40"
                      : "border-primary bg-primary/40",
                  )}
                  style={{ height: `${share * 100}%` }}
                />
                <span
                  className={cn(
                    // Clear of the fill's top line: under it, or over a low one.
                    "absolute start-1 hidden font-mono text-2xs @min-[2.25rem]/block:@2xl/fleet:block",
                    share < 0.4 ? "top-0.5" : "bottom-0.5",
                  )}
                >
                  {`${Math.round(memory.used / GIB)}G`}
                </span>
              </span>
            </TooltipTrigger>
            <TooltipPopup side="top">{describe(machine)}</TooltipPopup>
          </Tooltip>
        );
      })}
    </div>
  );
}
