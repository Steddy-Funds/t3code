import {
  formatScoreNumber,
  formatScoreUnit,
  type EnvironmentId,
  type ProgressStatus,
  type ThreadId,
} from "@t3tools/contracts";
import { T, Var } from "gt-react";

import { cn } from "~/lib/utils";
import { useThreadProgressRollup } from "../../state/roadmap";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function progressBarFillClassName(status: ProgressStatus, percent: number): string {
  if (status === "blocked") return "bg-destructive";
  if (status === "completed" || percent >= 100) return "bg-success";
  if (status === "in_progress") return "bg-primary";
  return "bg-muted-foreground/45";
}

export function ThreadProgressMark(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const rollup = useThreadProgressRollup({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  if (rollup === null || !rollup.hasScore) return null;

  const unit = formatScoreUnit(rollup.scoreLabel);
  const completedText = formatScoreNumber(rollup.pointsCompleted);
  const totalText = formatScoreNumber(rollup.pointsTotal);
  const fillClass = progressBarFillClassName(rollup.status, rollup.percent);

  return (
    <SharedTooltipTrigger
      side="top"
      label={
        <div className="flex flex-col gap-0.5 text-xs">
          <div className="font-medium tabular-nums">
            <T>
              <Var>{completedText}</Var> / <Var>{totalText}</Var> <Var>{unit}</Var> ·{" "}
              <Var>{rollup.percent}</Var>%
            </T>
          </div>
          {rollup.checkpointsTotal > 0 ? (
            <div className="text-muted-foreground tabular-nums">
              <T>
                <Var>{rollup.checkpointsCompleted}</Var>/<Var>{rollup.checkpointsTotal}</Var>{" "}
                checkpoints
              </T>
            </div>
          ) : null}
          {rollup.childContributions.length > 0 ? (
            <div className="text-muted-foreground tabular-nums">
              <T>
                Includes <Var>{rollup.childContributions.length}</Var> child threads
              </T>
            </div>
          ) : null}
        </div>
      }
      render={
        <span
          data-testid={`sidebar-thread-progress-${props.threadId}`}
          className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-muted/65 px-1.5 py-0.5 text-3xs leading-none font-medium text-muted-foreground tabular-nums whitespace-nowrap"
        />
      }
    >
      <span aria-hidden className="relative h-1 w-6 overflow-hidden rounded-full bg-foreground/12">
        <span
          className={cn("block h-full rounded-full", fillClass)}
          style={{ width: `${rollup.percent}%` }}
        />
      </span>
      <span>{rollup.percent}%</span>
    </SharedTooltipTrigger>
  );
}
