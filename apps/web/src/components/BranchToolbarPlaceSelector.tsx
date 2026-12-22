import {
  computeFailureCopy,
  type ComputePlace,
  type ComputePlaceOffer,
  computeProviderName,
} from "@t3tools/client-runtime/state/compute";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { BoxIcon, MonitorIcon, TriangleAlertIcon } from "lucide-react";

import { useEnvironmentQuerySelector } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import { ComposerSelectControl } from "./chat/ComposerControl";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { useDurationLabel } from "./compute/SandboxView";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectValue,
} from "./ui/select";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** Where the draft's thread will run, on a server that can start it in a sandbox. */
export interface DraftPlace {
  readonly offer: ComputePlaceOffer;
  readonly place: ComputePlace;
  /** The branch picked to start from, or null for whatever the checkout is on. */
  readonly base: string | null;
  readonly onChange: (place: ComputePlace) => void;
}

export const usePlaceLabel = () => {
  const gt = useGT();
  return (place: ComputePlace) => (place === "sandbox" ? gt`New sandbox` : gt`This machine`);
};

export function PlaceItemContent({
  place,
  offer,
}: {
  readonly place: ComputePlace;
  readonly offer: ComputePlaceOffer;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = usePlaceLabel();
  const duration = useDurationLabel();
  const { sandbox } = offer;
  const Icon = place === "sandbox" ? BoxIcon : MonitorIcon;
  return (
    <span className="flex min-w-0 items-start gap-1.5">
      <Icon className="mt-1 size-3" />
      <span className="flex min-w-0 flex-col">
        <span>{label(place)}</span>
        {place === "sandbox" ? (
          <span className="text-muted-foreground text-xs wrap-anywhere">
            {"code" in sandbox
              ? computeFailureCopy(sandbox, m)
              : gt`${{ provider: computeProviderName(sandbox.provider, m) }}, up to ${{ time: duration(Math.max(1, Math.round(sandbox.seconds / 360)) * 360) }}`}
          </span>
        ) : null}
      </span>
    </span>
  );
}

export function BranchToolbarPlaceSelector({ offer, place, onChange }: Omit<DraftPlace, "base">) {
  const gt = useGT();
  const m = useMessages();
  const label = usePlaceLabel();
  const composerFloatingLayerProps = useComposerMenuProps();
  const blocked = "code" in offer.sandbox ? offer.sandbox : null;
  const Icon = place === "sandbox" ? BoxIcon : MonitorIcon;
  return (
    <Select
      modal={false}
      value={place}
      onValueChange={(value) => {
        if (value !== null) onChange(value);
      }}
      items={{ sandbox: label("sandbox"), machine: label("machine") }}
    >
      <SharedTooltipTrigger
        render={
          <ComposerSelectControl
            size="xs"
            className="min-w-0 shrink"
            aria-label={gt`Runs in`}
            data-composer-context-control
          />
        }
        label={blocked ? computeFailureCopy(blocked, m) : gt`Runs in: ${{ place: label(place) }}`}
      >
        <Icon className="size-3" />
        <ComposerContextLabel>
          <SelectValue />
        </ComposerContextLabel>
      </SharedTooltipTrigger>
      <SelectPopup
        alignItemWithTrigger={false}
        {...composerFloatingLayerProps}
        className="w-[min(18rem,calc(100vw-2rem))]"
      >
        <SelectGroup>
          <SelectGroupLabel>
            <T context="where a new thread runs: in a sandbox or on this machine">Runs in</T>
          </SelectGroupLabel>
          <SelectItem value="sandbox" disabled={blocked !== null}>
            <PlaceItemContent place="sandbox" offer={offer} />
          </SelectItem>
          <SelectItem value="machine">
            <PlaceItemContent place="machine" offer={offer} />
          </SelectItem>
        </SelectGroup>
      </SelectPopup>
    </Select>
  );
}

type StatusResult = Atom.Type<ReturnType<typeof vcsEnvironment.status>>;
const changedFiles = (result: StatusResult) => {
  const tree = AsyncResult.getOrElse(result, () => null)?.workingTree;
  return tree?.fileCount ?? tree?.files.length ?? 0;
};
const currentBranch = (result: StatusResult) =>
  AsyncResult.getOrElse(result, () => null)?.refName ?? null;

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
  const gt = useGT();
  const status = vcsEnvironment.status({ environmentId, input: { cwd } });
  const count = useEnvironmentQuerySelector(status, changedFiles);
  const current = useEnvironmentQuerySelector(status, currentBranch);
  if (count === 0 || (base !== null && base !== current)) return null;
  const note = gt`${plural(
    { count },
    {
      one: part`${{ count }} uncommitted change won’t come along.`,
      other: part`${{ count }} uncommitted changes won’t come along.`,
    },
  )}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="status"
          className="inline-flex h-7 min-w-0 items-center gap-1.5 px-1.75 text-warning-foreground sm:h-6"
          data-composer-context-control
        />
      }
      label={note}
    >
      <TriangleAlertIcon className="size-3 shrink-0" />
      <ComposerContextLabel>{note}</ComposerContextLabel>
    </SharedTooltipTrigger>
  );
}
