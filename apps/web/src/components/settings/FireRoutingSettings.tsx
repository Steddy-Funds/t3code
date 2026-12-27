import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ModelSelection,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { useGT, useMessages } from "gt-react";

import {
  useClientSettings,
  useEnvironmentSettings,
  useUpdateEnvironmentSettings,
} from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import {
  type EnvironmentPresentation,
  useEnvironments,
  useEnvironmentProvidersIgnoringCheckedAt,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useMailboxEnvironmentId } from "../../state/mailbox";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { resolveDefaultModelSettingsPresentation } from "./ProjectDefaultsSettings.logic";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function FireRoutingSettings({
  onSelect,
}: {
  readonly onSelect: (environmentId: EnvironmentId | null) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { environments } = useEnvironments();
  const selected = useClientSettings((settings) => settings.fireEnvironmentId);
  const mailbox = useMailboxEnvironmentId();
  const primary = usePrimaryEnvironmentId();
  const machines = environments.filter(
    ({ serverConfig }) =>
      serverConfig?.environment.capabilities.fireDesktop ||
      serverConfig?.environment.capabilities.fire,
  );
  const connected = machines.filter((machine) => machine.connection.phase === "connected");
  const automatic =
    machines.find(({ environmentId }) => environmentId === mailbox) ??
    connected.find(
      ({ environmentId, serverConfig }) =>
        environmentId === primary && serverConfig?.environment.capabilities.fireDesktop,
    ) ??
    connected.find(({ serverConfig }) => serverConfig?.environment.capabilities.fireDesktop) ??
    connected.find(({ environmentId }) => environmentId === primary) ??
    connected[0];
  const chosen = selected ?? automatic?.environmentId ?? null;
  const machine = machines.find(({ environmentId }) => environmentId === chosen);
  const items = machines.map(({ environmentId, label }) => ({ value: environmentId, label }));
  if (!machine && chosen !== null) {
    const known = environments.find(({ environmentId }) => environmentId === chosen);
    items.unshift({
      value: chosen,
      label: known?.label ?? gt`A machine this app isn't connected to`,
    });
  }
  const machineSetting = setting("fire-machine");
  return (
    <>
      <SettingsRow
        {...machineSetting}
        description={gt`Choose an always-on machine, such as the one that handles your mailbox.`}
        resetAction={
          selected !== null ? (
            <SettingResetButton
              ariaLabel={gt`Choose a machine automatically`}
              onClick={() => onSelect(null)}
            />
          ) : null
        }
        control={
          items.length === 0 ? (
            <span className="text-sm text-muted-foreground">{gt`No machine available`}</span>
          ) : items.length === 1 && machine ? (
            <span className="max-w-64 truncate text-sm">{machine.label}</span>
          ) : (
            <Select
              items={items}
              value={chosen}
              onValueChange={(next) => {
                if (next !== null) onSelect(next);
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-48" aria-label={machineSetting.title}>
                <SelectValue placeholder={gt`Choose a machine`} />
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {items.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )
        }
      />
      {machine && machine.connection.phase === "connected" ? (
        <FireModelSetting key={machine.environmentId} machine={machine} />
      ) : (
        <SettingsRow
          {...setting("fire-model")}
          control={<span className="text-sm text-muted-foreground">{gt`Machine unavailable`}</span>}
        />
      )}
    </>
  );
}

function FireModelSetting({ machine }: { readonly machine: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting()("fire-model");
  const { environmentId, serverConfig } = machine;
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const active =
    settings.fire.modelSelection ??
    resolveDefaultModelSettingsPresentation(
      { entries, providers, settings, projectId: null },
      messages,
    ).selection;
  const policy = serverConfig?.managedPolicy;
  const locked =
    policy &&
    (isManagedSettingPath(policy, "fire") || isManagedSettingPath(policy, "fire.modelSelection"))
      ? gt`Managed by ${{ organization: policy.organization }}.`
      : !canWrite
        ? gt`This connection lacks permission to change settings on ${{ environments: machine.label }}.`
        : undefined;
  const saveModel = (modelSelection: ModelSelection | null) =>
    updateSettings({ fire: { modelSelection } });

  return (
    <SettingsRow
      {...setting}
      managed={locked}
      resetAction={
        !locked && settings.fire.modelSelection !== null ? (
          <SettingResetButton
            ariaLabel={gt`Reset routing model to default`}
            onClick={() => saveModel(null)}
          />
        ) : null
      }
      control={
        active === null ? (
          <span className="text-sm text-muted-foreground">{gt`No provider available.`}</span>
        ) : (
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={Boolean(locked)}
            activeInstanceId={active.instanceId}
            model={active.model}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={getCustomModelOptionsByInstance(
              settings,
              providers,
              active.instanceId,
              active.model,
            )}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            triggerAriaLabel={setting.title}
            onInstanceModelChange={(instanceId, model) =>
              saveModel(createModelSelection(instanceId, model))
            }
          />
        )
      }
    />
  );
}
