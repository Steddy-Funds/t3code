import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";
import { advertisedModel, providerCannotRun } from "@t3tools/shared/namedProviderInstance";
import { useGT } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";

export interface NamedInstanceOption {
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  readonly enabled: boolean;
  readonly provider: ServerProvider | undefined;
}

const modelsOnlyOfferedBy = (own: ServerProvider, named: ServerProvider) =>
  named.models.length === 0
    ? []
    : own.models.filter((model) => advertisedModel(named, model.slug) === undefined);

export function NamedInstanceRow({
  instanceId,
  namedInstanceId,
  runs,
  sameDriverOptions,
  readOnly,
  onChange,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly namedInstanceId: ProviderInstanceId | undefined;
  readonly runs: "user-messages" | "started-agents";
  readonly sameDriverOptions: ReadonlyArray<NamedInstanceOption>;
  readonly readOnly: boolean;
  readonly onChange: (next: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const value = namedInstanceId ?? instanceId;
  if (value === instanceId && sameDriverOptions.length < 2) return null;

  const own = sameDriverOptions.find((option) => option.instanceId === instanceId);
  const selected = sameDriverOptions.find((option) => option.instanceId === value);
  const label = (option: NamedInstanceOption) =>
    sameDriverOptions.some((other) => other !== option && other.name === option.name)
      ? `${option.name} (${option.instanceId})`
      : option.name;
  const selectedLabel = selected ? label(selected) : value;
  const ownLabel = own ? label(own) : instanceId;
  const forUser = runs === "user-messages";
  const title = forUser ? gt`Your messages here run on` : gt`Agents started here run on`;

  const unusable = () => {
    if (value === instanceId) return null;
    if (selected?.enabled) {
      return forUser && selected.provider && providerCannotRun(selected.provider)
        ? gt`${{ provider: selectedLabel }} isn't installed or signed in, so your messages stay on ${{ own: ownLabel }}.`
        : null;
    }
    if (selected) {
      return forUser
        ? gt`${{ provider: selectedLabel }} is disabled, so your messages stay on ${{ own: ownLabel }}.`
        : gt`${{ provider: selectedLabel }} is disabled, so agents here can't start others.`;
    }
    return forUser
      ? gt`${{ provider: selectedLabel }} no longer exists, so your messages stay on ${{ own: ownLabel }}.`
      : gt`${{ provider: selectedLabel }} no longer exists, so agents here can't start others.`;
  };
  const missingModels =
    forUser && own?.provider && selected?.enabled && selected.provider
      ? modelsOnlyOfferedBy(own.provider, selected.provider)
      : [];
  const problem = unusable();
  const warning =
    problem ??
    (missingModels.length > 0
      ? gt`${{ provider: selectedLabel }} doesn't offer ${{ models: missingModels.map((model) => model.name).join(", ") }}. Messages with a model it doesn't offer stay on ${{ own: ownLabel }}.`
      : null);

  const trigger = (
    <SelectTrigger
      aria-label={title}
      aria-invalid={problem !== null || undefined}
      className="w-full @min-[32rem]/settings-row:w-56"
      size="sm"
    >
      {warning ? (
        <AlertTriangleIcon className={problem ? "text-destructive" : "text-warning"} aria-hidden />
      ) : null}
      <SelectValue dir="auto">{selectedLabel}</SelectValue>
    </SelectTrigger>
  );

  return (
    <SettingsRow
      title={title}
      control={
        <Select
          value={value}
          disabled={readOnly}
          onValueChange={(next) => {
            if (next === null || next === value) return;
            onChange(next);
          }}
        >
          {warning ? <SharedTooltipTrigger render={trigger} label={warning} /> : trigger}
          <SelectPopup>
            {sameDriverOptions.map((option) => (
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
