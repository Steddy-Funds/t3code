import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  COMPUTE_INSTALL_PAGES,
  type ComputeProviderDraft,
  computeAmountReading,
  computeCapNote,
  computeCheckLabel,
  computeClosesBrowser,
  computeDraftSave,
  computeIsPaid,
  computeKindBusy,
  computeKindNote,
  computeLastDay,
  computeOwnLimits,
  computeProviderDraft,
  computeProviderFailureCopy,
} from "@t3tools/client-runtime/state/compute-providers";
import { computeProviderName } from "@t3tools/client-runtime/state/compute";
import type {
  ComputeProvider,
  ComputeProviderCheck,
  ComputeProviders,
  EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  useComputeProviderRequests,
  useComputeProviders,
  useComputeRequest,
} from "../../state/compute";
import {
  COMPUTE_PROVIDER_SYMBOL,
  ComputeLoading,
  ComputeSignInFields,
  ComputeSizeRows,
} from "./components/ComputeProviderFields";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const INPUT_CLASS_NAME = "min-h-12 rounded-xl bg-subtle px-4 text-base";

type Setup = NonNullable<ComputeProviders["setup"]>;

/** Adds a place where threads on one machine can get a sandbox: pick a kind, then set it up. */
export function SettingsComputeProviderNewRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly machine: string;
}>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, machine } = route.params;
  const { data: compute, error, refresh } = useComputeProviders(environmentId);
  if (!compute?.setup)
    return (
      <FitSheet
        header={<SheetHeader title={gt`Add provider`} onClose={() => navigation.goBack()} />}
      >
        {compute ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Only an administrator of ${{ machine }} can change this.`}
          </Text>
        ) : (
          <ComputeLoading error={error} />
        )}
      </FitSheet>
    );
  return (
    <AddProvider
      environmentId={environmentId}
      machine={machine}
      compute={compute}
      setup={compute.setup}
      onCheckAgain={refresh}
      onClose={() => navigation.goBack()}
    />
  );
}

function AddProvider({
  environmentId,
  machine,
  compute,
  setup: { kinds, docker },
  onCheckAgain,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly compute: ComputeProviders;
  readonly setup: Setup;
  readonly onCheckAgain: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const { providers, observedAtMs } = compute;
  const { saveProvider } = useComputeProviderRequests(environmentId);
  const [provider, setProvider] = useState<ComputeProvider | null>(null);
  const [draft, setDraft] = useState<ComputeProviderDraft | null>(null);
  const change = (next: Partial<ComputeProviderDraft>) =>
    setDraft((current) => current && { ...current, ...next });
  const { pending, error, send, clear } = useComputeRequest((failure) =>
    provider && draft
      ? computeProviderFailureCopy(failure, provider, draft.signIn.by, compute, m)
      : null,
  );
  const [askedAtMs, setAskedAtMs] = useState<number | null>(null);
  const checking = askedAtMs === observedAtMs;
  const [check, setCheck] = useState<ComputeProviderCheck | null>(null);
  const limits = computeOwnLimits(compute) ?? undefined;
  const kind = kinds.find((candidate) => candidate.provider === provider);
  const missing = kinds.filter(({ problem }) => problem === "not_installed");

  if (check !== null && draft !== null)
    return (
      <FitSheet
        header={
          // Adding turned the swipe off, and only a header that says so turns it on again.
          <SheetHeader title={gt`Add provider`} dismissDisabled={false} onClose={onClose} />
        }
      >
        <Text textRole="headline" className="px-1 font-t3-bold text-foreground">
          {gt`${{ provider: draft.name.trim() }} is added.`}
        </Text>
        <Text accessibilityLiveRegion="polite" className="px-1 text-base text-foreground-muted">
          {computeCheckLabel(check, (endsAtMs) => computeLastDay(endsAtMs, now, locale), m)}
        </Text>
        <Button fullWidth tone="primary" label={gt`Done`} onPress={onClose} />
      </FitSheet>
    );

  if (kind === undefined || draft === null)
    return (
      <FitSheet header={<SheetHeader title={gt`Add provider`} onCancel={onClose} />}>
        <SettingsSection>
          {kinds.map((option) => (
            <ListRow
              key={option.provider}
              icon={COMPUTE_PROVIDER_SYMBOL}
              label={computeProviderName(option.provider, m)}
              description={computeKindNote(option, docker, machine, m)}
              disabled={option.problem !== undefined || computeKindBusy(option, docker)}
              onPress={() => {
                clear();
                setProvider(option.provider);
                setDraft(computeProviderDraft(option, compute, Date.now(), locale, m));
              }}
            />
          ))}
        </SettingsSection>
        {missing.length > 0 ? (
          <SettingsSection title={gt`How to install`}>
            {missing.map(({ provider: absent }) => {
              const page = COMPUTE_INSTALL_PAGES[absent];
              return page ? (
                <ListActionRow
                  key={absent}
                  icon="arrow.up.right"
                  label={computeProviderName(absent, m)}
                  onPress={() => void tryOpenExternalUrl(page)}
                />
              ) : null;
            })}
            <ListActionRow
              icon="arrow.clockwise"
              label={checking ? gt`Checking…` : gt`Check again`}
              loading={checking}
              onPress={() => {
                setAskedAtMs(observedAtMs);
                onCheckAgain();
              }}
            />
          </SettingsSection>
        ) : null}
      </FitSheet>
    );

  const { capInvalid, total, save } = computeDraftSave(kind, draft, limits, now, locale);
  const capReading = computeAmountReading(draft.cap, locale, m);
  const add = () => {
    if (!save || pending) return;
    const known = new Set(providers.map(({ adapterId }) => adapterId));
    void send(saveProvider(save), (saved) => {
      const added = saved.providers.find(({ adapterId }) => !known.has(adapterId));
      if (kind.accounts && added?.setup?.check) setCheck(added.setup.check);
      else onClose();
    });
  };
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={computeProviderName(kind.provider, m)}
          {...(pending && {
            subtitle: kind.accounts ? gt`Trying the account…` : gt`Adding...`,
          })}
          dismissDisabled={pending}
          onCancel={() => setDraft(null)}
          confirm={{ label: gt`Add`, disabled: !save, loading: pending, onPress: add }}
        />
      }
    >
      {error === null ? null : <ErrorBanner message={error} />}
      <View className="gap-1.5">
        <Text textRole="footnote" className="px-1 text-foreground-muted">{gt`Name`}</Text>
        <AppTextInput
          className={INPUT_CLASS_NAME}
          accessibilityLabel={gt`Name`}
          editable={!pending}
          value={draft.name}
          onChangeText={(name) => change({ name })}
        />
      </View>
      {kind.accounts ? (
        <View className="gap-1.5">
          <Text textRole="footnote" className="px-1 text-foreground-muted">{gt`Account`}</Text>
          <ComputeSignInFields
            provider={kind.provider}
            machineAccount={kind.machineAccount}
            value={draft.signIn}
            disabled={pending}
            onChange={(signIn) => {
              change({ signIn });
              clear();
            }}
            onSubmit={() => void KeyboardController.dismiss()}
          />
        </View>
      ) : null}
      <ComputeSizeRows
        sizes={draft.sizes}
        disabled={pending}
        onChange={(sizes) => change({ sizes })}
      />
      <SettingsSection>
        <SettingsSwitchRow
          label={gt`Create without asking`}
          subtitle={gt`Any thread in Auto or Full access may create these sizes, inside the limits.`}
          value={draft.createWithoutAsking}
          disabled={pending}
          onValueChange={(createWithoutAsking) => change({ createWithoutAsking })}
        />
      </SettingsSection>
      {computeIsPaid(kind.sizes) ? (
        <View className="gap-1.5">
          <Text textRole="footnote" className="px-1 text-foreground-muted">
            {gt`Spend at most, in dollars`}
          </Text>
          <AppTextInput
            className={INPUT_CLASS_NAME}
            accessibilityLabel={gt`Spend at most, in dollars`}
            keyboardType="decimal-pad"
            editable={!pending}
            value={draft.cap}
            onChangeText={(cap) => change({ cap })}
          />
          <Text
            textRole="footnote"
            accessibilityLiveRegion="polite"
            className={capInvalid ? "px-1 text-danger-foreground" : "px-1 text-foreground-muted"}
          >
            {capInvalid
              ? gt`Type an amount`
              : limits
                ? computeCapNote(
                    limits,
                    total,
                    now,
                    (endsAtMs) => computeLastDay(endsAtMs, now, locale),
                    m,
                  )
                : gt`For 30 days`}
          </Text>
          {capReading === null ? null : (
            <Text
              textRole="footnote"
              accessibilityLiveRegion="polite"
              className="px-1 text-foreground"
            >
              {capReading}
            </Text>
          )}
        </View>
      ) : null}
      {kind.provider === "sbx" ? (
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {computeClosesBrowser(machine, m)}
        </Text>
      ) : null}
    </FitSheet>
  );
}
