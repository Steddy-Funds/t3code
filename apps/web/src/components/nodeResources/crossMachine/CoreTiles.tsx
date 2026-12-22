import {
  CLUSTER_HISTORY_MS,
  type ClusterMachine,
} from "@t3tools/client-runtime/state/machineCluster";
import {
  coreTilePaths,
  layoutCoreTiles,
  TILE_NAME_HEIGHT,
} from "@t3tools/client-runtime/state/machineCoreTiles";
import { Link } from "@tanstack/react-router";
import { memo, useState } from "react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { type ChartSource, useChartCanvas } from "../charts/chartCanvas";
import type { FleetRowProps } from "./FleetRow";

// New loads arrive as props, and each render repaints once.
const PROPS_ONLY: ChartSource = { subscribe: () => () => {} };

const path = (data: string) => new Path2D(data);

/**
 * Every core of the cluster as a tile, grouped by machine. All tiles are one canvas; over it lies
 * one element a machine, which names it, opens it and is all a screen reader hears.
 */
export function CoreTiles({
  machines,
  nowMs,
  describe,
  opens,
}: {
  readonly machines: ReadonlyArray<ClusterMachine>;
  readonly nowMs: number;
  readonly describe: (machine: ClusterMachine) => string;
  readonly opens: (id: string) => FleetRowProps["opens"];
}) {
  const [width, setWidth] = useState(0);
  const layout = layoutCoreTiles(
    machines.map(({ perCore }) => perCore.length),
    width,
  );
  const canvasRef = useChartCanvas(
    PROPS_ONLY,
    ({ context, color }) => {
      const paths = coreTilePaths(layout, machines, { nowMs, spanMs: CLUSTER_HISTORY_MS });
      context.lineWidth = 1;
      context.strokeStyle = color("--border");
      context.stroke(path(paths.outline));
      for (const [load, name] of [
        [paths.normal, "--primary"],
        [paths.stressed, "--machine-stress"],
      ] as const) {
        context.fillStyle = context.strokeStyle = color(name);
        context.globalAlpha = 0.4;
        context.fill(path(load.area));
        context.globalAlpha = 1;
        context.stroke(path(load.line));
      }
      return "";
    },
    () => layout.height,
  );
  return (
    <div
      // The canvas counts from the left, whatever the page's direction.
      dir="ltr"
      ref={(element) =>
        element === null
          ? undefined
          : observeResize(element, ([entry]) => setWidth(entry?.contentRect.width ?? 0))
      }
      className="relative min-w-0"
      style={{ height: layout.height }}
    >
      <canvas aria-hidden ref={canvasRef} className="absolute inset-0 w-full" />
      {width === 0
        ? null
        : machines.map((machine, index) => {
            const { x, y, width: groupWidth, height } = layout.groups[index]!;
            return (
              <MachineTarget
                key={machine.id}
                label={machine.label}
                text={describe(machine)}
                stressed={machine.stressed}
                opens={opens(machine.id)}
                x={x}
                y={y - TILE_NAME_HEIGHT}
                width={groupWidth}
                height={height + TILE_NAME_HEIGHT}
              />
            );
          })}
    </div>
  );
}

/** Memoised so that a sample re-renders its own machine, not every link and tooltip. */
const MachineTarget = memo(function MachineTarget({
  label,
  text,
  stressed,
  opens,
  x,
  y,
  width,
  height,
}: {
  readonly label: string;
  readonly text: string;
  readonly stressed: boolean;
  readonly opens: FleetRowProps["opens"];
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}) {
  const props = {
    "aria-label": text,
    className: cn(
      "absolute flex rounded-sm text-start text-2xs outline-none",
      opens !== null &&
        "hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
      stressed ? "text-error-foreground" : "text-muted-foreground",
    ),
    style: { left: x, top: y, width, height },
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opens === null ? (
            <span role="img" {...props} />
          ) : typeof opens === "function" ? (
            <button type="button" onClick={opens} {...props} />
          ) : (
            <Link to="/machines/$environmentId" params={{ environmentId: opens }} {...props} />
          )
        }
      >
        <span aria-hidden className="min-w-0 truncate">
          {label}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top">{text}</TooltipPopup>
    </Tooltip>
  );
});
