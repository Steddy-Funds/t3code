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
  computeProviderTitle,
  computeSpentLabel,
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
  type ComputeProviders,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { Fragment, useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import {
  computeProviderRequests,
  useComputeProviders,
  useComputeProvidersSupported,
  useComputeRequest,
  useSandboxHostName,
} from "../../state/compute.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { rem } from "../../ui/typography.ts";
import { chooseOption, pickDate } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  ComputeLoading,
  type ComputeProviderProps,
  useAskAmount,
  useComputeProviderChange,
} from "./ComputeProviderFields.tsx";
import {
  ActionRow,
  ChoiceRow,
  IconActionButton,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  Switch,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";

const GIB = 1024 ** 3;

interface MachineProps {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}

/** Where threads get their sandboxes, and what those may use, for each machine in the filter. */
export function ComputeScreen() {
  const m = useMessages();
  const { selectedTargets } = useSettingsScopeFilter();
  return (
    <SettingsPage lazy>
      {selectedTargets.length === 0 ? (
        <Note>{m(msg("Select a connected environment."))}</Note>
      ) : null}
      {selectedTargets.map(({ environmentId, label }) => (
        <Fragment key={environmentId}>
          {selectedTargets.length > 1 ? <Note>{label}</Note> : null}
          <MachineCompute environmentId={environmentId} machine={label} />
        </Fragment>
      ))}
    </SettingsPage>
  );
}

function MachineCompute({ environmentId, machine }: MachineProps) {
  const m = useMessages();
  const supported = useComputeProvidersSupported(environmentId);
  const { data: compute, error, refresh } = useComputeProviders(environmentId);
  if (!supported) return <Note>{m(msg`Update T3 Code on ${{ machine }} to use sandboxes`)}</Note>;
  if (compute === null)
    return error === null ? (
      <ComputeLoading error={null} />
    ) : (
      <GroupedSection>
        <TextBlock title={m(msg("Couldn't load compute settings"))} lines={[error]} tone="danger" />
        <ActionRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={refresh} />
      </GroupedSection>
    );
  const { providers, setup } = compute;
  const budget = setup?.budget;
  const limits = computeOwnLimits(compute);
  // One page block, so it spaces its own sections like SettingsPage does.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {setup ? null : (
        <Note>
          {[
            m(msg`Only an administrator of ${{ machine }} can change this.`),
            m(
              msg`Use the desktop app on ${{ machine }}, or stop T3 Code there, run ${{ command: "t3 serve" }} in a terminal, and open the pairing link it prints.`,
            ),
          ].join(" ")}
        </Note>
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
    </View>
  );
}

/** Saves the limits with something changed. */
function useLimitChange(environmentId: EnvironmentId, policy: ComputeBudgetPolicy) {
  const { setBudget } = computeProviderRequests(environmentId);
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
  const m = useMessages();
  const { pending, error, save } = useLimitChange(environmentId, policy);
  const covered = computeCreatesUnasked(compute);
  return (
    <>
      <GroupedSection title={m(msg("New threads"))}>
        <ToggleRow
          title={m(msg("Start new threads in a sandbox"))}
          {...(!covered && {
            description: m(msg("Turn on Create without asking for a provider first.")),
          })}
          value={computeStartsInSandbox(compute)}
          disabled={!covered || pending}
          onChange={(startInSandbox) => save({ startInSandbox })}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </>
  );
}

function Providers({
  environmentId,
  machine,
  compute,
}: MachineProps & { readonly compute: ComputeProviders }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { orderProviders, saveProvider } = computeProviderRequests(environmentId);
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
  const mover = (adapterId: string, to: ComputeProviders["providers"][number] | undefined) =>
    to && !pending
      ? () => arrange(computeMoveProvider(providers, adapterId, to.adapterId), strategy)
      : null;
  const docker = computeDockerOffer(setup, machine, m);
  return (
    <>
      <GroupedSection title={m(msg("Providers"))}>
        {providers.length === 0 ? (
          <TextBlock
            title={m(msg("No compute yet"))}
            lines={[m(msg`Threads run on ${{ machine }}.`), ...docker.notes]}
          />
        ) : null}
        {providers.map((entry, index) => (
          <ProviderRow
            key={entry.adapterId}
            environmentId={environmentId}
            compute={compute}
            entry={entry}
            {...(several &&
              strategy === "order" && {
                move: {
                  up: mover(entry.adapterId, providers[index - 1]),
                  down: mover(entry.adapterId, providers[index + 1]),
                },
              })}
          />
        ))}
        {providers.length === 0 && docker.kind ? (
          <ActionRow
            icon="checkmark.circle"
            title={m(msg("Turn on"))}
            busy={pending}
            onPress={() => {
              const save = docker.kind && computeTurnOn(docker.kind, compute, Date.now(), m);
              if (save) void send(saveProvider(save));
            }}
          />
        ) : null}
        {setup ? (
          <ActionRow
            icon="plus"
            title={m(msg("Add provider"))}
            onPress={() => navigation.navigate("ComputeProviderNew", { environmentId })}
          />
        ) : null}
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
      {several ? (
        <GroupedSection title={m(msg("Which provider to use"))}>
          {computeStrategies(setup).map((value) => (
            <ChoiceRow
              key={value}
              title={m(COMPUTE_STRATEGY_LABELS[value])}
              selected={value === strategy}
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
        </GroupedSection>
      ) : null}
    </>
  );
}

function ProviderRow({
  move,
  ...props
}: ComputeProviderProps & {
  /** Moves the provider in the order; null at an end of it. */
  readonly move?: { readonly up: (() => void) | null; readonly down: (() => void) | null };
}) {
  const { environmentId, entry } = props;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { pending, error, save } = useComputeProviderChange(props);
  const host = useSandboxHostName(environmentId)(entry.environmentId);
  const name = computeProviderTitle(entry, m);
  // Beside the row and not inside it: on Android a tap also reaches what it is nested in.
  return (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      <View layout={{ flex: 1 }}>
        <GroupedRow
          {...(!move && { icon: "cube" })}
          title={
            entry.environmentId === environmentId || entry.provider === COMPUTE_MACHINE
              ? name
              : m(msg`${{ provider: name }} on ${{ machine: host }}`)
          }
          subtitle={error ?? computeProviderLine(entry, m)}
          {...(entry.setup && {
            onPress: () =>
              navigation.navigate("ComputeProvider", { environmentId, adapterId: entry.adapterId }),
          })}
        />
      </View>
      {entry.setup ? (
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, paddingRight: rem(1) }}>
          {move ? (
            <>
              <IconActionButton
                icon="arrow.up"
                disabled={move.up === null}
                onPress={() => move.up?.()}
              />
              <IconActionButton
                icon="arrow.down"
                disabled={move.down === null}
                onPress={() => move.down?.()}
              />
            </>
          ) : null}
          <Switch
            value={entry.enabled}
            disabled={pending}
            onChange={(enabled) => save({ enabled })}
          />
        </View>
      ) : null}
    </View>
  );
}

function Limits({
  environmentId,
  machine,
  budget,
  inUse,
}: MachineProps & {
  readonly budget: ComputeBudget;
  readonly inUse: NonNullable<ComputeProviders["setup"]>["inUse"];
}) {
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
  const pickLastDay = async () => {
    const day = await pickDate({
      title: m(msg("Last day")),
      confirmText: m(msg({ context: "button, save a changed limit" })`Save`),
      initial: new Date(Math.max(endsAtMs - 1, now)),
      minimum: new Date(now),
      dateOnly: true,
    });
    if (day === undefined) return;
    const next = computeEndOfDay(new Date(day));
    if (next !== endsAtMs)
      save({ endsAtMs: next, startsAtMs: computePeriodStart(policy, Date.now()) });
  };
  const chooseLongestRun = async () => {
    const durations = [...new Set([...SANDBOX_DURATIONS, maxTtlSeconds])].sort((a, b) => a - b);
    const chosen =
      durations[
        await chooseOption(
          m(msg("Longest run")),
          durations.map((seconds) => ({
            title: computeDurationLabel(seconds, m),
            selected: seconds === maxTtlSeconds,
          })),
        )
      ];
    if (chosen !== undefined && chosen !== maxTtlSeconds) save({ maxTtlSeconds: chosen });
  };
  const quotaRow = (
    title: string,
    resource: "cpuMillicores" | "memoryBytes" | "diskBytes",
    unit: number,
  ) => (
    <GroupedRow
      title={title}
      detail={String(Math.round((quota[resource] / unit) * 100) / 100)}
      disabled={disabled}
      onPress={() =>
        void askAmount({
          title,
          value: quota[resource],
          unit,
          min: 1,
          onAmount: (amount) => save({ quota: { ...quota, [resource]: amount } }),
        })
      }
    />
  );
  return (
    <>
      <GroupedSection
        title={m(msg`Limits for everything on ${{ machine }}`)}
        footer={computeSpentLabel(budget, (atMs) => computeLastDay(atMs, now, locale), m)}
      >
        <GroupedRow
          title={m(msg("Spend at most"))}
          detail={formatMicros(capMicros)}
          disabled={disabled}
          onPress={() =>
            void askAmount({
              title: m(msg("Spend at most, in dollars")),
              value: capMicros,
              unit: COMPUTE_MICROS,
              min: 0,
              onAmount: (amount) => save({ capMicros: amount }),
            })
          }
        />
        {budget.monthlyFromMs === undefined ? (
          <GroupedRow
            title={m(msg("Last day"))}
            detail={computeLastDay(endsAtMs, now, locale)}
            disabled={pending}
            onPress={() => void pickLastDay()}
          />
        ) : null}
        <GroupedRow
          title={m(msg("Longest run"))}
          detail={computeDurationLabel(maxTtlSeconds, m)}
          disabled={disabled}
          onPress={() => void chooseLongestRun()}
        />
      </GroupedSection>
      {ended ? (
        <Note tone="danger">
          {m(msg`Ended ${{ day: computeLastDay(endsAtMs, now, locale) }}. No new sandboxes.`)}
        </Note>
      ) : null}
      {error === null ? null : <Note tone="danger">{error}</Note>}
      <GroupedSection
        title={m(msg("In use together"))}
        footer={m(
          msg`${{ cpu: inUse.cpuMillicores / 1000 }} CPU · ${{ memory: computeGiB(inUse.memoryBytes) }} GB in use`,
        )}
      >
        {quotaRow("CPU", "cpuMillicores", 1000)}
        {quotaRow(m(msg("Memory, GB")), "memoryBytes", GIB)}
        {quotaRow(m(msg("Disk, GB")), "diskBytes", GIB)}
      </GroupedSection>
    </>
  );
}
