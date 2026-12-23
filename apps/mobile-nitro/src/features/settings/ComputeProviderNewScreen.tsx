import {
  COMPUTE_EMPTY_KEY,
  COMPUTE_INSTALL_PAGES,
  COMPUTE_KEY_PAGES,
  type ComputeProviderDraft,
  type ComputeSignIn,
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
import type { ComputeProvider, ComputeProviders, EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import {
  computeProviderRequests,
  useComputeProviders,
  useComputeRequest,
  useSandboxHostName,
} from "../../state/compute.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { alert, dismissKeyboard } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { ComputeLoading, ComputeSizeRows, useAskKey } from "./ComputeProviderFields.tsx";
import {
  ActionRow,
  ChoiceRow,
  FieldRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  ToggleRow,
} from "./controls.tsx";

type Setup = NonNullable<ComputeProviders["setup"]>;
type Kind = Setup["kinds"][number];

interface PageProps {
  readonly environmentId: EnvironmentId;
  readonly compute: ComputeProviders;
}

/** Adds a place where threads on one machine can get a sandbox: pick a kind, then set it up. */
export function ComputeProviderNewScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["ComputeProviderNew"];
  const machine = useSandboxHostName(environmentId)(environmentId);
  const { data: compute, error, refresh } = useComputeProviders(environmentId);
  const [provider, setProvider] = useState<ComputeProvider | null>(null);
  const kinds = compute?.setup?.kinds;
  const kind = kinds?.find((candidate) => candidate.provider === provider);
  return (
    <SettingsPage lazy>
      {compute && kinds ? (
        <>
          <GroupedSection>
            {kinds.map((option) => (
              <ChoiceRow
                key={option.provider}
                title={computeProviderName(option.provider, m)}
                description={computeKindNote(option, compute.setup?.docker, machine, m)}
                selected={option.provider === provider}
                disabled={
                  option.problem !== undefined || computeKindBusy(option, compute.setup?.docker)
                }
                onPress={() => setProvider(option.provider)}
              />
            ))}
          </GroupedSection>
          {kind ? (
            <ProviderForm
              key={kind.provider}
              environmentId={environmentId}
              machine={machine}
              compute={compute}
              kind={kind}
            />
          ) : (
            <HowToInstall
              kinds={kinds}
              observedAtMs={compute.observedAtMs}
              onCheckAgain={refresh}
            />
          )}
        </>
      ) : compute ? (
        <Note>{m(msg`Only an administrator of ${{ machine }} can change this.`)}</Note>
      ) : (
        <ComputeLoading error={error} />
      )}
    </SettingsPage>
  );
}

function HowToInstall({
  kinds,
  observedAtMs,
  onCheckAgain,
}: {
  readonly kinds: Setup["kinds"];
  readonly observedAtMs: number;
  readonly onCheckAgain: () => void;
}) {
  const m = useMessages();
  const [askedAtMs, setAskedAtMs] = useState<number | null>(null);
  const missing = kinds.filter(({ problem }) => problem === "not_installed");
  if (missing.length === 0) return null;
  return (
    <GroupedSection title={m(msg("How to install"))}>
      {missing.map(({ provider }) => {
        const page = COMPUTE_INSTALL_PAGES[provider];
        return page ? (
          <ActionRow
            key={provider}
            icon="arrow.up.right"
            title={computeProviderName(provider, m)}
            onPress={() => openUrl(page)}
          />
        ) : null;
      })}
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Check again"))}
        busyTitle={m(msg("Checking…"))}
        busy={askedAtMs === observedAtMs}
        onPress={() => {
          setAskedAtMs(observedAtMs);
          onCheckAgain();
        }}
      />
    </GroupedSection>
  );
}

function ProviderForm({
  environmentId,
  machine,
  compute,
  kind,
}: PageProps & { readonly machine: string; readonly kind: Kind }) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const askKey = useAskKey(kind.provider);
  const { saveProvider } = computeProviderRequests(environmentId);
  const { pending, error, send } = useComputeRequest();
  const [draft, setDraft] = useState<ComputeProviderDraft>(() =>
    computeProviderDraft(kind, compute, Date.now(), locale, m),
  );
  const change = (next: Partial<ComputeProviderDraft>) =>
    setDraft((current) => ({ ...current, ...next }));
  const limits = computeOwnLimits(compute) ?? undefined;
  const byKey = draft.signIn.by === "key";
  const saveWith = (signIn: ComputeSignIn) =>
    computeDraftSave(kind, { ...draft, signIn }, limits, now, locale);
  // The key is asked for last, so it is never kept here.
  const { capInvalid, total, save: ready } = saveWith({ by: "machine" });
  const capReading = computeAmountReading(draft.cap, locale, m);
  const add = async () => {
    // It comes back after the question for the key, over what the server answers.
    dismissKeyboard();
    const key = kind.accounts && byKey ? await askKey() : null;
    if (key === undefined) return;
    const signIn: ComputeSignIn = key === null ? { by: "machine" } : { by: "key", key };
    const { save } = saveWith(signIn);
    if (!save) return;
    const known = new Set(compute.providers.map(({ adapterId }) => adapterId));
    await send(
      saveProvider(save),
      (saved) => {
        const added = saved.providers.find(({ adapterId }) => !known.has(adapterId));
        if (kind.accounts && added?.setup?.check)
          alert(
            m(msg`${{ provider: draft.name.trim() }} is added.`),
            computeCheckLabel(
              added.setup.check,
              (endsAtMs) => computeLastDay(endsAtMs, now, locale),
              m,
            ),
          );
        if (navigation.isFocused()) navigation.goBack();
      },
      (failure) => computeProviderFailureCopy(failure, kind.provider, signIn.by, compute, m),
    );
  };
  const keyPage = COMPUTE_KEY_PAGES[kind.provider];
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <GroupedSection title={m(msg("Name"))}>
        <FieldRow
          placeholder={m(msg("Name"))}
          defaultValue={draft.name}
          onChange={(name) => change({ name })}
        />
      </GroupedSection>
      {kind.accounts ? (
        <GroupedSection title={m(msg("Account"))}>
          <ChoiceRow
            title={m(msg("API key"))}
            selected={byKey}
            disabled={pending}
            onPress={() => change({ signIn: COMPUTE_EMPTY_KEY })}
          />
          {kind.machineAccount === undefined ? null : (
            <ChoiceRow
              title={m(msg("This machine's sign-in"))}
              description={kind.machineAccount}
              selected={!byKey}
              disabled={pending}
              onPress={() => change({ signIn: { by: "machine" } })}
            />
          )}
          {byKey && keyPage ? (
            <ActionRow
              icon="arrow.up.right"
              title={m(msg("Get a key"))}
              onPress={() => openUrl(keyPage)}
            />
          ) : null}
        </GroupedSection>
      ) : null}
      <ComputeSizeRows
        sizes={draft.sizes}
        disabled={pending}
        onChange={(sizes) => change({ sizes })}
      />
      <GroupedSection>
        <ToggleRow
          title={m(msg("Create without asking"))}
          description={m(
            msg("Any thread in Auto or Full access may create these sizes, inside the limits."),
          )}
          value={draft.createWithoutAsking}
          disabled={pending}
          onChange={(createWithoutAsking) => change({ createWithoutAsking })}
        />
      </GroupedSection>
      {computeIsPaid(kind.sizes) ? (
        <>
          <GroupedSection title={m(msg("Spend at most, in dollars"))}>
            <FieldRow
              placeholder="0"
              defaultValue={draft.cap}
              onChange={(cap) => change({ cap })}
            />
          </GroupedSection>
          <Note {...(capInvalid && { tone: "danger" as const })}>
            {capInvalid
              ? m(msg("Type an amount"))
              : limits
                ? computeCapNote(
                    limits,
                    total,
                    now,
                    (endsAtMs) => computeLastDay(endsAtMs, now, locale),
                    m,
                  )
                : m(msg("For 30 days"))}
          </Note>
          {capReading === null ? null : <Note>{capReading}</Note>}
        </>
      ) : null}
      {kind.provider === "sbx" ? <Note>{computeClosesBrowser(machine, m)}</Note> : null}
      {error === null ? null : <Note tone="danger">{error}</Note>}
      <Button
        fullWidth
        tone="primary"
        label={
          pending
            ? kind.accounts
              ? m(msg("Trying the account…"))
              : m(msg("Adding..."))
            : m(msg("Add"))
        }
        disabled={pending || !ready}
        onPress={() => void add()}
      />
    </View>
  );
}
