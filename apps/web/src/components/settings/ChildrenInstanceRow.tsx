import type { ProviderInstanceId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";

export interface ChildrenInstanceOption {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly enabled: boolean;
}

/** `options` are the instances of one driver, `instanceId` among them: agents never change driver. */
export function ChildrenInstanceRow({
  instanceId,
  childrenInstanceId,
  options,
  readOnly,
  onChange,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly childrenInstanceId: ProviderInstanceId | undefined;
  readonly options: ReadonlyArray<ChildrenInstanceOption>;
  readonly readOnly: boolean;
  readonly onChange: (next: ProviderInstanceId | undefined) => void;
}) {
  const gt = useGT();
  const value = childrenInstanceId ?? instanceId;
  if (value === instanceId && options.length < 2) return null;

  const selected = options.find((option) => option.instanceId === value);
  const label = (option: ChildrenInstanceOption) =>
    options.some((other) => other !== option && other.name === option.name)
      ? `${option.name} (${option.instanceId})`
      : option.name;
  const selectedLabel = selected ? label(selected) : value;
  const problem =
    value === instanceId || selected?.enabled
      ? null
      : selected
        ? gt`${{ provider: selectedLabel }} is disabled, so agents here can't start others.`
        : gt`${{ provider: selectedLabel }} no longer exists, so agents here can't start others.`;

  const trigger = (
    <SelectTrigger
      aria-label={gt`Agents started here run on`}
      aria-invalid={problem !== null || undefined}
      className="w-full @min-[32rem]/settings-row:w-56"
      size="sm"
    >
      {problem ? <AlertTriangleIcon className="text-destructive" aria-hidden /> : null}
      <SelectValue dir="auto">{selectedLabel}</SelectValue>
    </SelectTrigger>
  );

  return (
    <SettingsRow
      title={gt`Agents started here run on`}
      control={
        <Select
          value={value}
          disabled={readOnly}
          onValueChange={(next) => {
            if (next === null || next === value) return;
            onChange(next === instanceId ? undefined : next);
          }}
        >
          {problem ? <SharedTooltipTrigger render={trigger} label={problem} /> : trigger}
          <SelectPopup>
            {options.map((option) => (
              <SelectItem
                key={option.instanceId}
                value={option.instanceId}
                label={label(option)}
                disabled={!option.enabled && option.instanceId !== instanceId}
              >
                <span className="flex items-center justify-between gap-4">
                  <span dir="auto">{label(option)}</span>
                  {option.enabled ? null : (
                    <span className="text-muted-foreground text-xs">
                      {gt({ context: "provider status" })`Disabled`}
                    </span>
                  )}
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
