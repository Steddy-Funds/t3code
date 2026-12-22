import {
  computeCostLabel,
  computeProviderName,
  computeResourcesLabel,
} from "@t3tools/client-runtime/state/compute";
import type { ComputeEligibility } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { Badge } from "../ui/badge";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SandboxName } from "./SandboxView";

/** The sandboxes a thread may use now, each with what decides between them. */
export function SandboxTargets({
  options,
  value,
  onChange,
  hostName,
}: {
  readonly options: readonly ComputeEligibility[];
  readonly value: ComputeEligibility | undefined;
  readonly onChange: (targetId: string) => void;
  readonly hostName: (environmentId: ComputeEligibility["target"]["environmentId"]) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <RadioGroup
      aria-label={gt`Sandbox`}
      value={value?.target.targetId ?? ""}
      onValueChange={(next) => onChange(String(next))}
    >
      {options.map(({ target, available }) => (
        <label key={target.targetId} className="flex items-start gap-2.5">
          <Radio className="mt-0.5" value={target.targetId} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <span className="flex min-w-0 font-medium">
                <SandboxName name={target.name} />
              </span>
              <Badge variant={target.cost.kind === "included" ? "secondary" : "warning"} size="sm">
                {computeCostLabel(target.cost, m)}
              </Badge>
            </span>
            <span className="text-muted-foreground text-xs wrap-anywhere">
              {computeProviderName(target.provider, m)} · {hostName(target.environmentId)}
            </span>
            <span className="text-muted-foreground text-xs tabular-nums">
              {gt`${{ resources: computeResourcesLabel(available, m) }} free`}
            </span>
          </span>
        </label>
      ))}
    </RadioGroup>
  );
}
