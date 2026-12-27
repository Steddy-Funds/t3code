import {
  computeStartPriceLabel,
  computeTakeUncommittedLabel,
  computeUncommitted,
  computeUncommittedCount,
  computeUncommittedDetail,
  computeUncommittedLabel,
} from "@t3tools/client-runtime/state/compute";
import {
  computeMostCost,
  computeSandboxAtLabel,
  computeSandboxLabel,
  computePlaceBlockedLabel,
  computePlaceNote,
} from "@t3tools/client-runtime/state/compute-start";
import { computeRunAgainLabel, type DraftFromRun } from "@t3tools/client-runtime/state/compute-run";
import type {
  ComputeAdapterId,
  ComputeStartChoice,
  ComputeStartPlace,
  ComputeStartProblem,
  ComputeThreadStart,
  EnvironmentId,
  RuntimeMode,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { BoxIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";

import { useEnvironmentQueryData } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { sandboxAt } from "./BranchToolbar.logic";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useSandboxTime } from "./compute/SandboxStatus";
import { Checkbox } from "./ui/checkbox";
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
  /** The providers to pick from. Empty where there is nothing to pick. */
  readonly choices: readonly ComputeStartChoice[];
  /** The provider picked for this draft, and what it offers. Nothing once it takes no new ones. */
  readonly pickedId: ComputeAdapterId | undefined;
  readonly picked: ComputeStartChoice | undefined;
  /** Whether it takes the checkout's uncommitted changes along. */
  readonly uncommitted: boolean;
}

/** What the workspace menus select for it. */
export const draftSandboxValue = ({ pickedId }: DraftPlace) =>
  pickedId ? sandboxAt(pickedId) : "sandbox";

export function useSandboxPlaceLabel(draftPlace: DraftPlace | undefined) {
  const m = useMessages();
  const gt = useGT();
  const formatTime = useSandboxTime();
  if (draftPlace?.fromRun) return computeRunAgainLabel(draftPlace.fromRun.files, formatTime, m);
  if (draftPlace?.picked) return computeSandboxAtLabel(draftPlace.picked, m);
  return draftPlace?.pickedId && draftPlace.offer.choices
    ? gt`Sandbox · provider not available`
    : computeSandboxLabel(m);
}

/** Below "Sandbox", for whoever wants a certain provider. */
export function SandboxChoiceContent({ choice }: { readonly choice: ComputeStartChoice }) {
  const m = useMessages();
  const cost = computeMostCost(choice, m);
  return (
    <span className="flex min-w-0 flex-col ps-4.5">
      <span className="wrap-anywhere">{choice.name}</span>
      {cost ? <span className="text-muted-foreground text-xs">{cost}</span> : null}
      {choice.maxStartMicros ? (
        <span className="text-muted-foreground text-xs wrap-anywhere">
          {computeStartPriceLabel(choice.maxStartMicros, m)}
        </span>
      ) : null}
    </span>
  );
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
  offer,
  runtimeMode,
}: {
  readonly offer: ComputeThreadStart | null;
  readonly runtimeMode: RuntimeMode;
}) {
  const m = useMessages();
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <BoxIcon className="mt-1 size-3 shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span>{computeSandboxLabel(m)}</span>
        {offer ? (
          <span className="text-muted-foreground text-xs wrap-anywhere">
            {computePlaceNote(offer, runtimeMode, m)}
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
      onlyWhenTruncated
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

/** Said before sending: a sandbox starts from a commit, so edits in the checkout come along only if asked. */
export function UncommittedNote({
  environmentId,
  cwd,
  base,
  taken,
  disabled,
  onTake,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly base: DraftPlace["base"];
  readonly taken: boolean;
  readonly disabled: boolean;
  /** Absent for a server that can't take them. */
  readonly onTake: ((taken: boolean) => void) | undefined;
}) {
  const m = useMessages();
  const uncommitted = computeUncommitted(
    useEnvironmentQueryData(vcsEnvironment.status({ environmentId, input: { cwd } })),
    base,
  );
  if (uncommitted === null) return null;
  const detail = (
    <span className="flex flex-col">
      {computeUncommittedDetail(uncommitted, m, onTake !== undefined).map((line) => (
        <span key={line} className="wrap-anywhere">
          {line}
        </span>
      ))}
    </span>
  );
  if (onTake) {
    const label = computeTakeUncommittedLabel(uncommitted.count, m);
    return (
      <SharedTooltipTrigger
        render={
          <label
            className="inline-flex h-7 min-w-0 items-center gap-1.5 px-1.75 sm:h-6"
            data-composer-context-control
          />
        }
        label={detail}
      >
        <Checkbox
          aria-label={label}
          checked={taken}
          disabled={disabled}
          onCheckedChange={(checked) => onTake(checked)}
        />
        <span className="hidden group-data-[compact]/composer-context:inline">
          {computeUncommittedCount(uncommitted.count)}
        </span>
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </SharedTooltipTrigger>
    );
  }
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
      label={detail}
    >
      <TriangleAlertIcon className="size-3 shrink-0" />
      <span className="hidden group-data-[compact]/composer-context:inline">
        {computeUncommittedCount(uncommitted.count)}
      </span>
      <ComposerContextLabel>{label}</ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}
