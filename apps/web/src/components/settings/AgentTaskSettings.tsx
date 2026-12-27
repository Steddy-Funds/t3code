import {
  AgentTaskSandboxMode,
  DEFAULT_SERVER_SETTINGS,
  MAX_DELEGATE_LIMIT_WAIT_MINUTES,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { runtimeModeOptions } from "../chat/runtimeModeConfig";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { RuntimeModeSelect } from "./RuntimeModeSelect";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function AgentTaskSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { agentTaskMachineMode, agentTaskSandboxMode, delegateLimitWaitMinutes } =
    useScopedSettings();
  const limitWait = searchableSetting("agent-task-limit-wait");
  const updateSettings = useUpdateScopedSettings();
  const mixedMachine = useScopedSettingsMixed(["agentTaskMachineMode"]);
  const mixedSandbox = useScopedSettingsMixed(["agentTaskSandboxMode"]);
  const defaults = DEFAULT_SERVER_SETTINGS;
  return (
    <SettingsSection id="agent-tasks" title={gt`Agents’ tasks`}>
      <SettingsRow
        serverScoped
        settingKeys={["agentTaskMachineMode"]}
        mixed={mixedMachine}
        {...searchableSetting("agent-task-machine-mode")}
        descriptionInline
        description={gt`The most a task or thread may do on the machine when an agent, the t3 thread start command or another MCP client starts it.`}
        resetAction={
          agentTaskMachineMode !== defaults.agentTaskMachineMode ? (
            <SettingResetButton
              ariaLabel={gt`Reset limit on the machine to default`}
              onClick={() =>
                updateSettings({ agentTaskMachineMode: defaults.agentTaskMachineMode })
              }
            />
          ) : null
        }
        control={
          <RuntimeModeSelect
            label={gt`Limit on the machine`}
            modes={runtimeModeOptions}
            value={agentTaskMachineMode}
            mixed={mixedMachine}
            onChange={(mode) => updateSettings({ agentTaskMachineMode: mode })}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["agentTaskSandboxMode"]}
        mixed={mixedSandbox}
        {...searchableSetting("agent-task-sandbox-mode")}
        descriptionInline
        description={gt`The most a task or thread may do in a sandbox when an agent, the t3 thread start command or another MCP client starts it.`}
        resetAction={
          agentTaskSandboxMode !== defaults.agentTaskSandboxMode ? (
            <SettingResetButton
              ariaLabel={gt`Reset limit in sandboxes to default`}
              onClick={() =>
                updateSettings({ agentTaskSandboxMode: defaults.agentTaskSandboxMode })
              }
            />
          ) : null
        }
        control={
          <RuntimeModeSelect
            label={gt`Limit in sandboxes`}
            modes={AgentTaskSandboxMode.literals}
            value={agentTaskSandboxMode}
            mixed={mixedSandbox}
            sandboxed
            onChange={(mode) => updateSettings({ agentTaskSandboxMode: mode })}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["delegateLimitWaitMinutes"]}
        {...limitWait}
        description={gt`A task for a model whose usage limit ends within this time waits and then starts. A longer limit turns the task down, and the agent hears when it ends.`}
        resetAction={
          delegateLimitWaitMinutes !== defaults.delegateLimitWaitMinutes ? (
            <SettingResetButton
              ariaLabel={gt`Reset ${{ title: limitWait.title }} to default`}
              onClick={() =>
                updateSettings({ delegateLimitWaitMinutes: defaults.delegateLimitWaitMinutes })
              }
            />
          ) : null
        }
        control={
          <div className="w-24">
            <NumberField
              value={delegateLimitWaitMinutes}
              min={0}
              max={MAX_DELEGATE_LIMIT_WAIT_MINUTES}
              size="sm"
              onValueCommitted={(value) => {
                if (value === null || !Number.isInteger(value)) return;
                if (value === delegateLimitWaitMinutes) return;
                updateSettings({ delegateLimitWaitMinutes: value });
              }}
            >
              <NumberFieldGroup>
                <NumberFieldInput
                  aria-label={limitWait.title}
                  onKeyDown={commitNumberFieldOnEnter}
                />
              </NumberFieldGroup>
            </NumberField>
          </div>
        }
      />
    </SettingsSection>
  );
}
