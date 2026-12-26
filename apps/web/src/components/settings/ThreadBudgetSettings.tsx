import { DEFAULT_SERVER_SETTINGS, type ThreadBudgetSettings as Values } from "@t3tools/contracts";
import { useGT, useLocale } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useUpdateScopedSettings } from "./useScopedSettings";

const CHOICES = {
  tellUserOverPercent: [0, 5, 10, 15, 20, 25, 50],
  tellUserLatePercent: [0, 5, 10, 25, 50, 100],
  overPercent: [0, 10, 25, 50, 100],
  warnEveryPercent: [1, 2, 5, 10],
} satisfies Record<keyof Values, ReadonlyArray<number>>;

function useBudgetSettings(): ReadonlyArray<Values> {
  const { connectedEnvironments, targets, target } = useSettingsScope();
  const supported = new Set(
    connectedEnvironments
      .filter(({ serverConfig }) => serverConfig?.environment.capabilities.threadBudgets === true)
      .map(({ environmentId }) => environmentId),
  );
  return [target, ...targets].flatMap((candidate) =>
    candidate != null && supported.has(candidate.environmentId) ? [candidate.settings.budgets] : [],
  );
}

export function ThreadBudgetSettings() {
  const gt = useGT();
  if (useBudgetSettings().length === 0) return null;
  return (
    <SettingsSection id="budgets" title={gt`Budgets`}>
      <PercentRow
        id="budget-tell-over"
        name="tellUserOverPercent"
        description={gt`Before that only its agent is told. Agents under a thread report to that thread.`}
        isOver
      />
      <PercentRow
        id="budget-tell-late"
        name="tellUserLatePercent"
        description={gt`Of the time it was given.`}
      />
      <PercentRow
        id="budget-stop-at"
        name="overPercent"
        description={gt`Its agents stop with it. A due date with no amount stops it on time.`}
        isOver
      />
      <PercentRow
        id="budget-warn-every"
        name="warnEveryPercent"
        description={gt`From 90% of the budget on.`}
      />
    </SettingsSection>
  );
}

function PercentRow({
  id,
  name,
  description,
  isOver = false,
}: {
  readonly id: "budget-tell-over" | "budget-tell-late" | "budget-stop-at" | "budget-warn-every";
  readonly name: keyof Values;
  readonly description: string;
  readonly isOver?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const setting = useSearchableSetting()(id);
  const values = useBudgetSettings().map((budgets) => budgets[name]);
  const standard = DEFAULT_SERVER_SETTINGS.budgets[name];
  const value = values[0] ?? standard;
  const isMixed = values.some((other) => other !== value);
  const updateSettings = useUpdateScopedSettings();
  const save = (percent: number) => updateSettings({ budgets: { [name]: percent } });
  const words = (percent: number) =>
    isOver
      ? gt({ context: "that far over a thread's budget" })`${{ percent }}% over`
      : new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100);
  const choices = [...new Set([...CHOICES[name], ...values])].sort((left, right) => left - right);
  return (
    <SettingsRow
      serverScoped
      settingKeys={["budgets"]}
      settingField={name}
      mixed={isMixed}
      {...setting}
      description={description}
      resetAction={
        value === standard && !isMixed ? null : (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ title: setting.title }} to default`}
            onClick={() => save(standard)}
          />
        )
      }
      control={
        <Select
          value={isMixed ? null : String(value)}
          onValueChange={(next) => {
            if (next !== null && (isMixed || Number(next) !== value)) save(Number(next));
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={setting.title}>
            <SelectValue>{isMixed ? gt`Mixed` : words(value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {choices.map((percent) => (
              <SelectItem key={percent} hideIndicator value={String(percent)}>
                {words(percent)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}
