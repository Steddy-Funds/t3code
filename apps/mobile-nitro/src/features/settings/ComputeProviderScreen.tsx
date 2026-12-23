import {
  COMPUTE_KEY_PAGES,
  COMPUTE_MICROS,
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
  type ThreadId,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { useComputeProviders, useSandboxHostName } from "../../state/compute.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert, prompt } from "../../ui/uikit.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  ComputeLoading,
  type ComputeProviderProps,
  ComputeSizeRows,
  useAskAmount,
  useAskKey,
  useComputeProviderChange,
} from "./ComputeProviderFields.tsx";
import {
  ActionRow,
  Note,
  SETTINGS_SECTION_GAP,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";

type Setup = NonNullable<ComputeProviderEntry["setup"]>;
type EditorProps = ComputeProviderProps & { readonly setup: Setup };

/** The settings of one provider, for an administrator of the machine that uses it. */
export function ComputeProviderScreen() {
  const m = useMessages();
  const { environmentId, adapterId } = useRoute().params as SettingsRoutes["ComputeProvider"];
  const { data: compute, error } = useComputeProviders(environmentId);
  const machine = useSandboxHostName(environmentId)(environmentId);
  const entry = compute?.providers.find((candidate) => candidate.adapterId === adapterId);
  return (
    <SettingsPage lazy>
      {compute && entry?.setup ? (
        <ProviderEditor
          environmentId={environmentId}
          compute={compute}
          entry={entry}
          setup={entry.setup}
        />
      ) : compute ? (
        <Note>
          {entry
            ? m(msg`Only an administrator of ${{ machine }} can change this.`)
            : m(msg("This provider was removed."))}
        </Note>
      ) : (
        <ComputeLoading error={error} />
      )}
    </SettingsPage>
  );
}

function ProviderEditor({ setup, ...props }: EditorProps) {
  const { environmentId, compute, entry } = props;
  const m = useMessages();
  const { pending, error, save, offered } = useComputeProviderChange(props);
  const hostName = useSandboxHostName(environmentId);
  const machine = hostName(environmentId);
  const host = hostName(entry.environmentId);
  const lending = entry.provider === COMPUTE_MACHINE;
  const kind = compute.setup?.kinds.find(({ provider }) => provider === entry.provider);
  const trouble = computeProviderTrouble(entry, m);
  const overdue = computeOverdueLabel(entry, m);
  const { command } = entry;
  const rename = async () => {
    const name = (
      await prompt({
        title: m(msg("Name")),
        initialValue: entry.name,
        confirmText: m(msg({ context: "button, save a changed limit" })`Save`),
      })
    )?.trim();
    if (name && name !== entry.name) save({ name });
  };
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <Note>{computeProviderTitle(entry, m)}</Note>
      {overdue === null ? null : (
        <Note tone="danger">
          {[
            overdue,
            m(
              msg`T3 Code keeps asking ${{ provider: computeProviderTitle(entry, m) }} to stop. Until it has, this can cost more than your limit.`,
            ),
          ].join("\n")}
        </Note>
      )}
      {command ? (
        <GroupedSection title={m(msg`Run this on ${{ machine }}`)}>
          <TextBlock lines={[command]} />
          <ActionRow
            icon="doc.on.doc"
            title={m(msg("Copy command"))}
            onPress={() => copyText(command)}
          />
        </GroupedSection>
      ) : null}
      {entry.environmentId === environmentId && kind?.accounts ? (
        <Account {...props} setup={setup} machineAccount={kind.machineAccount} />
      ) : entry.state === "new_link" ? (
        <GroupedSection>
          <TextBlock lines={[trouble, computeNewLinkNote(host, m)]} tone="danger" />
          <ActionRow
            icon="link"
            title={m(msg("Use the new link"))}
            busy={pending}
            onPress={() => save({ newLink: true })}
          />
        </GroupedSection>
      ) : trouble === null ? null : (
        <CheckAgain
          {...props}
          trouble={
            entry.state === "not_allowed"
              ? [trouble, computeNotAllowedNote(host, m)].join("\n")
              : trouble
          }
        />
      )}
      <GroupedSection>
        <GroupedRow
          title={m(msg("Name"))}
          detail={entry.name}
          disabled={pending}
          onPress={() => void rename()}
        />
        <ToggleRow
          title={m(msg("Create without asking"))}
          description={
            lending
              ? m(
                  msg(
                    "Any thread in Auto or Full access may create sandboxes there, inside that machine's limits.",
                  ),
                )
              : m(
                  msg(
                    "Any thread in Auto or Full access may create these sizes, inside the limits.",
                  ),
                )
          }
          value={setup.createWithoutAsking}
          disabled={pending}
          onChange={(createWithoutAsking) => save({ createWithoutAsking })}
        />
        {computeIsPaid(offered) ? (
          <Cap {...props} setup={setup} pending={pending} save={save} />
        ) : null}
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
      {lending ? (
        entry.lent?.allowed ? (
          <GroupedSection title={m(msg("Providers"))}>
            <TextBlock lines={[computeLentLabel(entry.lent, entry.name, m)]} />
          </GroupedSection>
        ) : null
      ) : (
        <ComputeSizeRows
          sizes={computeSizeChoices(offered, setup.sizes)}
          disabled={pending}
          onChange={(sizes) => save({ sizes: computeChosenSizes(sizes) })}
        />
      )}
      <Remove {...props} setup={setup} machine={machine} />
    </View>
  );
}

/** The page itself says whether that helped. */
function CheckAgain({ trouble, ...props }: ComputeProviderProps & { readonly trouble: string }) {
  const m = useMessages();
  const { pending, error, send, requests } = useComputeProviderChange(props);
  return (
    <GroupedSection>
      <TextBlock lines={[trouble, error]} tone="danger" />
      <ActionRow
        icon="arrow.clockwise"
        title={m(msg("Check again"))}
        busyTitle={m(msg("Checking…"))}
        busy={pending}
        onPress={() => void send(requests.testProvider({ adapterId: props.entry.adapterId }))}
      />
    </GroupedSection>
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
  const m = useMessages();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
  const askKey = useAskKey(entry.provider);
  const { pending, error, save, send, requests } = useComputeProviderChange(props);
  const [asked, setAsked] = useState<"test" | "sign-in">("test");
  const [check, setCheck] = useState<ComputeProviderCheck | null>(null);
  const signIn = (next: NonNullable<Parameters<typeof save>[0]["account"]>) => {
    setAsked("sign-in");
    setCheck(null);
    save({ account: next }, ({ providers }) =>
      setCheck(
        providers.find(({ adapterId }) => adapterId === entry.adapterId)?.setup?.check ?? null,
      ),
    );
  };
  const signInByKey = async () => {
    const key = await askKey();
    if (key !== undefined) signIn({ by: "key", key });
  };
  const signInByMachine = async (name: string) => {
    const title = m(msg("This machine's sign-in"));
    if (await confirmAlert({ title, message: name, confirmTitle: m(msg("Change")) }))
      signIn({ by: "machine" });
  };
  const signedOut = entry.state === "signed_out";
  const trouble = computeProviderTrouble(entry, m);
  const keyPage = COMPUTE_KEY_PAGES[entry.provider];
  return (
    <>
      <GroupedSection
        title={m(msg("Account"))}
        {...(check && {
          footer: computeCheckLabel(check, (endsAtMs) => computeLastDay(endsAtMs, now, locale), m),
        })}
      >
        <TextBlock
          title={(signedOut ? account?.name : undefined) ?? computeAccountLabel(setup, m)}
          lines={[trouble]}
          tone="danger"
        />
        <ActionRow
          icon="checkmark.circle"
          title={m(msg({ context: "button, try an account" })`Test`)}
          busyTitle={asked === "test" ? m(msg("Testing…")) : m(msg("Trying the account…"))}
          busy={pending}
          onPress={() => {
            setAsked("test");
            setCheck(null);
            void send(requests.testProvider({ adapterId: entry.adapterId }), setCheck);
          }}
        />
        <GroupedRow
          title={account?.by === "key" ? m(msg("Replace key")) : m(msg("API key"))}
          disabled={pending}
          onPress={() => void signInByKey()}
        />
        {machineAccount !== undefined && (signedOut || account?.by === "key") ? (
          <GroupedRow
            title={m(msg("This machine's sign-in"))}
            subtitle={machineAccount}
            disabled={pending}
            onPress={() => void signInByMachine(machineAccount)}
          />
        ) : null}
        {keyPage ? (
          <ActionRow
            icon="arrow.up.right"
            title={m(msg("Get a key"))}
            onPress={() => openUrl(keyPage)}
          />
        ) : null}
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </>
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
  const title = m(msg("Spend at most, in dollars"));
  const change = async (capMicros: number) => {
    const total = computeNewTotal(limits, capMicros, now);
    if (!total) return save({ capMicros });
    const confirmed = await confirmAlert({
      title,
      message: note(total),
      confirmTitle: m(msg({ context: "button, save a changed limit" })`Save`),
    });
    if (confirmed) save({ capMicros, total });
  };
  return (
    <GroupedRow
      title={m(msg("Spend at most"))}
      subtitle={note(undefined)}
      detail={
        saved === null
          ? m(msg({ context: "a provider with no spending limit of its own" })`No own limit`)
          : formatMicros(saved)
      }
      disabled={pending}
      onPress={() =>
        void askAmount({
          title,
          message: m(msg("Leave it empty for no limit of its own.")),
          value: saved,
          unit: COMPUTE_MICROS,
          min: 0,
          onNone: () => save({ capMicros: null }),
          onAmount: (capMicros) => void change(capMicros),
        })
      }
    />
  );
}

function Remove({ setup, machine, ...props }: EditorProps & { readonly machine: string }) {
  const { environmentId, entry } = props;
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { pending, error, send, requests } = useComputeProviderChange(props);
  const running = entry.running > 0;
  const provider = computeProviderTitle(entry, m);
  const title = m(msg`Remove ${{ provider }}?`);
  const nameOf = (threadId: ThreadId) =>
    appAtomRegistry.get(environmentThreadShells.threadShellAtom({ environmentId, threadId }))
      ?.title ?? m(msg`Thread ${{ id: threadId.slice(-8) }}`);
  const remove = async (agreed: ComputeRemoveAnswers = {}) => {
    const result = await send(
      requests.removeProvider({
        adapterId: entry.adapterId,
        expectedRevision: setup.revision,
        stopRunning: running,
        ...agreed,
      }),
    );
    if (!navigation.isFocused()) return;
    if (result._tag === "Success") return navigation.goBack();
    const failure = squashAtomCommandFailure(result);
    const [unsaved, overdue] = [computeUnsavedOf(failure), computeOverdueOf(failure)];
    if (unsaved === null && overdue === null) return;
    const confirmed = await confirmAlert({
      title,
      message: [
        ...(overdue ? [computeOverdueNote(overdue, provider, m)] : []),
        ...(unsaved
          ? [
              fleetUnsavedNote(unsaved, m),
              ...unsaved.threads.map(
                (thread) =>
                  `${nameOf(thread.threadId)}: ${fleetUnsavedLoss(thread, savedAtLabel, m)}`,
              ),
            ]
          : []),
      ].join("\n"),
      confirmTitle:
        unsaved || !overdue ? m(msg("Remove without saving")) : computeOverdueConfirm(overdue, m),
      destructive: true,
    });
    if (confirmed) await remove(computeRemoveAnswers(agreed, unsaved, overdue));
  };
  const askRemove = async () => {
    const confirmed = await confirmAlert({
      title,
      message: computeRemoveNote(entry, machine, m),
      confirmTitle: running ? m(msg("Stop them and remove")) : m(msg("Remove")),
      destructive: true,
    });
    if (confirmed) await remove();
  };
  return (
    <>
      <GroupedSection>
        <GroupedRow
          icon="minus.circle"
          tint={theme.danger}
          title={
            pending ? (running ? m(msg("Stopping…")) : m(msg("Removing…"))) : m(msg("Remove…"))
          }
          disabled={pending}
          onPress={() => void askRemove()}
        />
      </GroupedSection>
      {error === null ? null : <Note tone="danger">{error}</Note>}
    </>
  );
}
