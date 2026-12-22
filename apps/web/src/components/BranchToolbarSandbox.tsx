import {
  computeUncommitted,
  computeUncommittedCount,
  computeUncommittedDetail,
  computeUncommittedLabel,
} from "@t3tools/client-runtime/state/compute";
import {
  computeSandboxLabel,
  computePlaceBlockedLabel,
  computePlaceReason,
} from "@t3tools/client-runtime/state/compute-start";
import { computeRunAgainLabel } from "@t3tools/client-runtime/state/compute-run";
import type {
  ComputeStartPlace,
  ComputeStartProblem,
  ComputeThreadStart,
  EnvironmentId,
  RuntimeMode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { BoxIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";

import type { DraftFromRun } from "~/composerDraftStore";
import { useEnvironmentQueryData } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useSandboxTime } from "./compute/SandboxStatus";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Where the draft's thread will run, on a server that can start it in a sandbox. */
export interface DraftPlace {
  readonly offer: ComputeThreadStart;
  readonly place: ComputeStartPlace;
  readonly runtimeMode: RuntimeMode;
  /** Why the draft fell back to the machine although a sandbox is the default. */
  readonly blocked: ComputeStartProblem | undefined;
  /** Whether it was picked for this draft, rather than the server's default. */
  readonly chosen: boolean;
  /** The branch it starts from, or null for whatever the checkout is on. */
  readonly base: string | null;
  /** The run it takes its files from, in place of a branch. */
  readonly fromRun: DraftFromRun | undefined;
}

export function useSandboxPlaceLabel(draftPlace: DraftPlace | undefined) {
  const m = useMessages();
  const formatTime = useSandboxTime();
  return draftPlace?.fromRun
    ? computeRunAgainLabel(draftPlace.fromRun.files, formatTime, m)
    : computeSandboxLabel(m);
}

/** Several models were asked at once: where each of them starts. */
export function useEachModelStarts(draftPlace: DraftPlace | undefined) {
  const gt = useGT();
  if (draftPlace?.place !== "sandbox") return gt`Each model starts in its own worktree.`;
  return draftPlace.chosen
    ? gt`Each model starts in a sandbox with its own files.`
    : gt`Each model starts in a sandbox with its own files, or in its own worktree where its agent can’t run in one.`;
}

export function SandboxItemContent({
  problem,
  runtimeMode,
}: {
  readonly problem: ComputeStartProblem | undefined;
  readonly runtimeMode: RuntimeMode;
}) {
  const m = useMessages();
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <BoxIcon className="mt-1 size-3 shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span>{computeSandboxLabel(m)}</span>
        {problem ? (
          <span className="text-muted-foreground text-xs wrap-anywhere">
            {computePlaceReason(problem, runtimeMode, m)}
          </span>
        ) : null}
      </span>
    </span>
  );
}

export function SandboxBlockedIcon({ blocked, runtimeMode }: DraftPlace) {
  const m = useMessages();
  return blocked ? (
    <SharedTooltipTrigger
      render={<span className="inline-flex shrink-0" />}
      label={computePlaceBlockedLabel(blocked, runtimeMode, m)}
    >
      <InfoIcon className="size-3" />
    </SharedTooltipTrigger>
  ) : null;
}

/** Said before sending: a sandbox is the default, and this thread can't have one. */
export function SandboxBlockedNote({ blocked, runtimeMode }: DraftPlace) {
  const m = useMessages();
  if (blocked === undefined) return null;
  const label = computePlaceBlockedLabel(blocked, runtimeMode, m);
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="status"
          aria-label={label}
          tabIndex={0}
          className="inline-flex h-7 min-w-0 items-center gap-1.5 px-1.75 sm:h-6"
          data-composer-context-control
        />
      }
      label={label}
    >
      <InfoIcon className="size-3 shrink-0" />
      <ComposerContextLabel>{label}</ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}

/** Said before sending: a sandbox starts from a commit, so edits in the checkout stay behind. */
export function UncommittedNote({
  environmentId,
  cwd,
  base,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly base: DraftPlace["base"];
}) {
  const m = useMessages();
  const uncommitted = computeUncommitted(
    useEnvironmentQueryData(vcsEnvironment.status({ environmentId, input: { cwd } })),
    base,
  );
  if (uncommitted === null) return null;
  const label = computeUncommittedLabel(uncommitted.count, m);
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="status"
          aria-label={label}
          tabIndex={0}
          className="inline-flex h-7 min-w-0 items-center gap-1.5 px-1.75 text-warning-foreground sm:h-6"
          data-composer-context-control
        />
      }
      label={
        <span className="flex flex-col">
          {computeUncommittedDetail(uncommitted, m).map((line) => (
            <span key={line} className="wrap-anywhere">
              {line}
            </span>
          ))}
        </span>
      }
    >
      <TriangleAlertIcon className="size-3 shrink-0" />
      <span className="hidden group-data-[compact]/composer-context:inline">
        {computeUncommittedCount(uncommitted.count)}
      </span>
      <ComposerContextLabel>{label}</ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}
