import { useNavigation } from "@react-navigation/native";
import {
  computeDurationLabel,
  SANDBOX_DURATIONS,
} from "@t3tools/client-runtime/state/compute-choice";
import {
  COMPUTE_MICROS,
  COMPUTE_STRATEGY_LABELS,
  computeCreatesUnasked,
  computeDockerOffer,
  computeEndOfDay,
  computeLastDay,
  computeLimitChange,
  computeLimitsEnded,
  computeMoveProvider,
  computePeriodStart,
  computeProviderLine,
  computeSpentLabel,
  computeProviderTitle,
  computeOwnLimits,
  computeStartsInSandbox,
  computeStrategies,
  computeTurnOn,
} from "@t3tools/client-runtime/state/compute-providers";
import { computeGiB, formatMicros } from "@t3tools/client-runtime/state/compute";
import {
  COMPUTE_MACHINE,
  type ComputeBudget,
  type ComputeBudgetPolicy,
  type ComputeProviderEntry,
  type ComputeProviders,
  type EnvironmentId,
} from "@t3tools/contracts";
import DateTimePicker from "@expo/ui/community/datetime-picker";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import {
  useComputeProviderRequests,
  useComputeProviders,
  useComputeProvidersSupported,
  useComputeRequest,
  useSandboxHostName,
} from "../../state/compute";
import {
  COMPUTE_PROVIDER_SYMBOL,
  ComputeLoading,
  useAskAmount,
} from "./components/ComputeProviderFields";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsProviderRow } from "./components/SettingsProviderRow";
import { SettingsReorderRows } from "./components/SettingsReorderRows";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useComputeProviderChange } from "./useComputeProviderChange";

const GIB = 1024 ** 3;

/** Where threads get their sandboxes, and what those may use, for each machine in the filter. */
export function SettingsComputeRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  return (
    <SettingsScreen title={gt`Compute`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-8 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          selectedTargets.map(({ environmentId, label }) => (
            <View key={environmentId} className="gap-6">
              {selectedTargets.length > 1 ? (
                <Text textRole="headline" className="px-2 font-t3-bold text-foreground">
                  {label}
                </Text>
              ) : null}
              <MachineCompute environmentId={environmentId} machine={label} />
            </View>
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function MachineCompute({
  environmentId,
  machine,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}) {
  const gt = useGT();
  const supported = useComputeProvidersSupported(environmentId);
  const { data: compute, error, refresh } = useComputeProviders(environmentId);
  if (!supported)
    return (
      <Notice icon="info.circle" message={gt`Update T3 Code on ${{ machine }} to use sandboxes`} />
    );
  if (compute === null)
    return error === null ? (
      <ComputeLoading error={null} />
    ) : (
      <EmptyState
        title={gt`Couldn't load compute settings`}
        detail={error}
        action={<Button label={gt`Try again`} onPress={refresh} />}
      />
    );
  const { providers, setup } = compute;
  const budget = setup?.budget;
  const limits = computeOwnLimits(compute);
  return (
    <>
      {setup ? null : (
        <Notice
          icon="info.circle"
          message={[
            gt`Only an administrator of ${{ machine }} can change this.`,
            gt`Use the desktop app on ${{ machine }}, or stop T3 Code there, run ${{ command: "t3 serve" }} in a terminal, and open the pairing link it prints.`,
          ].join(" ")}
        />
      )}
      {budget && providers.length > 0 ? (
        <NewThreads environmentId={environmentId} compute={compute} policy={budget.policy} />
      ) : null}
      <Providers environmentId={environmentId} machine={machine} compute={compute} />
      {limits && setup ? (
        <Limits
          environmentId={environmentId}
          machine={machine}
          budget={limits}
          inUse={setup.inUse}
        />
      ) : null}
    </>
  );
}

/** Saves the limits with something changed. */
function useLimitChange(environmentId: EnvironmentId, policy: ComputeBudgetPolicy) {
  const { setBudget } = useComputeProviderRequests(environmentId);
  const { pending, error, send } = useComputeRequest();
  return {
    pending,
    error,
    save: (change: Partial<ComputeBudgetPolicy>) =>
      void send(setBudget(computeLimitChange(policy, change))),
  };
}

function NewThreads({
  environmentId,
  compute,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly compute: ComputeProviders;
  readonly policy: ComputeBudgetPolicy;
}) {
  const gt = useGT();
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const covered = computeCreatesUnasked(compute);
  return (
    <View className="gap-2">
      <SettingsSection title={gt`New threads`}>
        <SettingsSwitchRow
          label={gt`Start new threads in a sandbox`}
          {...(!covered && {
            subtitle: gt`Turn on Create without asking for a provider first.`,
          })}
          value={computeStartsInSandbox(compute)}
          disabled={!covered || pending}
          onValueChange={(startInSandbox) => save({ startInSandbox })}
        />
      </SettingsSection>
      {error === null ? null : <ErrorBanner message={error} />}
    </View>
  );
}

function Providers({
  environmentId,
  machine,
  compute,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly compute: ComputeProviders;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { orderProviders, saveProvider } = useComputeProviderRequests(environmentId);
  const { pending, error, send } = useComputeRequest();
  const { setup } = compute;
  // The order a person just chose, until the server has it.
  const [arranged, setArranged] = useState<Pick<ComputeProviders, "providers" | "strategy"> | null>(
    null,
  );
  const { providers, strategy } = arranged ?? compute;
  const several = setup !== undefined && providers.length > 1;
  const arrange = (
    adapterIds: ReturnType<typeof computeMoveProvider>,
    next: ComputeProviders["strategy"],
  ) => {
    if (pending) return;
    setArranged({
      providers: adapterIds.flatMap((id) => providers.filter(({ adapterId }) => adapterId === id)),
      strategy: next,
    });
    void send(orderProviders({ adapterIds, strategy: next })).then(() => setArranged(null));
  };
  const add = () => navigation.navigate("SettingsComputeProviderNew", { environmentId, machine });
  const docker = computeDockerOffer(setup, machine, m);
  return (
    <View className="gap-6">
      {providers.length === 0 ? (
        <EmptyState
          title={gt`No compute yet`}
          detail={[gt`Threads run on ${{ machine }}.`, ...docker.notes].join(" ")}
          action={
            setup ? (
              <View className="flex-row flex-wrap gap-2">
                {docker.kind ? (
                  <Button
                    tone="primary"
                    label={gt`Turn on`}
                    loading={pending}
                    onPress={() => {
                      const save =
                        docker.kind && computeTurnOn(docker.kind, compute, Date.now(), m);
                      if (save) void send(saveProvider(save));
                    }}
                  />
                ) : null}
                <Button
                  tone={docker.kind ? "secondary" : "primary"}
                  icon="plus"
                  label={gt`Add provider`}
                  onPress={add}
                />
              </View>
            ) : null
          }
        />
      ) : (
        <SettingsSection title={gt`Providers`}>
          <SettingsReorderRows
            items={providers.map((entry) => ({
              id: entry.adapterId,
              title: computeProviderTitle(entry, m),
              row: <ProviderRow environmentId={environmentId} compute={compute} entry={entry} />,
            }))}
            editable={several && strategy === "order"}
            onMove={(id, toId) => arrange(computeMoveProvider(providers, id, toId), strategy)}
          />
        </SettingsSection>
      )}
      {error === null ? null : <ErrorBanner message={error} />}
      {setup && providers.length > 0 ? (
        <Button fullWidth icon="plus" label={gt`Add provider`} onPress={add} />
      ) : null}
      {several ? (
        <SettingsSection title={gt`Which provider to use`}>
          {computeStrategies(setup).map((value, index) => (
            <ListChoiceRow
              key={value}
              label={m(COMPUTE_STRATEGY_LABELS[value])}
              selected={value === strategy}
              separated={index > 0}
              disabled={pending}
              onPress={() => {
                if (value !== strategy)
                  arrange(
                    providers.map(({ adapterId }) => adapterId),
                    value,
                  );
              }}
            />
          ))}
        </SettingsSection>
      ) : null}
    </View>
  );
}

function ProviderRow(props: {
  readonly environmentId: EnvironmentId;
  readonly compute: ComputeProviders;
  readonly entry: ComputeProviderEntry;
}) {
  const { environmentId, entry } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { pending, error, save } = useComputeProviderChange(props);
  const host = useSandboxHostName(environmentId)(entry.environmentId);
  const name = computeProviderTitle(entry, m);
  const title =
    entry.environmentId === environmentId || entry.provider === COMPUTE_MACHINE
      ? name
      : gt`${{ provider: name }} on ${{ machine: host }}`;
  return (
    <View className="min-w-0 flex-1">
      <SettingsProviderRow
        icon={
          <SymbolView
            name={COMPUTE_PROVIDER_SYMBOL}
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        }
        label={title}
        description={error ?? computeProviderLine(entry, m)}
        ready={entry.enabled && entry.state === "ready"}
        separated={false}
        {...(entry.setup && {
          onPress: () =>
            navigation.navigate("SettingsComputeProvider", {
              environmentId,
              adapterId: entry.adapterId,
            }),
          toggle: {
            accessibilityLabel: title,
            value: entry.enabled,
            disabled: pending,
            onValueChange: (enabled: boolean) => save({ enabled }),
          },
        })}
      />
    </View>
  );
}

function Limits({
  environmentId,
  machine,
  budget,
  inUse,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly budget: ComputeBudget;
  readonly inUse: NonNullable<ComputeProviders["setup"]>["inUse"];
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const askAmount = useAskAmount();
  const { policy } = budget;
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const { quota, capMicros, maxTtlSeconds, endsAtMs } = policy;
  const ended = computeLimitsEnded(budget, now);
  // The server takes no limits that are over, so the last day comes first.
  const disabled = pending || ended;
  const quotaRow = (
    label: string,
    resource: "cpuMillicores" | "memoryBytes" | "diskBytes",
    unit: number,
  ) => (
    <ListActionRow
      label={label}
      detail={String(Math.round((quota[resource] / unit) * 100) / 100)}
      disabled={disabled}
      onPress={() =>
        askAmount({
          title: label,
          value: quota[resource],
          unit,
          min: 1,
          onAmount: (amount) => save({ quota: { ...quota, [resource]: amount } }),
        })
      }
    />
  );
  return (
    <View className="gap-6">
      <SettingsSection
        title={gt`Limits for everything on ${{ machine }}`}
        footer={computeSpentLabel(budget, (atMs) => computeLastDay(atMs, now, locale), m)}
      >
        <ListActionRow
          label={gt`Spend at most`}
          detail={formatMicros(capMicros)}
          disabled={disabled}
          onPress={() =>
            askAmount({
              title: gt`Spend at most, in dollars`,
              value: capMicros,
              unit: COMPUTE_MICROS,
              min: 0,
              onAmount: (amount) => save({ capMicros: amount }),
            })
          }
        />
        {budget.monthlyFromMs === undefined ? (
          <LastDay
            key={endsAtMs}
            endsAtMs={endsAtMs}
            now={now}
            disabled={pending}
            onSave={(next) => save({ endsAtMs: next, startsAtMs: computePeriodStart(policy, now) })}
          />
        ) : null}
        <ListActionRow
          label={gt`Longest run`}
          detail={computeDurationLabel(maxTtlSeconds, m)}
          disabled={disabled}
          onPress={() =>
            void Dialog.choose(
              gt`Longest run`,
              [...new Set([...SANDBOX_DURATIONS, maxTtlSeconds])]
                .sort((a, b) => a - b)
                .map((seconds) => ({
                  text: computeDurationLabel(seconds, m),
                  onPress: () => {
                    if (seconds !== maxTtlSeconds) save({ maxTtlSeconds: seconds });
                  },
                })),
            )
          }
        />
      </SettingsSection>
      {ended ? (
        <ErrorBanner
          message={gt`Ended ${{ day: computeLastDay(endsAtMs, now, locale) }}. No new sandboxes.`}
        />
      ) : null}
      {error === null ? null : <ErrorBanner message={error} />}
      <SettingsSection
        title={gt`In use together`}
        footer={gt`${{ cpu: inUse.cpuMillicores / 1000 }} CPU · ${{ memory: computeGiB(inUse.memoryBytes) }} GB in use`}
      >
        {quotaRow("CPU", "cpuMillicores", 1000)}
        {quotaRow(gt`Memory, GB`, "memoryBytes", GIB)}
        {quotaRow(gt`Disk, GB`, "diskBytes", GIB)}
      </SettingsSection>
    </View>
  );
}

/** The last day the limits count. A picked day waits for Save, as the wheels pass many days. */
function LastDay({
  endsAtMs,
  now,
  disabled,
  onSave,
}: {
  readonly endsAtMs: number;
  readonly now: number;
  readonly disabled: boolean;
  readonly onSave: (endsAtMs: number) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Date | null>(null);
  const next = picked === null ? endsAtMs : computeEndOfDay(picked);
  return (
    <>
      <ListActionRow
        label={gt`Last day`}
        detail={computeLastDay(next, now, locale)}
        disabled={disabled}
        onPress={() => setPicking((open) => !open)}
      />
      {picking ? (
        <DateTimePicker
          value={picked ?? new Date(Math.max(endsAtMs - 1, now))}
          minimumDate={new Date(now)}
          mode="date"
          display={Platform.OS === "ios" ? "spinner" : "default"}
          onDismiss={() => setPicking(false)}
          onValueChange={(_, selected) => {
            // Android shows a dialog that closes on pick; iOS stays inline.
            if (Platform.OS === "android") setPicking(false);
            setPicked(selected);
          }}
        />
      ) : null}
      {next === endsAtMs ? null : (
        <View className="flex-row justify-end gap-2 px-4 pb-3">
          <Button
            size="compact"
            tone="text"
            label={gt`Cancel`}
            onPress={() => {
              setPicking(false);
              setPicked(null);
            }}
          />
          <Button
            size="compact"
            tone="primary"
            label={gt({ context: "button, save a changed limit" })`Save`}
            disabled={disabled || next <= now}
            onPress={() => onSave(next)}
          />
        </View>
      )}
    </>
  );
}
