import { threadBudgetsShown } from "@t3tools/client-runtime/state/threadBudget";
import type { ServerSettingsPatch, ThreadBudgetSettings } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { Menu } from "../../../components/ui/Menu";
import { managedSettingReason, type ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";

const OVER_CHOICES = [0, 5, 10, 15, 20, 25, 50, 100];
const LATE_CHOICES = [0, 5, 10, 15, 20, 25, 50, 100];
const WARN_CHOICES = [1, 2, 5, 10];

export function BudgetSettingsSection(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
  readonly pending: boolean;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const targets = props.targets.filter((target) =>
    threadBudgetsShown(target.environment.serverConfig),
  );
  const reference = targets[0];
  if (reference === undefined) return null;

  const over = (percent: number) => gt`${{ percent }}% over`;
  const plain = (percent: number) => gt`${{ percent }}%`;
  const row = (
    key: keyof ThreadBudgetSettings,
    label: string,
    description: string,
    choices: readonly number[],
    words: (percent: number) => string,
  ) => {
    const current = reference.settings.budgets[key];
    const mixed =
      !props.pending && targets.some((target) => target.settings.budgets[key] !== current);
    const offered = [...new Set(mixed ? choices : [...choices, current])].sort((a, b) => a - b);
    const managed = managedSettingReason(targets, [`budgets.${key}`], m);
    const disabled = props.disabled || managed !== undefined;
    const content = (
      <ListRow
        label={label}
        description={managed ?? description}
        detail={mixed ? gt`Mixed` : words(current)}
        disabled={disabled}
        onPress={() => {}}
      />
    );
    if (disabled) return content;
    return (
      <Menu
        title={label}
        actions={offered.map((percent) => ({
          id: String(percent),
          title: words(percent),
          state: !mixed && percent === current ? ("on" as const) : ("off" as const),
        }))}
        onPressAction={({ nativeEvent }) => {
          const percent = offered.find((choice) => String(choice) === nativeEvent.event);
          if (percent !== undefined && (mixed || percent !== current))
            props.write({ budgets: { [key]: percent } });
        }}
      >
        {content}
      </Menu>
    );
  };

  return (
    <SettingsSection title={gt`Budgets`}>
      {row(
        "tellUserOverPercent",
        gt`Tell me at`,
        gt`Before that only its agent is told. Agents under a thread report to that thread.`,
        OVER_CHOICES,
        over,
      )}
      {row(
        "tellUserLatePercent",
        gt`Tell me when late by`,
        gt`Of the time it was given.`,
        LATE_CHOICES,
        plain,
      )}
      {row(
        "overPercent",
        gt`Pause a thread at`,
        gt`Its agents stop with it. A due date with no amount pauses it on time.`,
        OVER_CHOICES,
        over,
      )}
      {row(
        "warnEveryPercent",
        gt`Warn the agent every`,
        gt`From 90% of the budget on.`,
        WARN_CHOICES,
        plain,
      )}
    </SettingsSection>
  );
}
