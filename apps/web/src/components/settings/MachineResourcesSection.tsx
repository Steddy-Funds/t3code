import { useMessages } from "gt-react";
import { msg, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import {
  AuthSettingsWriteScope,
  DEFAULT_MACHINE_THRESHOLDS,
  type EnvironmentId,
  type ExecutionEnvironmentPlatformOs,
  type MachineThresholds,
  MachineThresholdsPatch,
  type ModelSelection,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { SettingsIcon } from "lucide-react";

import { resolveMachineBucketsModel } from "@t3tools/shared/machineBuckets";
import { createModelSelection } from "@t3tools/shared/model";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { MachineBucketList } from "../nodeResources/buckets/MachineBucketList";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type ThresholdKey = keyof MachineThresholds;

interface ThresholdField {
  readonly key: ThresholdKey;
  readonly title: string;
  readonly description: string;
  readonly unit: "per core" | "%" | "s";
  /** Shown value = stored value × scale. */
  readonly scale: number;
  readonly boundsMessage: string;
  readonly appliesTo: (os: ExecutionEnvironmentPlatformOs) => boolean;
}

const isPatchValid = Schema.is(MachineThresholdsPatch);
const notWindows = (os: ExecutionEnvironmentPlatformOs) => os !== "windows";
const everywhere = () => true;
// The monitor reads NVIDIA and Intel GPUs on Linux and Windows only.
const hasGpuCollection = (os: ExecutionEnvironmentPlatformOs) => os !== "darwin";
const HOLD_BOUNDS = "Use 0 to 3600 seconds.";
const PERCENT_BOUNDS = "Use a percent above 0, up to 100.";

function useThresholdFields(): ReadonlyArray<ThresholdField> {
  const resolveMessage = useMessages();
  return [
    {
      key: "loadPerCore",
      title: resolveMessage(msg("Load per core")),
      description: resolveMessage(
        msg("Load per core for older guards without machine pressure readings."),
      ),
      unit: "per core",
      scale: 1,
      boundsMessage: resolveMessage(msg("Use a number above 0.")),
      appliesTo: notWindows,
    },
    {
      key: "windowsCpuPercent",
      title: resolveMessage(msg("CPU used")),
      description: resolveMessage(
        msg("CPU use for older Windows guards without machine pressure readings."),
      ),
      unit: "%",
      scale: 1,
      boundsMessage: PERCENT_BOUNDS,
      appliesTo: (os) => os === "windows",
    },
    {
      key: "windowsCpuHoldMs",
      title: resolveMessage(msg("CPU hold")),
      description: resolveMessage(msg("How long CPU use must stay above its threshold.")),
      unit: "s",
      scale: 1 / 1000,
      boundsMessage: HOLD_BOUNDS,
      appliesTo: (os) => os === "windows",
    },
    {
      key: "memoryUsedPercent",
      title: resolveMessage(msg("RAM used")),
      description: resolveMessage(
        msg("Memory use for older guards without machine pressure readings."),
      ),
      unit: "%",
      scale: 1,
      boundsMessage: PERCENT_BOUNDS,
      appliesTo: (os) => os !== "darwin",
    },
    {
      key: "gpuVramUsedPercent",
      title: resolveMessage(msg("GPU memory used")),
      description: resolveMessage(msg("VRAM used on an NVIDIA GPU. Stressed at or above.")),
      unit: "%",
      scale: 1,
      boundsMessage: PERCENT_BOUNDS,
      appliesTo: hasGpuCollection,
    },
    {
      key: "gpuUtilPercent",
      title: resolveMessage(msg("GPU busy")),
      description: resolveMessage(
        msg("Utilisation of any GPU. A suspended GPU is never woken to check."),
      ),
      unit: "%",
      scale: 1,
      boundsMessage: PERCENT_BOUNDS,
      appliesTo: hasGpuCollection,
    },
    {
      key: "gpuUtilHoldMs",
      title: resolveMessage(msg("GPU busy hold")),
      description: resolveMessage(
        msg("How long a GPU must stay busy before the machine counts as stressed."),
      ),
      unit: "s",
      scale: 1 / 1000,
      boundsMessage: HOLD_BOUNDS,
      appliesTo: hasGpuCollection,
    },
    {
      key: "enterHoldMs",
      title: resolveMessage(msg("Hold before stressed")),
      description: resolveMessage(
        msg("How long a rule must stay tripped before the machine counts as stressed."),
      ),
      unit: "s",
      scale: 1 / 1000,
      boundsMessage: HOLD_BOUNDS,
      appliesTo: everywhere,
    },
    {
      key: "exitFactor",
      title: resolveMessage(msg("Clears below")),
      description: resolveMessage(
        msg("Share of each threshold the machine must drop under to clear."),
      ),
      unit: "%",
      scale: 100,
      boundsMessage: PERCENT_BOUNDS,
      appliesTo: everywhere,
    },
    {
      key: "exitHoldMs",
      title: resolveMessage(msg("Hold before clearing")),
      description: resolveMessage(msg("How long the machine must stay under before it clears.")),
      unit: "s",
      scale: 1 / 1000,
      boundsMessage: HOLD_BOUNDS,
      appliesTo: everywhere,
    },
  ];
}

const formatShown = (stored: number, scale: number) => String(Number((stored * scale).toFixed(3)));

type NumberField = Pick<ThresholdField, "title" | "unit" | "scale" | "boundsMessage">;

function toStored(field: NumberField, shown: number): number {
  const stored = shown / field.scale;
  return field.unit === "s" ? Math.round(stored) : stored;
}

export function MachineSettingsToggle({
  label,
  open,
  onToggle,
}: {
  readonly label: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();

  return (
    <Button
      type="button"
      variant="ghost-muted"
      size="icon-xs"
      aria-expanded={open}
      aria-label={gt`Machine settings for ${{ label }}`}
      onClick={onToggle}
    >
      <SettingsIcon className="size-3.5" />
    </Button>
  );
}

/** Thresholds for one machine, saved to that machine's server settings. */
export function MachineResourcesSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();

  const thresholdFields = useThresholdFields();
  const searchableSetting = useSearchableSetting();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  if (config?.environment.capabilities.machineResources !== true) return null;

  const os = config.environment.platform.os;
  const thresholds = config.settings.machineResources.thresholds;
  const fields = thresholdFields.filter((field) => field.appliesTo(os));
  const changedKeys = fields
    .map((field) => field.key)
    .filter((key) => thresholds[key] !== DEFAULT_MACHINE_THRESHOLDS[key]);
  const saveThresholds = (patch: MachineThresholdsPatch, onFailed?: () => void) =>
    updateSettings(
      { machineResources: { thresholds: patch } },
      onFailed ? { onFailed } : undefined,
    );
  const resetKeys = (keys: ReadonlyArray<ThresholdKey>) =>
    saveThresholds(Object.fromEntries(keys.map((key) => [key, DEFAULT_MACHINE_THRESHOLDS[key]])));

  return (
    <div className="mt-2 border-t border-border/50 pt-2">
      <div className="flex items-center gap-2 px-3 sm:px-4">
        <h3 className="flex-1 text-sm font-semibold text-foreground">
          {searchableSetting("machine-stress-thresholds").title}
        </h3>
        {canWrite && changedKeys.length > 0 ? (
          <Button size="xs" variant="ghost" onClick={() => resetKeys(changedKeys)}>
            {gt`Reset to defaults`}
          </Button>
        ) : null}
      </div>
      {canWrite ? null : (
        <p className="px-3 pt-1 text-xs text-muted-foreground sm:px-4">
          {gt`This connection lacks permission to change settings on this machine.`}
        </p>
      )}
      {fields.map((field) => (
        <SettingsRow
          key={field.key}
          title={field.title}
          description={field.description}
          resetAction={
            canWrite && thresholds[field.key] !== DEFAULT_MACHINE_THRESHOLDS[field.key] ? (
              <SettingResetButton
                ariaLabel={gt`Reset ${{ title: field.title }} to default`}
                onClick={() => resetKeys([field.key])}
              />
            ) : null
          }
          control={
            <ThresholdInput
              field={field}
              stored={thresholds[field.key]}
              isValid={(next) => isPatchValid({ [field.key]: next })}
              disabled={!canWrite}
              onCommit={(stored, onFailed) => saveThresholds({ [field.key]: stored }, onFailed)}
            />
          }
        />
      ))}
      {os === "darwin" ? (
        <SettingsRow
          title={gt`Memory`}
          description={gt`macOS counts cache as used, so memory pressure reaching critical replaces the RAM rule.`}
        />
      ) : null}
      {config.environment.capabilities.loadGuard === true ? (
        <LoadManagementSettings
          environmentId={environmentId}
          settings={config.settings}
          pauses={config.environment.capabilities.loadPause === true}
          canWrite={canWrite}
        />
      ) : null}
      {config.environment.capabilities.machineAutoBuckets === true ? (
        <AutoBucketsSettings
          environmentId={environmentId}
          settings={config.settings}
          canWrite={canWrite}
        />
      ) : null}
      <div className="px-3 pt-2 sm:px-4">
        <MachineBucketList environmentId={environmentId} />
      </div>
    </div>
  );
}

const LOAD_HOLD_MAX_SECONDS = 3600;
const isLoadHoldSeconds = (seconds: number) =>
  Number.isInteger(seconds) && seconds >= 0 && seconds <= LOAD_HOLD_MAX_SECONDS;

function LoadManagementSettings({
  environmentId,
  settings,
  pauses,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly pauses: boolean;
  readonly canWrite: boolean;
}) {
  const gt = useGT();

  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const loadManagement = settings.machineResources.loadManagement;
  const save = (
    patch: { enabled?: boolean; guardHoldSeconds?: number; pauseHoldSeconds?: number },
    onFailed?: () => void,
  ) =>
    updateSettings(
      { machineResources: { loadManagement: patch } },
      onFailed ? { onFailed } : undefined,
    );

  return (
    <>
      <SettingsRow
        title={searchableSetting("machine-load-management").title}
        description={
          pauses
            ? gt`While this machine is stressed, t3 guard stops heavy commands and low-priority threads pause until it clears. Reaches only agent sessions and terminals started after the change.`
            : gt`While this machine is stressed, t3 guard stops heavy commands. Reaches only agent sessions and terminals started after the change.`
        }
        control={
          <Switch
            checked={loadManagement.enabled}
            disabled={!canWrite}
            onCheckedChange={(enabled) => save({ enabled })}
            aria-label={gt`Load management`}
          />
        }
      />
      {loadManagement.enabled ? (
        <SettingsRow
          title={gt`Guard hold`}
          description={gt`How long the machine must stay stressed before t3 guard stops its command. The guard checks CPU and RAM only, not GPUs.`}
          control={
            <ThresholdInput
              field={{ title: gt`Guard hold`, unit: "s", scale: 1, boundsMessage: HOLD_BOUNDS }}
              stored={loadManagement.guardHoldSeconds}
              isValid={isLoadHoldSeconds}
              disabled={!canWrite}
              onCommit={(guardHoldSeconds, onFailed) => save({ guardHoldSeconds }, onFailed)}
            />
          }
        />
      ) : null}
      {loadManagement.enabled && pauses ? (
        <SettingsRow
          title={gt`Pause hold`}
          description={gt`How long the machine must stay stressed before low-priority threads pause.`}
          control={
            <ThresholdInput
              field={{ title: gt`Pause hold`, unit: "s", scale: 1, boundsMessage: HOLD_BOUNDS }}
              stored={loadManagement.pauseHoldSeconds}
              isValid={isLoadHoldSeconds}
              disabled={!canWrite}
              onCommit={(pauseHoldSeconds, onFailed) => save({ pauseHoldSeconds }, onFailed)}
            />
          }
        />
      ) : null}
    </>
  );
}

function AutoBucketsSettings({
  environmentId,
  settings,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly canWrite: boolean;
}) {
  const gt = useGT();

  const unifiedSettings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const providers = (useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS).filter(
    (provider) => provider.supportsTextGeneration !== false,
  );
  const autoBuckets = settings.machineResources.autoBuckets;
  const active = resolveMachineBucketsModel(settings);
  const instanceEntries = providerInstanceEntriesFor(providers, unifiedSettings, null);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    unifiedSettings,
    providers,
    active?.instanceId ?? null,
    active?.model ?? null,
  );
  const saveModel = (modelSelection: ModelSelection | null) =>
    updateSettings({ machineResources: { autoBuckets: { modelSelection } } });

  return (
    <>
      <SettingsRow
        title={gt`Auto-buckets`}
        description={gt`When processes nothing owns pass a quarter of what's running, a background thread groups them into buckets.`}
        control={
          <Switch
            checked={autoBuckets.enabled}
            disabled={!canWrite}
            onCheckedChange={(enabled) =>
              updateSettings({ machineResources: { autoBuckets: { enabled } } })
            }
            aria-label={gt`Auto-buckets`}
          />
        }
      />
      {autoBuckets.enabled ? (
        <SettingsRow
          title={gt`Auto-buckets model`}
          description={gt`Auto uses a fast model from an enabled provider.`}
          resetAction={
            canWrite && autoBuckets.modelSelection !== null ? (
              <SettingResetButton
                ariaLabel={gt`Reset Auto-buckets model to default`}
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
                disabled={!canWrite}
                activeInstanceId={active.instanceId}
                model={active.model}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={modelOptionsByInstance}
                isComposerOwned={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt`Auto-buckets model`}
                {...(autoBuckets.modelSelection === null ? { triggerDetail: "Auto" } : {})}
                onInstanceModelChange={(instanceId, model) =>
                  saveModel(createModelSelection(instanceId, model))
                }
              />
            )
          }
        />
      ) : null}
    </>
  );
}

function ThresholdInput({
  field,
  stored,
  isValid,
  disabled,
  onCommit,
}: {
  readonly field: NumberField;
  readonly stored: number;
  readonly isValid: (stored: number) => boolean;
  readonly disabled: boolean;
  readonly onCommit: (stored: number, onFailed: () => void) => void;
}) {
  const [draft, setDraft] = useState({
    saved: stored,
    text: formatShown(stored, field.scale),
    error: null as string | null,
  });
  if (draft.saved !== stored) {
    setDraft({ saved: stored, text: formatShown(stored, field.scale), error: null });
  }

  const commit = () => {
    const shown = draft.text.trim() === "" ? Number.NaN : Number(draft.text);
    const next = toStored(field, shown);
    if (!Number.isFinite(shown) || !isValid(next)) {
      setDraft((current) => ({ ...current, error: field.boundsMessage }));
      return;
    }
    setDraft((current) => ({ ...current, text: formatShown(next, field.scale), error: null }));
    if (next === stored) return;
    onCommit(next, () =>
      setDraft((current) => ({ ...current, text: formatShown(current.saved, field.scale) })),
    );
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        <Input
          size="sm"
          font="mono"
          inputMode="decimal"
          className="w-20"
          aria-label={field.title}
          aria-invalid={draft.error !== null || undefined}
          disabled={disabled}
          value={draft.text}
          onChange={(event) => {
            const text = event.currentTarget.value;
            setDraft((current) => ({ ...current, text, error: null }));
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
          }}
        />
        <span className="w-12 text-xs text-muted-foreground">{field.unit}</span>
      </div>
      {draft.error ? (
        <p role="alert" className="text-xs text-destructive">
          {draft.error}
        </p>
      ) : null}
    </div>
  );
}
