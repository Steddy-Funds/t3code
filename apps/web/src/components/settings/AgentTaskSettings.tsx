import { AgentTaskSandboxMode, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { runtimeModeOptions } from "../chat/runtimeModeConfig";
import { RuntimeModeSelect } from "./RuntimeModeSelect";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** The most that tasks and threads started by agents may do, by where they run. */
export function AgentTaskSettings() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const { agentTaskMachineMode, agentTaskSandboxMode } = useScopedSettings();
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
    </SettingsSection>
  );
}
