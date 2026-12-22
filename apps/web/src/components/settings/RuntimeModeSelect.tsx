import { managedRuntimeModeDenial } from "@t3tools/client-runtime/contract-labels";
import type { RuntimeMode } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { firstManagedDenial } from "../../state/managedPolicy";
import { resolveRuntimeModeOption } from "../chat/runtimeModeConfig";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";

/** Picks one of `modes` for the environments in scope. An administrator's limit disables the rest. */
export function RuntimeModeSelect<Mode extends RuntimeMode>(props: {
  label: string;
  modes: ReadonlyArray<Mode>;
  value: Mode;
  mixed: boolean;
  sandboxed?: boolean;
  onChange: (mode: Mode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { connectedEnvironments } = useSettingsScope();
  const selected = resolveRuntimeModeOption(props.value, m);
  return (
    <Select
      value={props.mixed ? null : props.value}
      onValueChange={(value) => {
        if (value) props.onChange(value);
      }}
    >
      <SelectTrigger size="sm" aria-label={props.label}>
        {!props.mixed && <selected.icon className="size-3.5 shrink-0 text-muted-foreground" />}
        <SelectValue>
          {props.mixed ? gt({ context: "values differ across targets" })`Mixed` : selected.label}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {props.modes.map((mode) => {
          const option = resolveRuntimeModeOption(mode, m, props.sandboxed);
          const managedReason = firstManagedDenial(
            connectedEnvironments.map((environment) => environment.serverConfig?.managedPolicy),
            (policy) => managedRuntimeModeDenial(policy, mode, m),
          );
          return (
            <SelectItem
              key={mode}
              value={mode}
              disabled={managedReason !== undefined}
              className="min-w-64"
            >
              <div className="grid gap-0.5">
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <option.icon className="size-3.5 shrink-0 text-muted-foreground" />
                  {option.label}
                </span>
                <span className="text-xs leading-4 text-muted-foreground">
                  {managedReason ?? option.description}
                </span>
              </div>
            </SelectItem>
          );
        })}
      </SelectPopup>
    </Select>
  );
}
