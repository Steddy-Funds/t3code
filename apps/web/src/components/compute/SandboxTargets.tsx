import {
  computeCostLabel,
  computeProviderName,
  computeTargetProvider,
  computeResourcesLabel,
  computeStartPriceLabel,
} from "@t3tools/client-runtime/state/compute";
import { computeSizeLabel } from "@t3tools/client-runtime/state/compute-providers";
import type { NewSandbox } from "@t3tools/client-runtime/state/compute-start";
import type { ComputeEligibility, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Badge } from "../ui/badge";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SandboxName } from "./SandboxView";

/** The sandboxes a thread may use now or have made, each with what decides between them. */
export function SandboxTargets({
  options,
  fresh = [],
  value,
  onChange,
  hostName,
}: {
  readonly options: readonly ComputeEligibility[];
  readonly fresh?: readonly NewSandbox[];
  /** A target's id or a new sandbox's key. */
  readonly value: string | undefined;
  readonly onChange: (value: string) => void;
  readonly hostName: (environmentId: EnvironmentId) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <RadioGroup
      aria-label={gt`Sandbox`}
      value={value ?? ""}
      onValueChange={(next) => onChange(String(next))}
    >
      {options.map((option) => (
        <SandboxChoice key={option.target.targetId} option={option} hostName={hostName} />
      ))}
      {fresh.map(({ key, adapter, hourlyMicros, size, startMicros }) => (
        <Choice
          key={key}
          value={key}
          name={gt`New sandbox`}
          cost={hourlyMicros === 0 ? { kind: "included" } : { kind: "metered", hourlyMicros }}
        >
          <span className="text-muted-foreground text-xs wrap-anywhere">
            {computeProviderName(adapter.provider, m, adapter.name)}
            {adapter.environmentId ? ` · ${hostName(adapter.environmentId)}` : null}
          </span>
          {size ? (
            <span className="text-muted-foreground text-xs tabular-nums">
              {computeSizeLabel({ size }, m)}
            </span>
          ) : null}
          {startMicros ? (
            <span className="text-muted-foreground text-xs">
              {computeStartPriceLabel(startMicros, m)}
            </span>
          ) : null}
        </Choice>
      ))}
    </RadioGroup>
  );
}

export function SandboxChoice({
  option: { target, available },
  hostName,
}: {
  readonly option: ComputeEligibility;
  readonly hostName: (environmentId: EnvironmentId) => string;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Choice value={target.targetId} name={<SandboxName name={target.name} />} cost={target.cost}>
      <span className="text-muted-foreground text-xs wrap-anywhere">
        {computeTargetProvider(target, m)} · {hostName(target.environmentId)}
      </span>
      <span className="text-muted-foreground text-xs tabular-nums">
        {gt`${{ resources: computeResourcesLabel(available, m) }} free`}
      </span>
    </Choice>
  );
}

export function Choice({
  value,
  name,
  cost,
  children,
}: {
  readonly value: string;
  readonly name: ReactNode;
  readonly cost?: Parameters<typeof computeCostLabel>[0];
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const isLent = cost?.kind === "metered" && cost.paidBy !== undefined;
  return (
    <label className="flex items-start gap-2.5">
      <Radio className="mt-0.5" value={value} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex min-w-0 font-medium">{name}</span>
          {cost && !isLent ? (
            <Badge variant={cost.kind === "included" ? "secondary" : "warning"} size="sm">
              {computeCostLabel(cost, m)}
            </Badge>
          ) : null}
        </span>
        {isLent ? (
          <span className="text-muted-foreground text-xs wrap-anywhere">
            {computeCostLabel(cost, m)}
          </span>
        ) : null}
        {children}
      </span>
    </label>
  );
}

export function SharedSandbox() {
  return (
    <p>
      <T>
        This sandbox runs for another thread. Each thread has its own folder, but threads in one
        sandbox can read and change each other’s files.
      </T>
    </p>
  );
}
