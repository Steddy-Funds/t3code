import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  COMPUTE_EMPTY_KEY,
  COMPUTE_MICROS,
  type ComputeSignIn,
  computeAccountLabel,
  computeCapNote,
  computeCheckLabel,
  computeChosenSizes,
  computeIsPaid,
  computeLastDay,
  computeLentLabel,
  computeNewLinkNote,
  computeNewTotal,
  computeNotAllowedNote,
  computeProviderTitle,
  computeProviderTrouble,
  type ComputeRemoveAnswers,
  computeOverdueConfirm,
  computeOverdueLabel,
  computeOverdueNote,
  computeRemoveAnswers,
  computeRemoveNote,
  computeSignInReady,
  computeSizeChoices,
} from "@t3tools/client-runtime/state/compute-providers";
import {
  computeOverdueOf,
  computeUnsavedOf,
  formatMicros,
  savedAtLabel,
} from "@t3tools/client-runtime/state/compute";
import { fleetUnsavedLoss, fleetUnsavedNote } from "@t3tools/client-runtime/state/compute-fleet";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  COMPUTE_MACHINE,
  type ComputeProviderCheck,
  type ComputeProviderEntry,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { machineThreadTitlesAtom } from "../../components/machineResources/machineSheetState";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useComputeProviders, useSandboxHostName } from "../../state/compute";
import {
  ComputeLoading,
  ComputeSignInFields,
  ComputeSizeRows,
  useAskAmount,
} from "./components/ComputeProviderFields";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { type ComputeProviderProps, useComputeProviderChange } from "./useComputeProviderChange";

type Setup = NonNullable<ComputeProviderEntry["setup"]>;
type EditorProps = ComputeProviderProps & { readonly setup: Setup };

/** The settings of one provider, for an administrator of the machine that uses it. */
export function SettingsComputeProviderRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly adapterId: string;
}>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { environmentId, adapterId } = route.params;
  const { data: compute, error } = useComputeProviders(environmentId);
  const machine = useSandboxHostName(environmentId)(environmentId);
  const entry = compute?.providers.find((candidate) => candidate.adapterId === adapterId);
  return (
    <SettingsScreen
      title={
        entry
          ? computeProviderTitle(entry, m)
          : gt({ context: "settings page of one provider of sandboxes" })`Provider`
      }
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {compute && entry?.setup ? (
          <ProviderEditor
            environmentId={environmentId}
            compute={compute}
            entry={entry}
            setup={entry.setup}
          />
        ) : compute ? (
          <Text className="px-2 text-base text-foreground-muted">
            {entry
              ? gt`Only an administrator of ${{ machine }} can change this.`
              : gt`This provider was removed.`}
          </Text>
        ) : (
          <ComputeLoading error={error} />
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function ProviderEditor({ setup, ...props }: EditorProps) {
  const { environmentId, compute, entry } = props;
  const gt = useGT();
  const m = useMessages();
  const { pending, error, save, offered } = useComputeProviderChange(props);
  const hostName = useSandboxHostName(environmentId);
  const machine = hostName(environmentId);
  const host = hostName(entry.environmentId);
  const lending = entry.provider === COMPUTE_MACHINE;
  const own = entry.environmentId === environmentId;
  const kind = compute.setup?.kinds.find(({ provider }) => provider === entry.provider);
  const trouble = computeProviderTrouble(entry, m);
  const overdue = computeOverdueLabel(entry, m);
  const hasAccount = own && Boolean(kind?.accounts);
  return (
    <>
      {trouble === null || hasAccount ? null : (
        <ErrorBanner
          message={[
            trouble,
            ...(entry.state === "not_allowed" ? [computeNotAllowedNote(host, m)] : []),
            ...(entry.state === "new_link" ? [computeNewLinkNote(host, m)] : []),
          ].join("\n")}
        />
      )}
      {overdue === null ? null : (
        <ErrorBanner
          message={[
            overdue,
            gt`T3 Code keeps asking ${{ provider: computeProviderTitle(entry, m) }} to stop. Until it has, this can cost more than your limit.`,
          ].join("\n")}
        />
      )}
      {entry.command ? (
        <SettingsSection title={gt`Run this on ${{ machine }}`}>
          <Text selectable className="px-4 pt-3 font-mono text-sm text-foreground">
            {entry.command}
          </Text>
          <ListActionRow
            label={gt`Copy command`}
            onPress={() => copyTextWithHaptic(entry.command ?? "")}
          />
        </SettingsSection>
      ) : null}
      {entry.state === "new_link" ? (
        <Button
          fullWidth
          label={gt`Use the new link`}
          loading={pending}
          onPress={() => save({ newLink: true })}
        />
      ) : trouble === null || hasAccount ? null : (
        <CheckAgain {...props} />
      )}
      {hasAccount ? (
        <Account {...props} setup={setup} machineAccount={kind?.machineAccount} />
      ) : null}
      <SettingsSection>
        <ListActionRow
          label={gt`Name`}
          detail={entry.name}
          disabled={pending}
          onPress={() =>
            void Dialog.prompt({
              title: gt`Name`,
              initialValue: entry.name,
              confirmText: gt({ context: "button, save a changed limit" })`Save`,
              onConfirm: (text) => {
                const name = text.trim();
                if (name !== "" && name !== entry.name) save({ name });
              },
            })
          }
        />
        <SettingsSwitchRow
          label={gt`Create without asking`}
          subtitle={
            lending
              ? gt`Any thread in Auto or Full access may create sandboxes there, inside that machine's limits.`
              : gt`Any thread in Auto or Full access may create these sizes, inside the limits.`
          }
          value={setup.createWithoutAsking}
          disabled={pending}
          onValueChange={(createWithoutAsking) => save({ createWithoutAsking })}
        />
        {computeIsPaid(offered) ? (
          <Cap {...props} setup={setup} pending={pending} save={save} />
        ) : null}
      </SettingsSection>
      {error === null ? null : <ErrorBanner message={error} />}
      {lending ? (
        entry.lent?.allowed ? (
          <SettingsSection title={gt`Providers`}>
            <ListRowLayout label={computeLentLabel(entry.lent, entry.name, m)} />
          </SettingsSection>
        ) : null
      ) : (
        <ComputeSizeRows
          sizes={computeSizeChoices(offered, setup.sizes)}
          disabled={pending}
          onChange={(sizes) => save({ sizes: computeChosenSizes(sizes) })}
        />
      )}
      <Remove {...props} setup={setup} machine={machine} />
    </>
  );
}

/** The page itself says whether that helped. */
function CheckAgain(props: ComputeProviderProps) {
  const gt = useGT();
  const { pending, error, send, requests } = useComputeProviderChange(props);
  return (
    <View className="gap-2">
      <Button
        fullWidth
        label={pending ? gt`Checking…` : gt`Check again`}
        loading={pending}
        onPress={() => void send(requests.testProvider({ adapterId: props.entry.adapterId }))}
      />
      {error === null ? null : <ErrorBanner message={error} />}
    </View>
  );
}

/** Who the provider is signed in as, a test of it, and the way to another key or account. */
function Account({
  setup,
  machineAccount,
  ...props
}: EditorProps & { readonly machineAccount: string | undefined }) {
  const { entry } = props;
  const { account } = setup;
  const byKey = account?.by === "key";
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const signedOut = entry.state === "signed_out";
  const [signIn, setSignIn] = useState<ComputeSignIn | null>(signedOut ? COMPUTE_EMPTY_KEY : null);
  const { pending, error, save, send, requests, clear } = useComputeProviderChange(
    props,
    signIn?.by,
  );
  const [check, setCheck] = useState<ComputeProviderCheck | null>(null);
  const start = (next: ComputeSignIn | null) => {
    setSignIn(next);
    setCheck(null);
    clear();
  };
  const submit = () => {
    if (!signIn || !computeSignInReady(signIn) || pending) return;
    save({ account: signIn }, ({ providers }) => {
      setSignIn(null);
      setCheck(
        providers.find(({ adapterId }) => adapterId === entry.adapterId)?.setup?.check ?? null,
      );
    });
  };
  const trouble = computeProviderTrouble(entry, m);
  return (
    <View className="gap-3">
      <SettingsSection
        title={gt`Account`}
        {...(check && {
          footer: computeCheckLabel(check, (endsAtMs) => computeLastDay(endsAtMs, now, locale), m),
        })}
      >
        <ListRowLayout
          label={
            signedOut
              ? [account?.name, trouble].filter(Boolean).join(" · ")
              : computeAccountLabel(setup, m)
          }
          tone={signedOut ? "danger" : "default"}
          {...(!signedOut && trouble !== null && { description: trouble })}
        />
        {signIn === null ? (
          <>
            <ListActionRow
              label={pending ? gt`Testing…` : gt({ context: "button, try an account" })`Test`}
              loading={pending}
              onPress={() => {
                setCheck(null);
                void send(requests.testProvider({ adapterId: entry.adapterId }), setCheck);
              }}
            />
            <ListActionRow
              label={byKey ? gt`Replace key` : gt`Change`}
              disabled={pending}
              onPress={() => start(COMPUTE_EMPTY_KEY)}
            />
          </>
        ) : null}
      </SettingsSection>
      {signIn ? (
        <>
          <ComputeSignInFields
            provider={entry.provider}
            machineAccount={machineAccount}
            value={signIn}
            disabled={pending}
            onChange={(next) => {
              setSignIn(next);
              clear();
            }}
            onSubmit={submit}
          />
          <View className="flex-row justify-end gap-2">
            {signedOut ? null : (
              <Button
                tone="text"
                label={gt`Cancel`}
                disabled={pending}
                onPress={() => start(null)}
              />
            )}
            <Button
              tone="primary"
              label={
                pending
                  ? gt`Trying the account…`
                  : gt({ context: "button, save an API key or account" })`Save`
              }
              loading={pending}
              disabled={!computeSignInReady(signIn)}
              onPress={submit}
            />
          </View>
        </>
      ) : null}
      {error === null ? null : <ErrorBanner message={error} />}
    </View>
  );
}

/** What this provider alone may spend. A larger limit for everything is asked about first. */
function Cap({
  compute,
  setup,
  pending,
  save,
}: EditorProps & {
  readonly pending: boolean;
  readonly save: ReturnType<typeof useComputeProviderChange>["save"];
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const askAmount = useAskAmount();
  const limits = compute.setup?.budget;
  if (!limits) return null;
  const saved = setup.capMicros ?? null;
  const note = (total: ReturnType<typeof computeNewTotal>) =>
    computeCapNote(
      limits,
      total,
      now,
      (endsAtMs) => computeLastDay(endsAtMs, now, locale),
      m,
      setup.renewsAtMs,
    );
  const title = gt`Spend at most, in dollars`;
  return (
    <ListActionRow
      label={gt`Spend at most`}
      description={note(undefined)}
      detail={
        saved === null
          ? gt({ context: "a provider with no spending limit of its own" })`No own limit`
          : formatMicros(saved)
      }
      disabled={pending}
      onPress={() =>
        askAmount({
          title,
          message: gt`Leave it empty for no limit of its own.`,
          value: saved,
          unit: COMPUTE_MICROS,
          min: 0,
          onNone: () => save({ capMicros: null }),
          onAmount: (capMicros) => {
            const total = computeNewTotal(limits, capMicros, now);
            if (!total) return save({ capMicros });
            void Dialog.confirm({
              title,
              message: note(total),
              confirmText: gt({ context: "button, save a changed limit" })`Save`,
              onConfirm: () => save({ capMicros, total }),
            });
          },
        })
      }
    />
  );
}

function Remove({ setup, machine, ...props }: EditorProps & { readonly machine: string }) {
  const { environmentId, entry } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const titles = useAtomValue(machineThreadTitlesAtom(environmentId));
  const { pending, error, send, requests } = useComputeProviderChange(props);
  const [asked, setAsked] = useState<{
    readonly unsaved: ReturnType<typeof computeUnsavedOf>;
    readonly overdue: ReturnType<typeof computeOverdueOf>;
    readonly agreed: ComputeRemoveAnswers;
  } | null>(null);
  const running = entry.running > 0;
  const provider = computeProviderTitle(entry, m);
  const title = gt`Remove ${{ provider }}?`;
  const remove = async (agreed: ComputeRemoveAnswers = {}) => {
    setAsked(null);
    const result = await send(
      requests.removeProvider({
        adapterId: entry.adapterId,
        expectedRevision: setup.revision,
        stopRunning: running,
        ...agreed,
      }),
      () => {
        if (navigation.isFocused()) navigation.goBack();
      },
    );
    if (result._tag !== "Failure") return;
    const failure = squashAtomCommandFailure(result);
    const [unsaved, overdue] = [computeUnsavedOf(failure), computeOverdueOf(failure)];
    if (unsaved || overdue) setAsked({ unsaved, overdue, agreed });
  };
  const question = asked && {
    message: [
      ...(asked.overdue ? [computeOverdueNote(asked.overdue, provider, m)] : []),
      ...(asked.unsaved
        ? [
            fleetUnsavedNote(asked.unsaved, m),
            ...asked.unsaved.threads.map(
              (thread) =>
                `${titles.get(thread.threadId) ?? gt`Thread ${{ id: thread.threadId.slice(-8) }}`}: ${fleetUnsavedLoss(thread, savedAtLabel, m)}`,
            ),
          ]
        : []),
    ].join("\n"),
    confirmText:
      asked.unsaved || !asked.overdue
        ? gt`Remove without saving`
        : computeOverdueConfirm(asked.overdue, m),
    answers: computeRemoveAnswers(asked.agreed, asked.unsaved, asked.overdue),
  };
  return (
    <View className="gap-3">
      <SettingsSection>
        <ListActionRow
          tone="danger"
          label={pending ? (running ? gt`Stopping…` : gt`Removing…`) : gt`Remove…`}
          loading={pending}
          onPress={() =>
            void Dialog.confirm({
              title,
              message: computeRemoveNote(entry, machine, m),
              confirmText: running ? gt`Stop them and remove` : gt`Remove`,
              destructive: true,
              onConfirm: () => void remove(),
            })
          }
        />
      </SettingsSection>
      {question ? (
        <>
          <ErrorBanner message={question.message} />
          <Button
            tone="danger"
            label={question.confirmText}
            onPress={() =>
              void Dialog.confirm({
                title,
                message: question.message,
                confirmText: question.confirmText,
                destructive: true,
                onConfirm: () => void remove(question.answers),
              })
            }
          />
        </>
      ) : error === null ? null : (
        <ErrorBanner message={error} />
      )}
    </View>
  );
}
