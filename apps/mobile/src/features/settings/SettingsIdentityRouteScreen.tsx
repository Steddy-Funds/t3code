import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  GITHUB_NEW_GPG_KEY_URL,
  activeRosterPerson,
  aggregateRosterPeople,
  collectAllSignedEntries,
  formatFingerprintFull,
  formatFingerprintLines,
  formatFingerprintShort,
  isValidGitHubUsername,
  missingSignedEntriesForRoster,
  normalizeGitHubUsername,
  wasRevoked,
  type RosterPerson,
} from "@t3tools/client-runtime/state/identity";
import type { EnvironmentId, SignedRosterEntry } from "@t3tools/contracts";
import * as Clipboard from "expo-clipboard";
import { useGT, useMessages } from "gt-react-native";
import { useContext, useRef, useState, type ReactNode } from "react";
import { Linking, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { inspectMobilePublicKey, type MobilePublicKey } from "../../identity/openPgp";
import {
  connectMobileRoster,
  createMobileRosterHostsAtom,
  hasTrustedReplacement,
  hasUnreadableConnectedRoster,
  trustedLocalKeys,
  type MobileRosterHost,
} from "../../identity/roster";
import {
  mobileSigningKeys,
  mobileSigningProjectKey,
  type MobileSigningKeyInfo,
  type MobileSigningKeysState,
  type PendingRosterProof,
} from "../../identity/signingKeys";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { identityEnvironment } from "../../state/server";
import { environmentSession, sessionHasScope } from "../../state/session";
import {
  refreshMobileSigningKeysState,
  useMobileSigningKeysLoadState,
} from "../../state/signedMessages";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { UnsignedMessagesSection } from "./components/UnsignedMessagesSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { SignedOnlyRow } from "./SettingsServerControlsRouteScreen";
import { useSettingsWriter } from "./useSettingsWriter";

const mobileRosterHostsAtom = createMobileRosterHostsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  sessionHasScope,
  roster: identityEnvironment.roster,
});

function useIdentityAction() {
  const registry = useContext(RegistryContext);
  const roster = connectMobileRoster(registry, mobileRosterHostsAtom, identityEnvironment);
  const gt = useGT();
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  function run(work: () => Promise<unknown>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    void work()
      .catch((error: unknown) => {
        Dialog.alert(
          gt`Identity`,
          errorDisplayMessage(error, m) ?? gt`Could not finish this action. Try again.`,
        );
      })
      .finally(() => {
        inFlight.current = false;
        setPending(false);
      });
  }
  return { pending, run, roster };
}

type IdentityAction = ReturnType<typeof useIdentityAction>;

async function confirmSignedChanges(
  request: Omit<Dialog.ConfirmDialogRequest, "onConfirm" | "onCancel">,
) {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  await Dialog.confirm({
    ...request,
    onConfirm: () => resolve(true),
    onCancel: () => resolve(false),
  });
  return promise;
}

function Fingerprint({ value }: { readonly value: string }) {
  return (
    <Text selectable textRole="footnote" className="font-mono text-foreground-muted">
      {formatFingerprintLines(value).join("\n")}
    </Text>
  );
}

function localPerson(key: MobileSigningKeyInfo): RosterPerson {
  return {
    person: key.person,
    github: [key.github],
    fingerprint: key.fingerprint,
    publicKey: key.publicKey,
  };
}

function Picker({
  label,
  options,
  value,
  disabled,
  onPick,
}: {
  readonly label: string;
  readonly options: readonly { readonly id: string; readonly title: string }[];
  readonly value: string;
  readonly disabled: boolean;
  readonly onPick: (id: string) => void;
}) {
  const detail = options.find((option) => option.id === value)?.title;
  const row = (
    <ListRowLayout label={label} detail={detail} disabled={disabled} icon="chevron.down" />
  );
  if (disabled) return row;
  return (
    <Menu
      accessibilityRole="button"
      accessibilityLabel={[label, detail].filter(Boolean).join(", ")}
      title={label}
      actions={options.map(({ id, title }) => ({ id, title, state: value === id ? "on" : "off" }))}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event !== value && options.some(({ id }) => id === nativeEvent.event)) {
          onPick(nativeEvent.event);
        }
      }}
    >
      {row}
    </Menu>
  );
}

function keyOption(key: MobileSigningKeyInfo) {
  return { id: key.fingerprint, title: `@${key.github}` };
}

function KeyChoices({
  state,
  hosts,
  action,
  selected,
  onSelect,
}: {
  readonly state: MobileSigningKeysState;
  readonly hosts: readonly MobileRosterHost[];
  readonly action: IdentityAction;
  readonly selected: string | null;
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const projects = useProjects();
  const choices = state.keys.map(keyOption);
  const projectOptions = projects.map((project) => {
    const host = hosts.find((item) => item.environmentId === project.environmentId);
    return {
      id: mobileSigningProjectKey(project.environmentId, project.id),
      title: `${project.title} · ${host?.label ?? project.environmentId}`,
      project,
    };
  });
  const current = projectOptions.find((option) => option.id === selected) ?? projectOptions[0];
  const disabled = action.pending || !state.supported;
  return (
    <SettingsSection title={gt`Signing keys`}>
      {choices.length === 1 ? (
        <ListRowLayout label={gt`Device default`} detail={choices[0]?.title} />
      ) : (
        <Picker
          label={gt`Device default`}
          options={choices}
          value={state.defaultFingerprint ?? state.keys[0]!.fingerprint}
          disabled={disabled}
          onPick={(fingerprint) => action.run(() => mobileSigningKeys.setDefaultKey(fingerprint))}
        />
      )}
      {current ? (
        <>
          {projectOptions.length > 1 ? (
            <Picker
              label={gt`Project`}
              options={projectOptions}
              value={current.id}
              disabled={disabled}
              onPick={onSelect}
            />
          ) : null}
          <Picker
            label={projectOptions.length === 1 ? current.title : gt`Project key`}
            options={[{ id: "default", title: gt`Use default` }, ...choices]}
            value={
              state.projectKeyOverrides[current.id] ??
              state.projectKeyOverrides[current.project.id] ??
              "default"
            }
            disabled={disabled}
            onPick={(id) =>
              action.run(() =>
                mobileSigningKeys.setProjectKeyOverride({
                  environmentId: current.project.environmentId,
                  projectId: current.project.id,
                  fingerprint: id === "default" ? null : id,
                }),
              )
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}

function PersonFields({
  person,
  github,
  onPerson,
  onGitHub,
  pending,
}: {
  readonly person: string;
  readonly github: string;
  readonly onPerson: (value: string) => void;
  readonly onGitHub: (value: string) => void;
  readonly pending: boolean;
}) {
  const gt = useGT();
  return (
    <View className="gap-2 p-4">
      <AppTextInput
        accessibilityLabel={gt`GitHub username`}
        placeholder={gt`GitHub username`}
        value={github}
        editable={!pending}
        autoCapitalize="none"
        autoCorrect={false}
        onChangeText={onGitHub}
      />
      {github.trim() && !isValidGitHubUsername(github) ? (
        <Text accessibilityRole="alert" textRole="footnote" className="text-danger-foreground">
          {gt`Use up to 39 letters or numbers with single hyphens between them.`}
        </Text>
      ) : null}
      <AppTextInput
        accessibilityLabel={gt`Person name`}
        placeholder={gt`Person name`}
        maxLength={200}
        value={person}
        editable={!pending}
        autoCapitalize="words"
        onChangeText={onPerson}
      />
    </View>
  );
}

function CreateKey({
  state,
  action,
}: {
  readonly state: MobileSigningKeysState;
  readonly action: IdentityAction;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(state.keys.length === 0);
  const [person, setPerson] = useState("");
  const [github, setGithub] = useState("");
  const [biometric, setBiometric] = useState(false);
  const username = normalizeGitHubUsername(github);
  const duplicate = state.keys.some((key) => key.github.toLowerCase() === username.toLowerCase());
  const requireAuthentication = state.biometricAvailable && biometric;
  return (
    <SettingsSection title={open ? gt`New signing key` : undefined}>
      {open ? (
        <>
          <PersonFields
            person={person}
            github={github}
            onPerson={setPerson}
            onGitHub={setGithub}
            pending={action.pending}
          />
          <SettingsSwitchRow
            label={gt`Require biometrics`}
            value={requireAuthentication}
            disabled={!state.biometricAvailable || action.pending}
            subtitle={
              !state.biometricAvailable
                ? gt`Biometrics unavailable`
                : requireAuthentication
                  ? gt`You’ll be prompted on every send. Changing enrolled biometrics can invalidate this key.`
                  : undefined
            }
            onValueChange={setBiometric}
          />
          <ListActionRow
            label={gt`Create key`}
            description={
              duplicate ? gt`A key for this account is already on this device.` : undefined
            }
            disabled={
              action.pending || duplicate || !person.trim() || !isValidGitHubUsername(github)
            }
            onPress={() =>
              action.run(async () => {
                await mobileSigningKeys.createKey({
                  person: person.trim(),
                  github: username,
                  requireAuthentication,
                });
                setOpen(false);
                setPerson("");
                setGithub("");
                setBiometric(false);
              })
            }
          />
          {state.keys.length > 0 ? (
            <ListActionRow
              label={gt`Cancel`}
              disabled={action.pending}
              onPress={() => setOpen(false)}
            />
          ) : null}
        </>
      ) : (
        <ListActionRow icon="plus" label={gt`Create signing key`} onPress={() => setOpen(true)} />
      )}
    </SettingsSection>
  );
}

function DeviceKey({
  signingKey,
  hosts,
  action,
}: {
  readonly signingKey: MobileSigningKeyInfo;
  readonly hosts: readonly MobileRosterHost[];
  readonly action: IdentityAction;
}) {
  const gt = useGT();
  const m = useMessages();
  const [manage, setManage] = useState(false);
  const [publication, setPublication] = useState<boolean | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [includeOffline, setIncludeOffline] = useState<readonly EnvironmentId[]>([]);
  const { fingerprint, github, person, publicKey, replacedByFingerprint } = signingKey;
  const lookupHost = hosts.find((host) => host.status === "ready");
  const trusted = hosts.filter((host) => activeRosterPerson(host.snapshot, fingerprint));
  const offline = hosts.filter((host) => host.status === "offline");
  const targets = [
    ...trusted,
    ...offline.filter((host) => trusted.length && includeOffline.includes(host.environmentId)),
  ];
  const skipped = offline.filter((host) => !targets.includes(host)).map((host) => host.label);
  const rotationReason = trusted.some((host) => !host.canOperate)
    ? gt`You need permission to update every selected roster.`
    : !trusted.length && hasUnreadableConnectedRoster(hosts)
      ? gt`Connect to a trusted environment to rotate this key.`
      : undefined;
  const rotate = async () => {
    const results = await action.roster.rotateKey(
      fingerprint,
      targets.map((host) => host.environmentId),
    );
    const pending = results.flatMap((result) => {
      if (result.status !== "pending") return [];
      const label =
        hosts.find((host) => host.environmentId === result.environmentId)?.label ??
        result.environmentId;
      const reason = errorDisplayMessage(result.error, m) ?? gt`Try again`;
      return [gt`${{ label }}: ${{ reason }}`];
    });
    if (pending.length) Dialog.alert(gt`Key rotation pending`, pending.join("\n"));
  };
  const confirmRotate = () => {
    const message =
      targets.length > 0
        ? gt`Add the replacement before revoking the old key on ${{ names: targets.map((host) => host.label).join(", ") }}. The old secret is retired after the first confirmation. Publish the new key separately.`
        : gt`This permanently replaces the local secret. No connected environment trusts this key. You’ll need to enroll the new key separately.`;
    const offlineNotice = gt`Offline environments left out of this rotation (${{ names: skipped.join(", ") }}) will still trust the old key if it was enrolled there.`;
    Dialog.confirm({
      title: gt`Rotate the key for @${{ github }}?`,
      message: skipped.length ? [message, offlineNotice].join("\n\n") : message,
      confirmText: gt`Rotate key`,
      destructive: true,
      onConfirm: () => action.run(rotate),
    });
  };
  return (
    <SettingsSection title={`@${github}`}>
      <ListRowLayout
        label={person}
        detail={signingKey.requireAuthentication ? gt`Biometrics` : undefined}
        meta={<Fingerprint value={fingerprint} />}
      />
      <ListActionRow
        icon="doc.on.doc"
        label={copied ? gt`Public key copied` : gt`Copy public key`}
        disabled={action.pending}
        onPress={() =>
          action.run(async () => {
            if (!(await Clipboard.setStringAsync(publicKey)))
              throw new Error(gt`Could not copy the public key.`);
            setCopied(true);
          })
        }
      />
      <ListActionRow
        icon="arrow.up.right"
        label={gt`Add to GitHub`}
        onPress={() =>
          Dialog.confirm({
            title: gt`Add this key to @${{ github }}?`,
            message: gt`Check that GitHub is signed in as @${{ github }} before you paste the public key.`,
            confirmText: gt`Open GitHub`,
            onConfirm: () => action.run(() => Linking.openURL(GITHUB_NEW_GPG_KEY_URL)),
          })
        }
      />
      <ListActionRow
        icon="arrow.clockwise"
        label={lookupError ? gt`Retry GitHub check` : gt`Check GitHub`}
        detail={publication === null ? undefined : publication ? gt`Published` : gt`Not published`}
        description={
          lookupError ?? (!lookupHost ? gt`Connect to an environment to check GitHub.` : undefined)
        }
        disabled={!lookupHost || action.pending}
        onPress={() => {
          if (!lookupHost) return;
          action.run(async () => {
            try {
              setPublication(
                await action.roster.checkGitHubKey(lookupHost.environmentId, signingKey),
              );
              setLookupError(null);
            } catch (error) {
              setPublication(null);
              setLookupError(errorDisplayMessage(error, m) ?? gt`GitHub lookup failed.`);
            }
          });
        }}
      />
      {replacedByFingerprint ? (
        <>
          <ListRowLayout
            label={gt`Pending replacement`}
            meta={<Fingerprint value={replacedByFingerprint} />}
          />
          <ListActionRow
            icon="arrow.clockwise"
            label={gt`Retry rotation`}
            disabled={action.pending}
            onPress={() => action.run(rotate)}
          />
          <ListActionRow
            tone="danger"
            label={gt`Abandon rotation`}
            disabled={action.pending}
            onPress={() =>
              Dialog.confirm({
                title: gt`Abandon rotation for @${{ github }}?`,
                message: gt`This deletes the replacement secret and keeps the old key. Changes already recorded on other devices stay in place.`,
                confirmText: gt`Abandon rotation`,
                destructive: true,
                onConfirm: () => action.run(() => action.roster.abandonKeyRotation(fingerprint)),
              })
            }
          />
        </>
      ) : (
        <>
          <ListActionRow
            icon="ellipsis.circle"
            label={manage ? gt`Hide key actions` : gt`Manage key`}
            onPress={() => setManage(!manage)}
          />
          {manage ? (
            <>
              {trusted.length > 0
                ? offline.map(({ environmentId, label }) => (
                    <SettingsSwitchRow
                      key={environmentId}
                      label={gt`Save rotation for ${{ label }}`}
                      value={includeOffline.includes(environmentId)}
                      disabled={action.pending}
                      onValueChange={(enabled) =>
                        setIncludeOffline((selected) =>
                          enabled
                            ? [...selected, environmentId]
                            : selected.filter((id) => id !== environmentId),
                        )
                      }
                    />
                  ))
                : null}
              <ListActionRow
                icon="arrow.triangle.2.circlepath"
                label={gt`Rotate key`}
                disabled={action.pending || rotationReason !== undefined}
                description={rotationReason}
                onPress={confirmRotate}
              />
              <ListActionRow
                tone="danger"
                icon="trash"
                label={gt`Delete local key`}
                disabled={action.pending}
                onPress={() =>
                  Dialog.confirm({
                    title: gt`Delete the local key for @${{ github }}?`,
                    message: gt`This permanently deletes the private key from this device. You cannot recover it. Projects using it revert to the device default. If it was the default, the next available key takes its place. GitHub and environment trust stay unchanged.`,
                    confirmText: gt`Delete local key`,
                    destructive: true,
                    onConfirm: () =>
                      action.run(() => mobileSigningKeys.deleteLocalKey(fingerprint)),
                  })
                }
              />
            </>
          ) : null}
        </>
      )}
    </SettingsSection>
  );
}

function AddPerson({
  host,
  action,
  onAdd,
}: {
  readonly host: MobileRosterHost;
  readonly action: IdentityAction;
  readonly onAdd: (person: RosterPerson) => void;
}) {
  const gt = useGT();
  const [person, setPerson] = useState("");
  const [github, setGithub] = useState("");
  const [results, setResults] = useState<readonly MobilePublicKey[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const username = normalizeGitHubUsername(github);
  const selectedKey = results?.find((key) => key.fingerprint === selected);
  const existing = host.snapshot?.keys.find(
    (key) =>
      key.role === "person" &&
      !key.removedAt &&
      key.github.some((alias) => alias.toLowerCase() === username.toLowerCase()),
  );
  return (
    <>
      <PersonFields
        person={person}
        github={github}
        onPerson={setPerson}
        onGitHub={(value) => {
          setGithub(value);
          setPerson("");
          setResults(null);
          setSelected(null);
        }}
        pending={action.pending}
      />
      <ListActionRow
        label={gt`Find GitHub keys`}
        icon="globe"
        disabled={action.pending || !isValidGitHubUsername(username)}
        onPress={() =>
          action.run(async () => {
            setResults(null);
            setSelected(null);
            const found = await action.roster.fetchGitHubKeys(host.environmentId, username);
            setResults(found);
            if (existing && !person.trim()) setPerson(existing.person);
          })
        }
      />
      {results?.length === 0 ? (
        <ListRowLayout label={gt`No signing keys found for @${{ username }}`} />
      ) : null}
      {results?.map((key) => {
        const trusted = activeRosterPerson(host.snapshot, key.fingerprint);
        return (
          <ListChoiceRow
            key={key.fingerprint}
            label={
              trusted
                ? gt`Already trusted`
                : gt`Key from ${{ date: new Date(key.createdAt).toLocaleDateString() }}`
            }
            meta={<Fingerprint value={key.fingerprint} />}
            selected={key.fingerprint === selected}
            disabled={Boolean(trusted) || action.pending}
            onPress={() => setSelected(key.fingerprint)}
          />
        );
      })}
      {results?.length ? (
        <ListActionRow
          icon="person.badge.plus"
          label={gt`Add person`}
          disabled={
            action.pending ||
            !selectedKey ||
            !person.trim() ||
            Boolean(activeRosterPerson(host.snapshot, selected ?? ""))
          }
          onPress={() => {
            if (selectedKey)
              onAdd({
                person: person.trim(),
                github: [username],
                publicKey: selectedKey.publicKey,
                fingerprint: selectedKey.fingerprint,
              });
          }}
        />
      ) : null}
    </>
  );
}

function HostSection({
  host,
  state,
  action,
  target,
  history,
  anchors,
}: {
  readonly host: MobileRosterHost;
  readonly state: MobileSigningKeysState | null;
  readonly action: IdentityAction;
  readonly target: ScopedMobileSettingsTarget | undefined;
  readonly history: readonly SignedRosterEntry[];
  readonly anchors: readonly RosterPerson[];
}) {
  const gt = useGT();
  const writeSettings = useSettingsWriter();
  const [signerChoice, setSignerChoice] = useState<string | null>(null);
  const [panel, setPanel] = useState<"add" | "remove" | "recover" | null>(null);
  const { environmentId, label, snapshot, status, canOperate, canPin } = host;
  const local = state?.supported ? state.keys : [];
  const signers = trustedLocalKeys(snapshot, local);
  const trustedReplacement = hasTrustedReplacement(snapshot, local);
  const signer = signers.find((key) => key.fingerprint === signerChoice) ?? signers[0];
  const empty = snapshot?.log.length === 0;
  const pending =
    state?.pendingProofs.filter((proof) => proof.targetEnvironmentIds.includes(environmentId)) ??
    [];
  const reviewable = pending.filter((proof, index) => {
    const old = proof.rotationFingerprint;
    if (!old) return true;
    if (!state?.supported || local.some((key) => key.fingerprint === old)) return false;
    return pending.findIndex((item) => item.rotationFingerprint === old) === index;
  });
  const missing = missingSignedEntriesForRoster(snapshot, history);
  const statusLabel = {
    offline: gt`Offline`,
    unsupported: gt`Update this environment to use signed messages.`,
    denied: gt`No permission to read this roster.`,
    loading: gt`Loading roster…`,
    failed: gt`Could not load this roster.`,
    ready: "",
  }[status];

  const reviewSync = async (entries: readonly SignedRosterEntry[]) => {
    const changes: string[] = [];
    for (const entry of entries) {
      const publicKey = await inspectMobilePublicKey(entry.publicKey);
      if (!publicKey) throw new Error(gt`Could not read a public key in these changes.`);
      const name = entry.person;
      const change = entry.kind === "key-add" ? gt`Add ${{ name }}` : gt`Revoke ${{ name }}`;
      changes.push([change, formatFingerprintFull(publicKey.fingerprint)].join("\n"));
    }
    return confirmSignedChanges({
      title: gt`Sync changes to ${{ label }}?`,
      message: [gt`Compare these fingerprints before changing trust.`, ...changes].join("\n\n"),
      confirmText: gt`Sync changes`,
    });
  };

  const reviewPending = async (proof: PendingRosterProof) => {
    const { entry, rotationFingerprint } = proof;
    const name = entry.person;
    const target = rotationFingerprint
      ? pending.find(
          (item) =>
            item.rotationFingerprint === rotationFingerprint && item.entry.kind === "key-add",
        )?.entry
      : entry;
    const publicKey = target && (await inspectMobilePublicKey(target.publicKey));
    const fingerprint = publicKey
      ? formatFingerprintFull(publicKey.fingerprint)
      : gt`Unable to read the saved public key.`;
    const notice = gt`Discarding this retry leaves changes already recorded on ${{ label }} in place.`;
    const discard = await confirmSignedChanges({
      title: rotationFingerprint
        ? gt`Discard the saved rotation for ${{ name }} on ${{ label }}?`
        : entry.kind === "key-add"
          ? gt`Discard the addition of ${{ name }} on ${{ label }}?`
          : gt`Discard the revocation for ${{ name }} on ${{ label }}?`,
      message: rotationFingerprint
        ? [
            gt`The old secret has been retired. If you discard these signed changes, this device can’t retry the rotation on ${{ label }}.`,
            gt`Old key\n${{ oldKey: formatFingerprintFull(rotationFingerprint) }}`,
            gt`Replacement\n${{ fingerprint }}`,
            notice,
          ].join("\n\n")
        : [fingerprint, notice].join("\n\n"),
      confirmText: rotationFingerprint ? gt`Discard rotation` : gt`Discard change`,
      destructive: true,
    });
    if (discard) await action.roster.discardPendingProof(environmentId, proof);
  };

  const confirmPin = (key: RosterPerson, recovery: boolean) => {
    const fingerprint = formatFingerprintFull(key.fingerprint);
    const name = key.person;
    Dialog.confirm({
      title: recovery ? gt`Recover trust on ${{ label }}?` : gt`Pin the first key on ${{ label }}?`,
      message: recovery
        ? gt`Only use this if you’ve lost access to every trusted key. Pinning ${{ name }} creates a permanent recovery break. Previous entries stay intact.\n\n${{ fingerprint }}`
        : gt`Verify this fingerprint with ${{ name }}. This key will be able to add and revoke keys on ${{ label }}.\n\n${{ fingerprint }}`,
      confirmText: recovery ? gt`Record recovery break` : gt`Pin first key`,
      destructive: recovery,
      onConfirm: () =>
        action.run(async () => {
          if (recovery) await action.roster.recover(environmentId, key);
          else await action.roster.pinFirst(environmentId, key);
          setPanel(null);
        }),
    });
  };

  const confirmChange = (kind: "key-add" | "key-remove", key: RosterPerson) => {
    if (!signer) return;
    const fingerprint = formatFingerprintFull(key.fingerprint);
    const name = key.person;
    const account = signer.github;
    const remove = kind === "key-remove";
    const lastPerson =
      snapshot?.keys.filter((item) => item.role === "person" && !item.removedAt).length === 1;
    Dialog.confirm({
      title: remove ? gt`Revoke trust on ${{ label }}?` : gt`Trust ${{ name }} on ${{ label }}?`,
      message: remove
        ? lastPerson
          ? gt`Sign as @${{ account }} to revoke the last trusted person key. Adding a new key here will require recovery. The local secret and GitHub key stay intact.\n\n${{ fingerprint }}`
          : gt`Sign as @${{ account }} to revoke this key for ${{ name }}. The local secret and GitHub key stay intact.\n\n${{ fingerprint }}`
        : gt`Compare the full fingerprint with ${{ name }} before signing as @${{ account }}. This person can add and revoke keys.\n\n${{ fingerprint }}`,
      confirmText: remove ? gt`Revoke key` : gt`Sign and add`,
      destructive: remove,
      onConfirm: () =>
        action.run(async () => {
          await action.roster.changePerson(environmentId, kind, key, signer.fingerprint);
          setPanel(null);
        }),
    });
  };

  return (
    <SettingsSection title={label}>
      {target && target.environment.serverConfig.environment.capabilities.signedMessages ? (
        <SignedOnlyRow
          target={target}
          label={gt`Signed only`}
          pending={action.pending}
          onWrite={(value) =>
            action.run(() =>
              writeSettings([target], [{ environmentId, patch: { signedMessagesOnly: value } }]),
            )
          }
        />
      ) : null}
      {status === "failed" ? (
        <ListActionRow
          label={gt`Retry roster`}
          description={statusLabel}
          icon="arrow.clockwise"
          onPress={() => action.roster.refresh(environmentId)}
        />
      ) : status !== "ready" ? (
        <ListRowLayout label={statusLabel} />
      ) : null}
      {pending.length > 0 ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Retry signed changes`}
          detail={String(pending.length)}
          disabled={action.pending || !canOperate || status !== "ready"}
          onPress={() => action.run(() => action.roster.retryPending(environmentId))}
        />
      ) : null}
      {reviewable.map((proof) => (
        <ListActionRow
          key={proof.entry.armored}
          label={
            proof.rotationFingerprint
              ? gt`Review saved rotation for ${{ name: proof.entry.person }}`
              : proof.entry.kind === "key-add"
                ? gt`Review addition for ${{ name: proof.entry.person }}`
                : gt`Review revocation for ${{ name: proof.entry.person }}`
          }
          detail={new Date(proof.entry.createdAt).toLocaleString()}
          disabled={action.pending}
          onPress={() => action.run(() => reviewPending(proof))}
        />
      ))}
      {snapshot ? (
        <>
          {snapshot.hasRecoveryBreak ? (
            <ListRowLayout icon="exclamationmark.triangle" label={gt`Permanent recovery break`} />
          ) : null}
          {signers.length > 1 && signer && canOperate ? (
            <Picker
              label={gt`Sign changes with`}
              options={signers.map(keyOption)}
              value={signer.fingerprint}
              disabled={action.pending}
              onPick={setSignerChoice}
            />
          ) : null}
          {local.map((key) => {
            const active = activeRosterPerson(snapshot, key.fingerprint, key.github);
            const authorized = activeRosterPerson(snapshot, key.fingerprint);
            const detail = active
              ? gt`Trusted`
              : authorized
                ? gt`GitHub account not linked`
                : wasRevoked(snapshot, key.fingerprint)
                  ? gt`Revoked`
                  : gt`Not trusted`;
            const account = key.github;
            if (!active && empty && canPin) {
              return (
                <ListActionRow
                  key={key.fingerprint}
                  label={gt`Pin @${{ account }} first`}
                  detail={detail}
                  disabled={action.pending}
                  onPress={() => confirmPin(localPerson(key), false)}
                />
              );
            }
            if (!authorized && signer && canOperate) {
              return (
                <ListActionRow
                  key={key.fingerprint}
                  label={gt`Add @${{ account }}`}
                  detail={detail}
                  disabled={action.pending}
                  onPress={() => confirmChange("key-add", localPerson(key))}
                />
              );
            }
            return <ListRowLayout key={key.fingerprint} label={`@${account}`} detail={detail} />;
          })}
          {empty && canPin
            ? anchors.map((key) => (
                <ListActionRow
                  key={key.fingerprint}
                  label={gt`Pin ${{ name: key.person }} first`}
                  detail={formatFingerprintShort(key.fingerprint)}
                  disabled={action.pending}
                  onPress={() => confirmPin(key, false)}
                />
              ))
            : null}
          {empty && !canPin ? (
            <ListRowLayout label={gt`No permission to pin the first key.`} />
          ) : null}
          {missing.length > 0 ? (
            <ListActionRow
              label={gt`Sync signed changes`}
              detail={String(missing.length)}
              icon="arrow.triangle.2.circlepath"
              disabled={!canOperate || action.pending}
              onPress={() => action.run(() => action.roster.syncRoster(environmentId, reviewSync))}
            />
          ) : null}
          {!empty && !canOperate && (signer || missing.length > 0) ? (
            <ListRowLayout label={gt`No permission to change this roster.`} />
          ) : null}
          {signer && canOperate ? (
            <>
              <ListActionRow
                icon="person.badge.plus"
                label={panel === "add" ? gt`Cancel` : gt`Add person from GitHub`}
                disabled={action.pending}
                onPress={() => setPanel(panel === "add" ? null : "add")}
              />
              {panel === "add" ? (
                <AddPerson
                  host={host}
                  action={action}
                  onAdd={(key) => confirmChange("key-add", key)}
                />
              ) : null}
              <ListActionRow
                icon="person.fill.xmark"
                label={panel === "remove" ? gt`Cancel revocation` : gt`Revoke a key`}
                disabled={action.pending}
                onPress={() => setPanel(panel === "remove" ? null : "remove")}
              />
              {panel === "remove"
                ? snapshot.keys
                    .filter((item) => item.role === "person" && !item.removedAt)
                    .map((key) => (
                      <ListActionRow
                        key={key.fingerprint}
                        label={key.person}
                        meta={<Fingerprint value={key.fingerprint} />}
                        tone="danger"
                        disabled={
                          action.pending ||
                          local.some(
                            (item) =>
                              item.fingerprint === key.fingerprint &&
                              Boolean(item.replacedByFingerprint),
                          )
                        }
                        onPress={() => confirmChange("key-remove", key)}
                      />
                    ))
                : null}
            </>
          ) : null}
          {trustedReplacement ? (
            <ListRowLayout label={gt`Retry rotation to use the trusted replacement key.`} />
          ) : !empty && !signer && local.length > 0 ? (
            <>
              <ListRowLayout label={gt`Ask a trusted device to add your key.`} />
              {canPin ? (
                <ListActionRow
                  label={panel === "recover" ? gt`Cancel recovery` : gt`Recover lost access`}
                  tone="danger"
                  disabled={action.pending}
                  onPress={() => setPanel(panel === "recover" ? null : "recover")}
                />
              ) : null}
              {canPin && panel === "recover"
                ? local.map((key) => (
                    <ListActionRow
                      key={key.fingerprint}
                      label={gt`Recover with @${{ account: key.github }}`}
                      meta={<Fingerprint value={key.fingerprint} />}
                      disabled={action.pending}
                      onPress={() => confirmPin(localPerson(key), true)}
                    />
                  ))
                : null}
            </>
          ) : null}
        </>
      ) : null}
    </SettingsSection>
  );
}

export function SettingsIdentityRouteScreen({
  unsignedMessagesSlot,
}: { readonly unsignedMessagesSlot?: ReactNode } = {}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const load = useMobileSigningKeysLoadState();
  const state = load.state;
  const hosts = useAtomValue(mobileRosterHostsAtom);
  const { availableTargets } = useSettingsEnvironmentFilter();
  const targets = resolveMobileSettingsTargets(availableTargets, null);
  const action = useIdentityAction();
  const history = collectAllSignedEntries(hosts.map((host) => host.snapshot));
  const { people, removed } = aggregateRosterPeople({
    machineRosters: hosts,
    ownFingerprints: new Set(state?.keys.map((key) => key.fingerprint)),
  });
  return (
    <SettingsScreen title={gt`Identity`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {load.status === "loading" ? (
          <SettingsSection>
            <ListRowLayout label={gt`Loading signing keys…`} />
          </SettingsSection>
        ) : load.status === "error" || !state?.supported ? (
          <SettingsSection>
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Retry key storage`}
              description={gt`Signing keys are unavailable. Unlock your device and try again.`}
              onPress={refreshMobileSigningKeysState}
            />
          </SettingsSection>
        ) : (
          <>
            {state.keys.length > 0 ? (
              <KeyChoices
                state={state}
                hosts={hosts}
                action={action}
                selected={selectedProject}
                onSelect={setSelectedProject}
              />
            ) : null}
            {state.keys.map((key) => (
              <DeviceKey key={key.fingerprint} signingKey={key} hosts={hosts} action={action} />
            ))}
            <CreateKey state={state} action={action} />
          </>
        )}
        {hosts.map((host) => (
          <HostSection
            key={host.environmentId}
            host={host}
            state={state}
            action={action}
            history={history}
            anchors={people}
            target={targets.find(
              (target) => target.environment.environmentId === host.environmentId,
            )}
          />
        ))}
        {people.length ? (
          <SettingsSection title={gt`People`}>
            {people.map((person) => (
              <ListRowLayout
                key={person.fingerprint}
                label={person.person}
                description={person.github.map((handle) => `@${handle}`).join(", ")}
                meta={
                  <>
                    <Fingerprint value={person.fingerprint} />
                    <Text textRole="footnote" className="text-foreground-muted">
                      {hosts
                        .filter((host) => person.environmentIds.includes(host.environmentId))
                        .map((host) => host.label)
                        .join(", ")}
                    </Text>
                  </>
                }
              />
            ))}
          </SettingsSection>
        ) : null}
        {removed.length ? (
          <SettingsSection title={gt`Revoked keys`}>
            {removed.map((key) => (
              <ListRowLayout
                key={key.fingerprint}
                label={key.person}
                detail={new Date(key.removedAt).toLocaleDateString()}
                description={key.environmentLabels.join(", ")}
                meta={<Fingerprint value={key.fingerprint} />}
              />
            ))}
          </SettingsSection>
        ) : null}
        {unsignedMessagesSlot === undefined
          ? hosts.map((host) => (
              <UnsignedMessagesSection
                key={host.environmentId}
                environmentId={host.environmentId}
                hostLabel={hosts.length > 1 ? host.label : undefined}
              />
            ))
          : unsignedMessagesSlot}
      </ScrollView>
    </SettingsScreen>
  );
}
