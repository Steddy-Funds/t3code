import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  IsoDateTime,
  resolveEnvironmentMachineKind,
  Signer,
  type DesktopIdentityBridge,
  type DesktopSigningKeyInfo,
  type DesktopSigningKeysState,
  type EnvironmentId,
  type GitHubGpgKey,
  type IdentityRosterSnapshot,
  type ProjectId,
  type PinnedRosterEntry,
  type SignedRosterEntry,
  type SignedStatement,
  type UnsignedMessageSummary,
  type UnsignedMessagesPage,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  InfoIcon,
  KeyRoundIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
  UserRoundIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useCopyToClipboard, writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { readThreadShell, useProjects } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import {
  identityEnvironment,
  loadUnsignedPage,
  identityRostersAtom,
  identityUnsignedMessagesAtom,
  readRosterSnapshotResult,
  readUnsignedMessagesResult,
} from "../../state/identity";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayHeading } from "../../timestampFormat";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { GitHubIcon } from "../Icons";
import { Alert, AlertAction, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  AddKeyDialog,
  AddPersonDialog,
  PinKeysDialog,
  RemoveKeyDialog,
  RemovePersonDialog,
  ReplaceKeyDialog,
  type AddPersonFollowUp,
  type PinMachineCandidate,
} from "./IdentityDialogs";
import {
  GITHUB_KEYS_URL,
  GITHUB_NEW_GPG_KEY_URL,
  activeRosterKeys,
  removeSigningKey,
  addSigningKey,
  savedRemovals,
  pendingLocalPin,
  confirmationKey,
  savePersonChange,
  type RosterPerson,
  signerForRoster,
  trustsKey,
  aggregateRosterPeople,
  classifyMachinePinState,
  classifyPinErrorCode,
  classifySignedOnlyLock,
  collectAllSignedEntries,
  formatFingerprintFull,
  formatFingerprintShort,
  isLostKeyState,
  isValidGitHubUsername,
  missingSignedEntriesForRoster,
  normalizeFingerprint,
  normalizeGitHubUsername,
  personInitial,
  sortUnsignedMessagesNewestFirst,
  type AggregatedRosterPerson,
  type MachinePinState,
  type SignedOnlyLockReason,
} from "./IdentitySettings.logic";
import { IdentityUnsignedMessagesView } from "./IdentityUnsignedMessagesSection";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import {
  SettingsInertControl,
  SettingsPageContainer,
  SettingsSection,
  useSettingsSearchTargetId,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const UNSUPPORTED_KEYS_STATE: DesktopSigningKeysState = {
  supported: false,
  keys: [],
  defaultFingerprint: null,
  projectKeyOverrides: {},
};

type GitHubPublishStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "waiting" }
  | { readonly kind: "published" }
  | { readonly kind: "missing" }
  | { readonly kind: "unreachable" };

function readDesktopIdentityBridge(): DesktopIdentityBridge | null {
  if (typeof window === "undefined") return null;
  return window.desktopBridge?.identity ?? null;
}

async function safeBridgeCall<T>(
  work: () => Promise<T>,
): Promise<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function FingerprintWithHover({ fingerprint }: { readonly fingerprint: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const full = formatFingerprintFull(fingerprint);
  const short = formatFingerprintShort(fingerprint);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="inline-flex items-center gap-1 font-mono text-xs text-muted-foreground hover:text-foreground"
            aria-label={
              isCopied ? gt`Copied fingerprint` : gt`Copy fingerprint ${{ fingerprint: short }}`
            }
            onClick={() => copyToClipboard(full, undefined)}
          >
            <span>{short}</span>
            {isCopied ? <CheckIcon className="size-3" /> : null}
          </button>
        }
      />
      <TooltipPopup side="top" variant="code">
        {isCopied ? <T>Copied</T> : full}
      </TooltipPopup>
    </Tooltip>
  );
}

function signedOnlyReasonLabel(
  reason: SignedOnlyLockReason,
  gt: ReturnType<typeof useGT>,
): string | undefined {
  if (reason === null) return undefined;
  switch (reason.kind) {
    case "unavailable":
      return gt`Keys unavailable`;
    case "loading":
      return gt`Loading`;
    case "managed":
      return gt`Managed by ${{ organization: reason.organization }}.`;
    case "offline":
      return gt`Offline`;
    case "too_old":
      return gt`Update T3 Code`;
    case "no_permission":
      return gt`No permission to change settings`;
    case "roster_empty":
      return gt`Pin a key here first`;
  }
}

export function SignedOnlySwitch({
  machine,
  checked,
  lock,
  onChange,
}: {
  readonly machine: string;
  readonly checked: boolean;
  readonly lock: SignedOnlyLockReason;
  readonly onChange: (checked: boolean) => void;
}) {
  const gt = useGT();
  const reason = signedOnlyReasonLabel(lock, gt);
  const [showTouchReason, setShowTouchReason] = useState(false);
  const control = (
    <Switch
      size="sm"
      checked={lock?.kind !== "roster_empty" && checked}
      disabled={lock !== null}
      aria-label={gt`Signed only on ${{ machine }}`}
      onCheckedChange={(next) => onChange(next)}
    />
  );
  if (lock?.kind === "roster_empty" && reason !== undefined) {
    return (
      <Tooltip
        open={showTouchReason}
        onOpenChange={(open) => {
          if (!open) setShowTouchReason(false);
        }}
      >
        <TooltipTrigger
          render={
            <div
              onPointerUp={(event) => {
                if (event.pointerType === "touch") setShowTouchReason((open) => !open);
              }}
            />
          }
        >
          <SettingsInertControl reason={reason}>{control}</SettingsInertControl>
        </TooltipTrigger>
        <TooltipPopup side="top">{reason}</TooltipPopup>
      </Tooltip>
    );
  }
  return (
    <>
      {reason !== undefined && lock?.kind !== "offline" && lock?.kind !== "too_old" ? (
        <span className="text-xs text-muted-foreground">{reason}</span>
      ) : null}
      {control}
    </>
  );
}

export function MissingPersonMachines({
  person,
  writable,
  pending,
  onAdd,
}: {
  readonly person: AggregatedRosterPerson;
  readonly writable: ReadonlySet<EnvironmentId>;
  readonly pending: boolean;
  readonly onAdd: (environmentId: EnvironmentId, signingFingerprint: string) => void;
}) {
  const gt = useGT();
  return person.missing.map(({ environmentId, label, signingFingerprint }) => (
    <div key={environmentId} className="flex min-w-0 items-center gap-2">
      <span className="break-words text-xs text-muted-foreground">{gt`Not on ${{ machine: label }}`}</span>
      {signingFingerprint !== undefined && writable.has(environmentId) ? (
        <Button
          size="xs"
          variant="outline"
          disabled={pending}
          aria-label={gt`Add ${{ person: person.person }} to ${{ machine: label }}`}
          onClick={() => onAdd(environmentId, signingFingerprint)}
        >
          <PlusIcon aria-hidden />
          <T>Add</T>
        </Button>
      ) : null}
    </div>
  ));
}

export function IdentitySettings() {
  const sources = useIdentitySources();
  return <IdentitySettingsView {...sources} />;
}

function useIdentitySources() {
  const { environments } = useEnvironments();
  const projects = useProjects();

  const accessWritableIds = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const settingsWritableIds = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const operateWritableIds = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);

  const capableConnectedEnvironments = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.signedMessages === true,
  );
  const capableIdsKey = environmentIdsKey(
    capableConnectedEnvironments.map((environment) => environment.environmentId),
  );

  const rosterResults = useAtomValue(identityRostersAtom(capableIdsKey));

  return {
    environments,
    projects,
    accessWritableIds,
    settingsWritableIds,
    operateWritableIds,
    capableConnectedEnvironments,
    rosterResults,
  };
}

export function RemovalStatus({
  fingerprint,
  removed,
  unknown,
  error,
  retry,
}: {
  readonly fingerprint: string;
  readonly removed: boolean;
  readonly unknown: boolean;
  readonly error: string | null;
  readonly retry: (() => void) | undefined;
}) {
  const gt = useGT();
  const key = formatFingerprintShort(fingerprint);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>
        {removed
          ? gt`Removed ${{ key }}`
          : unknown
            ? gt`Removal not confirmed for ${{ key }}`
            : gt`Still trusts ${{ key }}`}
      </span>
      {!removed && error ? <span>{error}</span> : null}
      {!removed && retry ? (
        <Button size="xs" variant="outline" onClick={retry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}

export function IdentitySettingsView({
  environments,
  projects,
  accessWritableIds,
  settingsWritableIds,
  operateWritableIds,
  capableConnectedEnvironments,
  rosterResults,
}: ReturnType<typeof useIdentitySources>) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const searchTargetId = useSettingsSearchTargetId();
  const pinFirstCmd = useAtomCommand(identityEnvironment.pinFirst, { reportFailure: false });
  const appendRosterEntryCmd = useAtomCommand(identityEnvironment.appendRosterEntry, {
    reportFailure: false,
  });
  const syncRosterCmd = useAtomCommand(identityEnvironment.syncRoster, { reportFailure: false });
  const fetchGitHubKeysCmd = useAtomCommand(identityEnvironment.fetchGitHubKeys, {
    reportFailure: false,
  });
  const checkGitHubKeyCmd = useAtomCommand(identityEnvironment.checkGitHubKey, {
    reportFailure: false,
  });
  const getConfirmPayloadCmd = useAtomCommand(identityEnvironment.getConfirmPayload, {
    reportFailure: false,
  });
  const confirmMessageCmd = useAtomCommand(identityEnvironment.confirmMessage, {
    reportFailure: false,
  });
  const updateServerSettingsCmd = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const [keysState, setKeysState] = useState<DesktopSigningKeysState>(UNSUPPORTED_KEYS_STATE);
  const [keysLoaded, setKeysLoaded] = useState(() => readDesktopIdentityBridge() === null);

  const [setupGitHub, setSetupGitHub] = useState("");
  const [setupPerson, setSetupPerson] = useState("");
  const [setupError, setSetupError] = useState<string | null>(null);
  const [creatingSetupKey, setCreatingSetupKey] = useState(false);

  const [gitHubStatusByFp, setGitHubStatusByFp] = useState<
    Readonly<Record<string, GitHubPublishStatus>>
  >({});

  const [pinDialogState, setPinDialogState] = useState<{
    readonly open: boolean;
    readonly initialIds: ReadonlyArray<EnvironmentId>;
    readonly recovery: boolean;
  }>({ open: false, initialIds: [], recovery: false });
  const [refusedPin, setLocalPinRetry] = useState<PinnedRosterEntry | null>(null);
  const [pinSubmitting, setPinSubmitting] = useState(false);
  const [pinErrorByEnv, setPinErrorByEnv] = useState<Readonly<Record<string, string>>>({});
  const [recentlyPinnedEnvIds, setRecentlyPinnedEnvIds] = useState<ReadonlySet<EnvironmentId>>(
    new Set(),
  );
  const [syncingEnvId, setSyncingEnvId] = useState<EnvironmentId | null>(null);

  const [addKeyDialogOpen, setAddKeyDialogOpen] = useState(false);
  const [removeError, setRemoveError] = useState<
    { readonly cancelled: true } | { readonly message: string } | null
  >(null);
  const [replaceError, setReplaceError] = useState<
    { readonly cancelled: true } | { readonly message: string } | null
  >(null);
  const [localRoster, setLocalRoster] = useState<IdentityRosterSnapshot | null>(null);
  const removals = localRoster ? savedRemovals(localRoster) : [];
  const [deliveryErrors, setDeliveryErrors] = useState<Record<string, string>>({});
  const [keyActionPending, setKeyActionPending] = useState(false);
  const [removingKey, setRemovingKey] = useState<DesktopSigningKeyInfo | null>(null);
  const [replacingKey, setReplacingKey] = useState<DesktopSigningKeyInfo | null>(null);

  const [addPersonOpen, setAddPersonOpen] = useState(false);
  const [removingPerson, setRemovingPerson] = useState<AggregatedRosterPerson | null>(null);
  const [personActionPending, setPersonActionPending] = useState(false);
  const [peopleSearch, setPeopleSearch] = useState("");
  const [removedOpen, setRemovedOpen] = useState(false);

  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [prevSearchTargetId, setPrevSearchTargetId] = useState(searchTargetId);
  const [subview, setSubview] = useState<"main" | "unsigned">(() =>
    searchTargetId === "identity-unsigned-messages" ? "unsigned" : "main",
  );
  if (searchTargetId !== prevSearchTargetId) {
    setPrevSearchTargetId(searchTargetId);
    if (searchTargetId === "identity-unsigned-messages") {
      setSubview("unsigned");
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads initial signing key state from the Electron desktop bridge
  useEffect(() => {
    let active = true;
    const bridge = readDesktopIdentityBridge();
    if (bridge === null) {
      return;
    }
    void safeBridgeCall(() => bridge.getLocalRoster()).then((result) => {
      if (active && result.ok) setLocalRoster(result.value);
    });
    void safeBridgeCall(() => bridge.getKeysState()).then((result) => {
      if (!active) return;
      if (result.ok) {
        setKeysState(result.value);
      } else {
        setKeysState(UNSUPPORTED_KEYS_STATE);
      }
      setKeysLoaded(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const primaryGitHubCheckEnvId = capableConnectedEnvironments[0]?.environmentId ?? null;

  const unpublished = keysState.keys
    .filter((key) => !gitHubStatusByFp[normalizeFingerprint(key.fingerprint)])
    .map((key) => `${key.github}:${normalizeFingerprint(key.fingerprint)}`)
    .join(",");
  const waitingKeys = keysState.keys.filter(
    (key) => gitHubStatusByFp[normalizeFingerprint(key.fingerprint)]?.kind === "waiting",
  );
  const waitingFingerprintList = waitingKeys
    .map((key) => `${key.github}:${normalizeFingerprint(key.fingerprint)}`)
    .join(",");

  const pollGitHubKey = useEffectEvent(checkGitHubKeyCmd);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore publication from GitHub when the page opens
  useEffect(() => {
    if (!primaryGitHubCheckEnvId || !unpublished) return;
    let active = true;
    for (const item of unpublished.split(",")) {
      const [username, fingerprint] = item.split(":");
      if (!username || !fingerprint) continue;
      void pollGitHubKey({
        environmentId: primaryGitHubCheckEnvId,
        input: { username, fingerprint },
      }).then((result) => {
        if (!active) return;
        const kind = result._tag === "Success" && result.value.published ? "published" : "idle";
        setGitHubStatusByFp((current) =>
          current[fingerprint] ? current : { ...current, [fingerprint]: { kind } },
        );
      });
    }
    return () => {
      active = false;
    };
  }, [unpublished, primaryGitHubCheckEnvId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub publication while waiting for a newly pasted signing key
  useEffect(() => {
    if (primaryGitHubCheckEnvId === null || waitingFingerprintList === "") return;
    let active = true;
    const checkAll = async () => {
      const pairs = waitingFingerprintList.split(",").filter(Boolean);
      for (const pair of pairs) {
        const separator = pair.indexOf(":");
        if (separator <= 0) continue;
        const username = pair.slice(0, separator);
        const fp = pair.slice(separator + 1);
        const result = await pollGitHubKey({
          environmentId: primaryGitHubCheckEnvId,
          input: { username, fingerprint: fp },
        });
        if (!active) return;
        if (result._tag === "Success" && result.value.published) {
          setGitHubStatusByFp((current) => ({ ...current, [fp]: { kind: "published" } }));
        } else if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          setGitHubStatusByFp((current) => ({ ...current, [fp]: { kind: "unreachable" } }));
        }
      }
    };
    const timer = window.setInterval(() => {
      void checkAll();
    }, 5_000);
    void checkAll();
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [primaryGitHubCheckEnvId, waitingFingerprintList]);

  const canManageKeysLocally = keysState.supported;
  const localKeys = keysState.keys;
  const localKeyFingerprints = new Set(
    localKeys.map((key) => normalizeFingerprint(key.fingerprint)),
  );
  const defaultKey =
    localKeys.find(
      (key) =>
        keysState.defaultFingerprint !== null &&
        normalizeFingerprint(key.fingerprint) ===
          normalizeFingerprint(keysState.defaultFingerprint),
    ) ??
    localKeys.find((key) => key.isDefault) ??
    localKeys[0] ??
    null;

  const rosterByEnvironmentId = new Map<
    EnvironmentId,
    { readonly snapshot: IdentityRosterSnapshot | null; readonly isPending: boolean }
  >();
  capableConnectedEnvironments.forEach((environment, index) => {
    const parsed = readRosterSnapshotResult(rosterResults[index]);
    rosterByEnvironmentId.set(environment.environmentId, {
      snapshot: parsed.snapshot,
      isPending: parsed.isPending,
    });
  });

  const allRosters = [...rosterByEnvironmentId.values()].map((entry) => entry.snapshot);
  const allSignedEntries = collectAllSignedEntries(allRosters);

  const machineRows: ReadonlyArray<{
    readonly environment: EnvironmentPresentation;
    readonly roster: IdentityRosterSnapshot | null;
    readonly pinState: MachinePinState;
    readonly signedOnlyLock: SignedOnlyLockReason;
    readonly signedMessagesOnly: boolean;
    readonly canOperate: boolean;
  }> = environments.map((environment) => {
    const connected = environment.connection.phase === "connected";
    const supportsSignedMessages =
      environment.serverConfig?.environment.capabilities.signedMessages === true;
    const rosterEntry = rosterByEnvironmentId.get(environment.environmentId);
    const roster = rosterEntry?.snapshot ?? null;
    const rosterLoading = rosterEntry?.isPending ?? false;
    const canPin = accessWritableIds.has(environment.environmentId);
    const canWriteSettings = settingsWritableIds.has(environment.environmentId);
    const canOperate = operateWritableIds.has(environment.environmentId);
    const signedMessagesOnly = environment.serverConfig?.settings.signedMessagesOnly === true;
    const managedPolicy = environment.serverConfig?.managedPolicy;

    const pinState = classifyMachinePinState({
      environmentId: environment.environmentId,
      label: environment.label,
      connected,
      supportsSignedMessages,
      canPin,
      canWriteSettings,
      signedMessagesOnly,
      managedPolicy,
      roster,
      rosterLoading,
      localKeyFingerprints,
      allSignedEntries,
      pinError: pinErrorByEnv[environment.environmentId] ?? null,
    });

    const signedOnlyLock = classifySignedOnlyLock({
      connected,
      supportsSignedMessages,
      canWriteSettings,
      managedPolicy,
      roster,
      rosterLoading,
    });

    return {
      environment,
      roster,
      pinState,
      signedOnlyLock,
      signedMessagesOnly,
      canOperate,
    };
  });

  const unknownRoster = machineRows.some(
    (row) => row.roster === null && row.pinState.kind !== "too_old",
  );
  const anyPinned = allRosters.some((roster) => activeRosterKeys(roster).length > 0);
  const localPinRetry = refusedPin ?? pendingLocalPin(localRoster, allRosters, localKeys);
  const refreshLocalRoster = async (bridge: DesktopIdentityBridge) => {
    const local = await safeBridgeCall(() => bridge.getLocalRoster());
    if (local.ok) setLocalRoster(local.value);
  };
  const lostKey =
    !unknownRoster &&
    isLostKeyState({
      canManageKeysLocally,
      localKeys,
      rosters: allRosters,
    });

  const aggregated = aggregateRosterPeople({
    machineRosters: machineRows.map((row) => ({
      environmentId: row.environment.environmentId,
      label: row.environment.label,
      snapshot: row.roster,
    })),
    ownFingerprints: localKeyFingerprints,
  });

  const eligibleUnpinnedMachineIds = machineRows
    .filter(
      (row) =>
        row.pinState.kind === "not_pinned" ||
        (row.pinState.kind === "error" && row.pinState.retryable),
    )
    .map((row) => row.environment.environmentId);

  const pinnedCapableMachineIds = machineRows
    .filter(
      (row) =>
        row.environment.connection.phase === "connected" &&
        row.environment.serverConfig?.environment.capabilities.signedMessages === true &&
        signerForRoster(row.roster, localKeys) !== undefined &&
        row.canOperate,
    )
    .map((row) => row.environment.environmentId);

  const unsignedResults = useAtomValue(
    identityUnsignedMessagesAtom(
      subview === "unsigned"
        ? environmentIdsKey(capableConnectedEnvironments.map((env) => env.environmentId))
        : "",
    ),
  );
  const [olderPages, setOlderPages] = useState<ReadonlyMap<EnvironmentId, UnsignedMessagesPage>>(
    new Map(),
  );
  const [loadingMore, setLoadingMore] = useState(false);
  const loadPage = useAtomCommand(loadUnsignedPage);
  const pages = unsignedResults.map((result, index) => {
    const current = readUnsignedMessagesResult(result);
    const id = capableConnectedEnvironments[index]!.environmentId;
    const older = olderPages.get(id);
    return {
      id,
      ...current,
      items: [...(current.page?.items ?? []), ...(older?.items ?? [])],
      cursor: older ? older.nextCursor : current.page?.nextCursor,
    };
  });
  const loadMore = async () => {
    setLoadingMore(true);
    for (const { id, cursor } of pages) {
      if (!cursor) continue;
      const result = await loadPage({ environmentId: id, input: { cursor } });
      if (result._tag === "Success")
        setOlderPages((current) =>
          new Map(current).set(id, {
            items: [...(current.get(id)?.items ?? []), ...result.value.items],
            nextCursor: result.value.nextCursor,
          }),
        );
    }
    setLoadingMore(false);
  };

  const refreshDesktopKeys = async () => {
    const bridge = readDesktopIdentityBridge();
    if (bridge === null) return;
    const result = await safeBridgeCall(() => bridge.getKeysState());
    if (result.ok) {
      setKeysState(result.value);
    }
  };

  const handleCopyAndOpenGitHub = async (key: DesktopSigningKeyInfo) => {
    const fp = normalizeFingerprint(key.fingerprint);
    const copied = await safeBridgeCall(() => writeTextToClipboard(key.publicKey));
    if (!copied.ok || !copied.value) {
      toastManager.add({
        type: "error",
        title: gt`Could not copy public key`,
        ...(!copied.ok ? { description: copied.message } : {}),
      });
      return;
    }
    const opened = await safeBridgeCall(() =>
      ensureLocalApi().shell.openExternal(GITHUB_NEW_GPG_KEY_URL),
    );
    if (!opened.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not open GitHub`,
        description: opened.message,
      });
      return;
    }
    setGitHubStatusByFp((current) => ({ ...current, [fp]: { kind: "waiting" } }));
  };

  const handleCheckGitHubKeyNow = async (key: DesktopSigningKeyInfo) => {
    if (primaryGitHubCheckEnvId === null) return;
    const fp = normalizeFingerprint(key.fingerprint);
    const result = await checkGitHubKeyCmd({
      environmentId: primaryGitHubCheckEnvId,
      input: { username: key.github, fingerprint: fp },
    });
    if (result._tag === "Success") {
      setGitHubStatusByFp((current) => ({
        ...current,
        [fp]: result.value.published ? { kind: "published" } : { kind: "missing" },
      }));
    } else if (!isAtomCommandInterrupted(result)) {
      setGitHubStatusByFp((current) => ({
        ...current,
        [fp]: { kind: "unreachable" },
      }));
    }
  };

  const handleCreateSetupKey = async () => {
    const bridge = readDesktopIdentityBridge();
    if (bridge === null) return;
    const cleanGitHub = normalizeGitHubUsername(setupGitHub);
    if (!isValidGitHubUsername(cleanGitHub)) {
      setSetupError(gt`Enter a GitHub username`);
      return;
    }
    setSetupError(null);
    setCreatingSetupKey(true);
    const created = await safeBridgeCall(() =>
      bridge.createKey({
        person: setupPerson.trim() || cleanGitHub,
        github: cleanGitHub,
        setAsDefault: true,
      }),
    );
    setCreatingSetupKey(false);
    if (!created.ok) {
      setSetupError(created.message);
      return;
    }
    setSetupGitHub("");
    setSetupPerson("");
    await refreshDesktopKeys();
    await handleCopyAndOpenGitHub(created.value);
  };

  const recordDelivery = (id: EnvironmentId, fingerprint: string, message: string) => {
    setDeliveryErrors((current) => ({ ...current, [`${id}:${fingerprint}`]: message }));
  };

  const deliverEntry = async (
    environmentId: EnvironmentId,
    entry: SignedRosterEntry,
    fingerprint: string,
  ) => {
    const result = await appendRosterEntryCmd({ environmentId, input: { entry } });
    const failure = gt`Could not update keys on this machine`;
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      const message = error instanceof Error && error.message ? error.message : failure;
      recordDelivery(environmentId, fingerprint, message);
      return message;
    } else {
      const accepted = trustsKey(result.value, fingerprint) === (entry.kind === "key-add");
      recordDelivery(environmentId, fingerprint, accepted ? "" : failure);
      return accepted ? null : failure;
    }
  };

  const addKeyToMachines = async (key: DesktopSigningKeyInfo, targets: typeof machineRows) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge) return;
    const bySigner = new Map<string, EnvironmentId[]>();
    for (const row of targets) {
      const signer = signerForRoster(row.roster, localKeys);
      if (!signer || !row.canOperate || trustsKey(row.roster, key.fingerprint)) continue;
      const group = bySigner.get(signer.fingerprint) ?? [];
      group.push(row.environment.environmentId);
      bySigner.set(signer.fingerprint, group);
    }
    for (const [fingerprint, ids] of bySigner) {
      const result = await safeBridgeCall(() =>
        addSigningKey(
          bridge,
          key,
          fingerprint,
          async (entry) => {
            for (const id of ids) await deliverEntry(id, entry, key.fingerprint);
          },
          gt`Could not update keys on this machine`,
          targets.find((row) => row.environment.environmentId === ids[0])?.roster ?? null,
        ),
      );
      if (!result.ok) for (const id of ids) recordDelivery(id, key.fingerprint, result.message);
      else await refreshLocalRoster(bridge);
    }
  };

  const handleCreateAdditionalKey = async (input: {
    readonly person: string;
    readonly github: string;
  }) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge) return;
    setKeyActionPending(true);
    const created = await safeBridgeCall(() =>
      bridge.createKey({ ...input, setAsDefault: localKeys.length === 0 }),
    );
    if (created.ok) {
      setAddKeyDialogOpen(false);
      await refreshDesktopKeys();
      await handleCopyAndOpenGitHub(created.value);
      await addKeyToMachines(created.value, machineRows);
    } else {
      toastManager.add({
        type: "error",
        title: gt`Could not create signing key`,
        description: created.message,
      });
    }
    setKeyActionPending(false);
  };

  const handleRemoveKey = async (key: DesktopSigningKeyInfo) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge) return;
    setKeyActionPending(true);
    setRemoveError(null);
    const targets = machineRows.filter(
      (row) =>
        row.pinState.kind !== "too_old" &&
        (row.roster === null || trustsKey(row.roster, key.fingerprint)),
    );
    const deleted = await safeBridgeCall(() =>
      removeSigningKey(
        bridge,
        key,
        targets.map((row) => row.roster),
        async (entry) => {
          await refreshLocalRoster(bridge);
          for (const row of targets) {
            if (
              row.canOperate &&
              row.environment.connection.phase === "connected" &&
              row.environment.serverConfig?.environment.capabilities.signedMessages
            ) {
              await deliverEntry(row.environment.environmentId, entry, entry.signedBy);
            }
          }
        },
        gt`Could not save the signed removal on this Mac`,
      ),
    );
    setKeyActionPending(false);
    if (!deleted.ok) {
      setRemoveError(
        /touch id.*(?:cancel|denied)/iu.test(deleted.message)
          ? { cancelled: true }
          : { message: deleted.message || gt`Could not remove key` },
      );
      return;
    }
    setRemovingKey(null);
    setLocalPinRetry((current) =>
      current &&
      current.publicKey.trim().replaceAll("\r", "") === key.publicKey.trim().replaceAll("\r", "")
        ? null
        : current,
    );
    setKeysState(deleted.value);
  };

  const handleReplaceKey = async (key: DesktopSigningKeyInfo) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge) return;
    setKeyActionPending(true);
    setReplaceError(null);
    const replaced = await safeBridgeCall(() => bridge.replaceKey(key.fingerprint));
    setKeyActionPending(false);
    if (!replaced.ok) {
      setReplaceError(
        /touch id.*(?:cancel|denied)/iu.test(replaced.message)
          ? { cancelled: true }
          : { message: replaced.message || gt`Could not replace key` },
      );
      await refreshDesktopKeys();
      return;
    }
    setReplacingKey(null);
    setReplaceError(null);
    setLocalPinRetry((current) =>
      current &&
      current.publicKey.trim().replaceAll("\r", "") === key.publicKey.trim().replaceAll("\r", "")
        ? null
        : current,
    );
    setKeysState(replaced.value);
    await refreshLocalRoster(bridge);
  };

  const handleSetDefaultKey = async (fingerprint: string) => {
    const bridge = readDesktopIdentityBridge();
    if (bridge === null) return;
    const updated = await safeBridgeCall(() => bridge.setDefaultKey(fingerprint));
    if (updated.ok) {
      setKeysState(updated.value);
    }
  };

  const handleSetProjectKey = async (projectId: ProjectId, fingerprint: string | null) => {
    const bridge = readDesktopIdentityBridge();
    if (bridge === null) return;
    const updated = await safeBridgeCall(() => bridge.setProjectKey({ projectId, fingerprint }));
    if (updated.ok) {
      setKeysState(updated.value);
    }
  };

  const syncManualPin = async (pin: PinnedRosterEntry) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge) return false;
    const synced = await safeBridgeCall(() => bridge.syncLocalRoster([pin]));
    if (synced.ok) setLocalRoster(synced.value);
    return (
      synced.ok && activeRosterKeys(synced.value).some((key) => key.publicKey === pin.publicKey)
    );
  };

  const retryLocalPin = async (pin: PinnedRosterEntry) => {
    if (pinSubmitting) return;
    setPinSubmitting(true);
    if (await syncManualPin(pin)) {
      setLocalPinRetry(null);
      setPinDialogState((current) => ({ ...current, open: false }));
    }
    setPinSubmitting(false);
  };

  const pinKeysOnEnvironments = async (
    environmentIds: ReadonlyArray<EnvironmentId>,
    allowRecovery: boolean,
  ) => {
    if (pinSubmitting || defaultKey === null || environmentIds.length === 0) return;
    setPinSubmitting(true);
    const pinnedRows: Array<(typeof machineRows)[number]> = [];
    const nextErrors: Record<string, string> = { ...pinErrorByEnv };
    const newlyPinned = new Set(recentlyPinnedEnvIds);
    let manualPin: PinnedRosterEntry | undefined;

    for (const environmentId of environmentIds) {
      const row = machineRows.find((item) => item.environment.environmentId === environmentId);
      if (!row || !accessWritableIds.has(environmentId) || !row.roster) continue;
      delete nextErrors[environmentId];
      const result = await pinFirstCmd({
        environmentId,
        input: {
          person: defaultKey.person,
          github: [defaultKey.github],
          role: "person",
          publicKey: defaultKey.publicKey,
          ...(allowRecovery && row.pinState.kind === "different_key"
            ? { allowRecovery: true }
            : {}),
        },
      });
      if (result._tag === "Success") {
        const pin = result.value.log.findLast((entry) => entry.pinned === true);
        const pinnedKey = activeRosterKeys(result.value).find(
          (key) =>
            normalizeFingerprint(key.fingerprint) === normalizeFingerprint(defaultKey.fingerprint),
        );
        if (
          !pin ||
          pin.publicKey !== pinnedKey?.publicKey ||
          pin.publicKey.trim().replaceAll("\r", "") !==
            defaultKey.publicKey.trim().replaceAll("\r", "")
        ) {
          nextErrors[environmentId] = gt`Could not pin key`;
          continue;
        }
        if (!manualPin) manualPin = pin;
        newlyPinned.add(environmentId);
        pinnedRows.push({ ...row, roster: result.value });
      } else if (!isAtomCommandInterrupted(result)) {
        const err = squashAtomCommandFailure(result);
        const code = classifyPinErrorCode(err);
        if (code === "already_pinned") {
          nextErrors[environmentId] = gt`Pinned to another key`;
        } else if (code === "permission_denied") {
          nextErrors[environmentId] = gt`No permission to pin`;
        } else {
          nextErrors[environmentId] =
            err instanceof Error && err.message ? err.message : gt`Could not pin key`;
        }
      }
    }

    setPinErrorByEnv(nextErrors);
    setRecentlyPinnedEnvIds(newlyPinned);
    const retry = manualPin && !(await syncManualPin(manualPin)) ? manualPin : null;
    setLocalPinRetry(retry);
    for (const key of localKeys) {
      if (!retry && key !== defaultKey) await addKeyToMachines(key, pinnedRows);
    }
    setPinSubmitting(false);
    setPinDialogState((current) => ({ ...current, open: retry !== null }));
  };

  const handleSyncMachine = async (
    environmentId: EnvironmentId,
    snapshot: IdentityRosterSnapshot | null,
  ) => {
    const missing = missingSignedEntriesForRoster(snapshot, allSignedEntries);
    if (missing.length === 0) return;
    setSyncingEnvId(environmentId);
    const result = await syncRosterCmd({
      environmentId,
      input: { entries: missing.slice(0, 500) },
    });
    setSyncingEnvId(null);
    if (result._tag === "Success" ? result.value.rejected > 0 : !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update keys on this machine`,
      });
    }
  };

  const handleToggleSignedOnly = async (environmentId: EnvironmentId, checked: boolean) => {
    const result = await updateServerSettingsCmd({
      environmentId,
      input: { patch: { signedMessagesOnly: checked } },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Setting not saved`,
      });
    }
  };

  const handleFindPersonKeys = async (
    username: string,
  ): Promise<
    | { readonly ok: true; readonly keys: ReadonlyArray<GitHubGpgKey> }
    | { readonly ok: false; readonly message: string }
  > => {
    if (primaryGitHubCheckEnvId === null) {
      return { ok: false, message: gt`Connect a machine to look up GitHub keys` };
    }
    const result = await fetchGitHubKeysCmd({
      environmentId: primaryGitHubCheckEnvId,
      input: { username },
    });
    if (result._tag === "Success") {
      return { ok: true, keys: result.value.keys };
    }
    const err = squashAtomCommandFailure(result);
    const code = classifyPinErrorCode(err);
    if (code === "github_unavailable") {
      return { ok: false, message: gt`GitHub not reachable` };
    }
    if (code === "not_found") {
      return { ok: false, message: gt`No signing key on this GitHub account` };
    }
    return {
      ok: false,
      message:
        err instanceof Error && err.message ? err.message : gt`Could not look up GitHub keys`,
    };
  };

  const changePerson = async (
    person: RosterPerson,
    kind: "key-add" | "key-remove",
    ids: readonly EnvironmentId[],
    preferred?: string,
  ) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge) return gt`Add people in the Mac app`;
    const entries = new Map<string, SignedRosterEntry>();
    const failures: string[] = [];
    for (const id of ids) {
      const row = machineRows.find((candidate) => candidate.environment.environmentId === id);
      if (!row?.roster) {
        failures.push(gt`Keys unavailable`);
        continue;
      }
      const { roster } = row;
      if (trustsKey(roster, person.fingerprint) === (kind === "key-add")) continue;
      const signer =
        preferred && trustsKey(roster, preferred)
          ? preferred
          : signerForRoster(roster, localKeys)?.fingerprint;
      if (!row.canOperate || !signer) {
        failures.push(
          `${row.environment.label}: ${!row.canOperate ? gt`No permission to change keys` : gt`No signing key available on this Mac`}`,
        );
        continue;
      }
      let entry = entries.get(signer);
      if (!entry) {
        const saved = await safeBridgeCall(() =>
          savePersonChange(
            bridge,
            person,
            kind,
            signer,
            roster,
            gt`Could not update keys on this machine`,
          ),
        );
        if (!saved.ok) {
          failures.push(`${row.environment.label}: ${saved.message}`);
          break;
        }
        entry = saved.value;
        entries.set(signer, entry);
        await refreshLocalRoster(bridge);
      }
      const error = await deliverEntry(id, entry, person.fingerprint);
      if (error) failures.push(`${row.environment.label}: ${error}`);
    }
    return failures.length ? failures.join(" · ") : null;
  };

  const handleAddPerson = async (input: {
    readonly username: string;
    readonly person: string;
    readonly key: GitHubGpgKey;
    readonly signingFingerprint: string | undefined;
  }): Promise<
    | { readonly ok: true; readonly followUp: AddPersonFollowUp | null }
    | { readonly ok: false; readonly message: string }
  > => {
    const primary = pinnedCapableMachineIds.find(
      (id) =>
        !input.signingFingerprint ||
        trustsKey(rosterByEnvironmentId.get(id)?.snapshot ?? null, input.signingFingerprint),
    );
    if (!primary) return { ok: false, message: gt`Pin a key on a machine first` };
    const person = {
      person: input.person,
      github: [input.username],
      fingerprint: input.key.fingerprint,
      publicKey: input.key.publicKey,
    };
    const error = await changePerson(person, "key-add", [primary], input.signingFingerprint);
    if (error) return { ok: false, message: error };
    const otherMachines = machineRows
      .filter(
        (row) =>
          row.environment.environmentId !== primary &&
          pinnedCapableMachineIds.includes(row.environment.environmentId) &&
          !trustsKey(row.roster, person.fingerprint),
      )
      .map(({ environment }) => ({
        environmentId: environment.environmentId,
        label: environment.label,
      }));
    return {
      ok: true,
      followUp: otherMachines.length
        ? { person: input.person, entry: person, otherMachines }
        : null,
    };
  };

  const handleApplyPersonToOtherMachines = async (
    person: RosterPerson,
    ids: readonly EnvironmentId[],
  ) => {
    const error = await changePerson(person, "key-add", ids);
    if (error)
      toastManager.add({ type: "error", title: gt`Could not add person`, description: error });
    return !error;
  };

  const handleAddMissingPerson = async (person: AggregatedRosterPerson, id: EnvironmentId) => {
    if (personActionPending) return;
    setPersonActionPending(true);
    await handleApplyPersonToOtherMachines(person, [id]);
    setPersonActionPending(false);
  };

  const handleRemovePerson = async (person: AggregatedRosterPerson) => {
    setPersonActionPending(true);
    const error = await changePerson(person, "key-remove", person.environmentIds);
    if (error)
      toastManager.add({ type: "error", title: gt`Could not remove key`, description: error });
    setPersonActionPending(false);
    setRemovingPerson(null);
  };

  const retryRemoval = async (
    envId: EnvironmentId,
    entry: SignedRosterEntry,
    fingerprint: string,
    roster: IdentityRosterSnapshot | null,
  ) => {
    if (!roster || trustsKey(roster, entry.signedBy)) {
      await deliverEntry(envId, entry, fingerprint);
      return;
    }
    const error = await changePerson(
      {
        person: entry.person,
        github: entry.github,
        publicKey: entry.publicKey,
        fingerprint,
      },
      "key-remove",
      [envId],
    );
    if (error)
      toastManager.add({ type: "error", title: gt`Could not remove key`, description: error });
  };

  const handleSignUnsignedMessage = async (
    item: UnsignedMessageSummary,
    selected: DesktopSigningKeyInfo,
  ) => {
    const bridge = readDesktopIdentityBridge();
    if (!bridge || !operateWritableIds.has(item.environmentId)) return;
    const key = confirmationKey(
      keysState,
      readThreadShell(item)?.projectId,
      rosterByEnvironmentId.get(item.environmentId)?.snapshot ?? null,
    );
    if (!key || key.fingerprint !== selected.fingerprint) return;
    const payloadResult = await getConfirmPayloadCmd({
      environmentId: item.environmentId,
      input: { threadId: item.threadId, messageId: item.messageId },
    });
    if (payloadResult._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Could not load message for signing`,
      });
      return;
    }
    const payload = payloadResult.value;
    if (
      payload.environmentId !== item.environmentId ||
      payload.threadId !== item.threadId ||
      payload.messageId !== item.messageId ||
      payload.sentAt !== item.sentAt ||
      payload.files.length !== item.attachmentCount ||
      payload.text !== item.text
    ) {
      toastManager.add({ type: "error", title: gt`Could not load message for signing` });
      return;
    }
    const statement: SignedStatement = {
      version: 1,
      signers: [Signer.make(`github:${key.github}`)],
      to: {
        environmentId: payload.environmentId,
        threadId: payload.threadId,
      },
      id: payload.messageId,
      date: IsoDateTime.make(new Date().toISOString()),
      kind: "confirm",
      sent: payload.sentAt,
      files: payload.files,
      ...(payload.contextSha256 !== undefined ? { contextSha256: payload.contextSha256 } : {}),
    };
    const signed = await safeBridgeCall(() =>
      bridge.signMessage({
        statement,
        text: payload.text,
        fingerprint: key.fingerprint,
      }),
    );
    if (!signed.ok || signed.value.is !== "signed") {
      toastManager.add({
        type: "error",
        title: gt`Could not sign message`,
      });
      return;
    }
    const confirmed = await confirmMessageCmd({
      environmentId: item.environmentId,
      input: {
        statement,
        armored: signed.value.armored,
        text: payload.text,
      },
    });
    if (confirmed._tag === "Success") {
      setOlderPages((current) => {
        const page = current.get(item.environmentId);
        if (!page) return current;
        return new Map(current).set(item.environmentId, {
          ...page,
          items: page.items.filter(
            (other) => other.threadId !== item.threadId || other.messageId !== item.messageId,
          ),
        });
      });
    } else if (!isAtomCommandInterrupted(confirmed)) {
      toastManager.add({
        type: "error",
        title: gt`Could not save signature`,
      });
    }
  };

  if (subview === "unsigned") {
    return (
      <IdentityUnsignedMessagesView
        items={sortUnsignedMessagesNewestFirst(pages.map((page) => page.items))}
        isLoading={loadingMore || pages.some((page) => page.isPending)}
        hasError={pages.some((page) => page.hasError)}
        onLoadMore={pages.some((page) => page.cursor) ? () => void loadMore() : undefined}
        writable={operateWritableIds}
        canSignOnThisDevice={canManageKeysLocally && !lostKey}
        resolveKey={(id, project) =>
          confirmationKey(keysState, project, rosterByEnvironmentId.get(id)?.snapshot ?? null)
        }
        showKeyLabel={localKeys.length > 1}
        onBack={() => setSubview("main")}
        onSignMessage={handleSignUnsignedMessage}
      />
    );
  }

  const projectById = new Map(projects.map((project) => [project.id, project] as const));
  const projectOverrideEntries = Object.entries(keysState.projectKeyOverrides) as Array<
    [ProjectId, string]
  >;
  const overriddenProjectIds = new Set(projectOverrideEntries.map(([projectId]) => projectId));
  const availableProjectsToOverride = projects.filter(
    (project) => !overriddenProjectIds.has(project.id),
  );

  const existingGitHubSet = new Set(localKeys.map((key) => key.github.toLowerCase()));
  const filteredPeople =
    peopleSearch.trim().length === 0
      ? aggregated.people
      : aggregated.people.filter((person) => {
          const needle = peopleSearch.trim().toLowerCase();
          return (
            person.person.toLowerCase().includes(needle) ||
            person.github.some((handle) => handle.toLowerCase().includes(needle)) ||
            person.fingerprint.toLowerCase().includes(needle)
          );
        });

  const signingKeys = localKeys.filter((key) =>
    pinnedCapableMachineIds.some((id) =>
      trustsKey(rosterByEnvironmentId.get(id)?.snapshot ?? null, key.fingerprint),
    ),
  );
  const projectLabel = (project: (typeof projects)[number]) =>
    projects.some((other) => other !== project && other.title === project.title)
      ? `${project.title} · ${environments.find((env) => env.environmentId === project.environmentId)?.label ?? project.environmentId}`
      : project.title;
  const pinCandidates: ReadonlyArray<PinMachineCandidate> = machineRows.map((row) => ({
    environmentId: row.environment.environmentId,
    label: row.environment.label,
    pinState:
      pinDialogState.recovery &&
      !accessWritableIds.has(row.environment.environmentId) &&
      row.roster !== null
        ? { kind: "no_permission" }
        : row.pinState,
  }));

  const removingKeyProjectNames =
    removingKey === null
      ? []
      : projectOverrideEntries
          .filter(
            ([, fp]) => normalizeFingerprint(fp) === normalizeFingerprint(removingKey.fingerprint),
          )
          .map(([projectId]) =>
            projectById.get(projectId) ? projectLabel(projectById.get(projectId)!) : projectId,
          );

  const fallbackKeyAfterRemoval =
    removingKey === null
      ? null
      : defaultKey && defaultKey.fingerprint !== removingKey.fingerprint
        ? defaultKey.github
        : (localKeys.find(
            (candidate) =>
              normalizeFingerprint(candidate.fingerprint) !==
              normalizeFingerprint(removingKey.fingerprint),
          )?.github ?? null);

  const openPinDialog = (initialIds: ReadonlyArray<EnvironmentId>, recovery: boolean) => {
    setLocalPinRetry(null);
    setPinDialogState({ open: true, initialIds, recovery });
  };

  const openRecoveryPin = () => {
    if (localKeys.length === 0) {
      setAddKeyDialogOpen(true);
      return;
    }
    const recoveryTargets = machineRows
      .filter((row) => row.pinState.kind === "different_key" || row.pinState.kind === "not_pinned")
      .map((row) => row.environment.environmentId);
    openPinDialog(recoveryTargets, true);
  };

  const hasRemovedOrBreakEntries =
    aggregated.removed.length > 0 || aggregated.recoveryBreaks.length > 0;

  return (
    <SettingsPageContainer>
      {localPinRetry && !pinDialogState.open ? (
        <Alert variant="error">
          <AlertTitle>
            <T>This Mac doesn’t have the key yet.</T>
          </AlertTitle>
          <AlertAction>
            <Button
              size="xs"
              variant="outline"
              disabled={pinSubmitting}
              onClick={() => void retryLocalPin(localPinRetry)}
            >
              <T>Try again</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}
      {lostKey ? (
        <Alert variant="error">
          <KeyRoundIcon aria-hidden />
          <AlertTitle>
            <T>None of the keys pinned on your machines is on this Mac.</T>
          </AlertTitle>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={openRecoveryPin}>
              <T>Pin a new key</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      <SettingsSection
        {...setting("identity-keys")}
        headerAction={
          canManageKeysLocally && localKeys.length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                setAddKeyDialogOpen(true);
              }}
            >
              <PlusIcon aria-hidden />
              <T>Add key</T>
            </Button>
          ) : null
        }
      >
        {canManageKeysLocally ? (
          localKeys.length === 0 ? (
            <div className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-2`}>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <GitHubIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    size="sm"
                    value={setupGitHub}
                    disabled={creatingSetupKey || !keysLoaded}
                    aria-invalid={setupError !== null}
                    aria-label={gt`GitHub username`}
                    placeholder={gt`GitHub username`}
                    onChange={(event) => {
                      setSetupGitHub(event.currentTarget.value);
                      setSetupError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleCreateSetupKey();
                      }
                    }}
                  />
                  <Input
                    size="sm"
                    value={setupPerson}
                    disabled={creatingSetupKey || !keysLoaded}
                    aria-label={gt`Name`}
                    placeholder={gt`Name (optional)`}
                    onChange={(event) => setSetupPerson(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleCreateSetupKey();
                      }
                    }}
                  />
                </div>
                <Button
                  size="sm"
                  disabled={creatingSetupKey || !keysLoaded || setupGitHub.trim().length === 0}
                  onClick={() => void handleCreateSetupKey()}
                >
                  {creatingSetupKey ? <LoaderCircleIcon className="animate-spin" /> : null}
                  <T>Create signing key</T>
                </Button>
              </div>
              {setupError !== null ? (
                <p className="text-xs text-destructive sm:ps-7" role="alert">
                  {setupError}
                </p>
              ) : null}
            </div>
          ) : (
            <>
              {localKeys.map((key) => {
                const fp = normalizeFingerprint(key.fingerprint);
                const ghStatus = gitHubStatusByFp[fp] ?? { kind: "idle" };
                return (
                  <div
                    key={fp}
                    className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate text-sm font-medium text-foreground">
                        {key.github}
                      </span>
                      <FingerprintWithHover fingerprint={fp} />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {ghStatus.kind === "waiting" ? (
                        <Badge size="sm" variant="secondary">
                          <LoaderCircleIcon className="animate-spin" aria-hidden />
                          <T>Paste it on GitHub</T>
                        </Badge>
                      ) : ghStatus.kind === "published" ? (
                        <Badge size="sm" variant="success">
                          <CheckIcon aria-hidden />
                          <T>On GitHub</T>
                        </Badge>
                      ) : ghStatus.kind === "missing" ? (
                        <Badge size="sm" variant="warning">
                          <T>Not on GitHub</T>
                        </Badge>
                      ) : ghStatus.kind === "unreachable" ? (
                        <Badge size="sm" variant="secondary">
                          <T>GitHub not reachable</T>
                        </Badge>
                      ) : null}

                      {ghStatus.kind === "waiting" ? (
                        <>
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  aria-label={gt`Copy public key`}
                                  onClick={() => void writeTextToClipboard(key.publicKey)}
                                >
                                  <CopyIcon />
                                </Button>
                              }
                            />
                            <TooltipPopup side="top">
                              <T>Copy public key</T>
                            </TooltipPopup>
                          </Tooltip>
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() => void handleCheckGitHubKeyNow(key)}
                          >
                            <T>Check</T>
                          </Button>
                        </>
                      ) : ghStatus.kind === "published" ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                aria-label={gt`Open GitHub keys`}
                                onClick={() =>
                                  void ensureLocalApi().shell.openExternal(GITHUB_KEYS_URL)
                                }
                              >
                                <GitHubIcon className="size-3.5" />
                              </Button>
                            }
                          />
                          <TooltipPopup side="top">
                            <T>Open GitHub keys</T>
                          </TooltipPopup>
                        </Tooltip>
                      ) : (
                        <Button
                          size="xs"
                          variant="default"
                          onClick={() => void handleCopyAndOpenGitHub(key)}
                        >
                          <GitHubIcon className="size-3.5" aria-hidden />
                          <T>Copy and open GitHub</T>
                        </Button>
                      )}

                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={keyActionPending}
                        onClick={() => {
                          setReplaceError(null);
                          setReplacingKey(key);
                        }}
                      >
                        {key.replacementPending ? <T>Finish replacing</T> : <T>Replace</T>}
                      </Button>

                      <Button
                        size="icon-xs"
                        variant="ghost-destructive"
                        aria-label={gt`Remove key for ${{ github: key.github }}`}
                        onClick={() => {
                          setRemoveError(null);
                          setRemovingKey(key);
                        }}
                      >
                        <Trash2Icon />
                      </Button>
                    </div>
                  </div>
                );
              })}

              {localKeys.length > 1 ? (
                <div
                  className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between`}
                >
                  <span className="text-sm text-foreground">
                    <T>Sign with</T>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {availableProjectsToOverride.length > 0 ? (
                      projectPickerOpen ? (
                        <Select
                          onValueChange={(value) => {
                            setProjectPickerOpen(false);
                            if (typeof value === "string" && defaultKey !== null) {
                              void handleSetProjectKey(value as ProjectId, defaultKey.fingerprint);
                            }
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={gt`Pick a project`}>
                            <SelectValue placeholder={gt`Pick a project`} />
                          </SelectTrigger>
                          <SelectPopup>
                            {availableProjectsToOverride.map((project) => (
                              <SelectItem key={project.id} value={project.id}>
                                {projectLabel(project)}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                      ) : (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setProjectPickerOpen(true)}
                        >
                          <PlusIcon aria-hidden />
                          <T>Project</T>
                        </Button>
                      )
                    ) : null}
                    <Select
                      items={localKeys.map((key) => ({
                        value: key.fingerprint,
                        label: key.github,
                      }))}
                      value={defaultKey?.fingerprint ?? ""}
                      onValueChange={(value) => {
                        if (typeof value === "string") void handleSetDefaultKey(value);
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Default signing key`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {localKeys.map((key) => (
                          <SelectItem key={key.fingerprint} value={key.fingerprint}>
                            {key.github}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                </div>
              ) : null}

              {projectOverrideEntries.map(([projectId, fingerprint]) => {
                const projectName = projectById.get(projectId)
                  ? projectLabel(projectById.get(projectId)!)
                  : projectId;
                return (
                  <div
                    key={projectId}
                    className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between`}
                  >
                    <span className="truncate text-sm text-foreground">
                      <T>
                        In <Var>{projectName}</Var>
                      </T>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <Select
                        items={localKeys.map((key) => ({
                          value: key.fingerprint,
                          label: key.github,
                        }))}
                        value={fingerprint}
                        onValueChange={(value) => {
                          if (typeof value === "string") {
                            void handleSetProjectKey(projectId, value);
                          }
                        }}
                      >
                        <SelectTrigger
                          size="sm"
                          aria-label={gt`Signing key for ${{ project: projectName }}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectPopup>
                          {localKeys.map((key) => (
                            <SelectItem key={key.fingerprint} value={key.fingerprint}>
                              {key.github}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={gt`Remove project override for ${{ project: projectName }}`}
                        onClick={() => void handleSetProjectKey(projectId, null)}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </>
          )
        ) : (
          <div
            className={`${ITEM_ROW_CLASSNAME} flex items-center gap-2 text-sm text-muted-foreground`}
          >
            <LaptopIcon className="size-4 shrink-0" aria-hidden />
            <T>Managed in the Mac app</T>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        {...setting("identity-machines")}
        headerAction={
          <div className="flex items-center gap-3">
            {canManageKeysLocally && !anyPinned && eligibleUnpinnedMachineIds.length > 0 ? (
              localKeys.length > 0 ? (
                <Button
                  size="xs"
                  variant={
                    defaultKey &&
                    gitHubStatusByFp[normalizeFingerprint(defaultKey.fingerprint)]?.kind ===
                      "published"
                      ? "default"
                      : "outline"
                  }
                  onClick={() => openPinDialog(eligibleUnpinnedMachineIds, false)}
                >
                  {gt`${plural(
                    { count: eligibleUnpinnedMachineIds.length },
                    {
                      one: part`Pin on ${{ count: eligibleUnpinnedMachineIds.length }} machine`,
                      other: part`Pin on ${{ count: eligibleUnpinnedMachineIds.length }} machines`,
                    },
                  )}`}
                </Button>
              ) : (
                <SettingsInertControl reason={gt`Create a key first`}>
                  <Button size="xs" variant="outline" disabled>
                    {gt`${plural(
                      { count: eligibleUnpinnedMachineIds.length },
                      {
                        one: part`Pin on ${{ count: eligibleUnpinnedMachineIds.length }} machine`,
                        other: part`Pin on ${{ count: eligibleUnpinnedMachineIds.length }} machines`,
                      },
                    )}`}
                  </Button>
                </SettingsInertControl>
              )
            ) : null}
            <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
              <T>Signed only</T>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost-muted"
                      aria-label={gt`Signed only details`}
                    >
                      <InfoIcon className="size-3.5" />
                    </Button>
                  }
                />
                <TooltipPopup side="top">
                  <T>Refuses what you send from a phone or a browser. Agents still work.</T>
                </TooltipPopup>
              </Tooltip>
            </span>
          </div>
        }
      >
        {machineRows.length === 0 ? (
          <div className={`${ITEM_ROW_CLASSNAME} text-sm text-muted-foreground`}>
            <T>No connected machines</T>
          </div>
        ) : (
          machineRows.map((row) => {
            const { environment, pinState, signedOnlyLock, signedMessagesOnly, roster } = row;
            const envId = environment.environmentId;
            return (
              <div
                key={envId}
                className={`${ITEM_ROW_CLASSNAME} flex flex-wrap items-center justify-between gap-2`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <EnvironmentMachineIcon
                    kind={resolveEnvironmentMachineKind(environment.serverConfig)}
                    environmentId={envId}
                    className="size-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <div className="min-w-0 space-y-1">
                    <div className="truncate text-sm font-medium text-foreground">
                      {environment.label}
                    </div>
                    {!canManageKeysLocally
                      ? activeRosterKeys(roster).map((key) => (
                          <div
                            key={key.fingerprint}
                            className="flex flex-wrap gap-2 text-xs text-muted-foreground"
                          >
                            <span>{key.github[0] ?? key.person}</span>
                            <FingerprintWithHover fingerprint={key.fingerprint} />
                          </div>
                        ))
                      : null}
                    {removals.map(({ entry, fingerprint }) => {
                      if (pinState.kind === "too_old") return null;
                      const stillTrusted = trustsKey(roster, fingerprint);
                      const removed = roster?.keys.some(
                        (key) =>
                          key.removedAt !== undefined &&
                          normalizeFingerprint(key.fingerprint) ===
                            normalizeFingerprint(fingerprint),
                      );
                      if (roster && !stillTrusted && !removed) return null;
                      return (
                        <RemovalStatus
                          key={entry.armored}
                          fingerprint={fingerprint}
                          removed={!!removed}
                          unknown={!roster}
                          error={
                            deliveryErrors[`${envId}:${fingerprint}`] ||
                            (!row.canOperate && roster ? gt`No permission to change keys` : null)
                          }
                          retry={
                            row.canOperate &&
                            environment.connection.phase === "connected" &&
                            environment.serverConfig?.environment.capabilities.signedMessages &&
                            (!roster ||
                              trustsKey(roster, entry.signedBy) ||
                              signerForRoster(roster, localKeys) !== undefined)
                              ? () => void retryRemoval(envId, entry, fingerprint, roster)
                              : undefined
                          }
                        />
                      );
                    })}
                    {signerForRoster(roster, localKeys)
                      ? localKeys.map((key) =>
                          trustsKey(roster, key.fingerprint) ? null : (
                            <div
                              key={key.fingerprint}
                              className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                            >
                              <span>{gt`Missing key for ${{ github: key.github }}`}</span>
                              {deliveryErrors[`${envId}:${key.fingerprint}`]}
                              {row.canOperate ? (
                                <Button
                                  variant="outline"
                                  size="xs"
                                  disabled={keyActionPending}
                                  onClick={() => void addKeyToMachines(key, [row])}
                                >
                                  <T>Add key</T>
                                </Button>
                              ) : null}
                            </div>
                          ),
                        )
                      : null}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {pinState.kind === "pinned" && pinState.hasRecoveryBreak ? (
                    <Badge size="sm" variant="warning">
                      <T>Recovery break</T>
                    </Badge>
                  ) : pinState.kind === "pinned" && recentlyPinnedEnvIds.has(envId) ? (
                    <Badge size="sm" variant="success">
                      <CheckIcon aria-hidden />
                      <T>Pinned</T>
                    </Badge>
                  ) : pinState.kind === "not_pinned" && anyPinned ? (
                    <Badge size="sm" variant="warning">
                      <T>Key not pinned</T>
                    </Badge>
                  ) : pinState.kind === "behind" ? (
                    <Badge size="sm" variant="warning">
                      {gt`${plural(
                        { count: pinState.behindCount },
                        {
                          one: part`${{ count: pinState.behindCount }} change behind`,
                          other: part`${{ count: pinState.behindCount }} changes behind`,
                        },
                      )}`}
                    </Badge>
                  ) : pinState.kind === "offline" ? (
                    <Badge size="sm" variant="secondary">
                      <T>Offline</T>
                    </Badge>
                  ) : pinState.kind === "too_old" ? (
                    <Badge size="sm" variant="secondary">
                      <T>Update T3 Code</T>
                    </Badge>
                  ) : pinState.kind === "no_permission" ? (
                    <Badge size="sm" variant="warning">
                      <T>No permission to pin</T>
                    </Badge>
                  ) : pinState.kind === "different_key" ? (
                    <Badge size="sm" variant="warning">
                      {pinErrorByEnv[envId] ||
                        (pinState.pinnedFingerprints.length > 0 ? (
                          <T>Pinned to another key</T>
                        ) : (
                          <T>Key not pinned</T>
                        ))}
                    </Badge>
                  ) : pinState.kind === "error" ? (
                    <Badge size="sm" variant="warning">
                      {pinState.message}
                    </Badge>
                  ) : null}

                  {canManageKeysLocally &&
                  localKeys.length > 0 &&
                  anyPinned &&
                  pinState.kind === "not_pinned" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => openPinDialog([envId], false)}
                    >
                      <T>Pin key</T>
                    </Button>
                  ) : null}

                  {canManageKeysLocally && localKeys.length > 0 && pinState.kind === "error" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => openPinDialog([envId], false)}
                    >
                      <T>Try again</T>
                    </Button>
                  ) : null}

                  {canManageKeysLocally &&
                  localKeys.length > 0 &&
                  accessWritableIds.has(envId) &&
                  pinState.kind === "different_key" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => openPinDialog([envId], true)}
                    >
                      <T>Pin again</T>
                    </Button>
                  ) : null}

                  {pinState.kind === "behind" && row.canOperate ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={syncingEnvId === envId}
                      onClick={() => void handleSyncMachine(envId, roster)}
                    >
                      {syncingEnvId === envId ? (
                        <LoaderCircleIcon className="animate-spin" />
                      ) : null}
                      <T>Update</T>
                    </Button>
                  ) : null}

                  <SignedOnlySwitch
                    machine={environment.label}
                    checked={signedMessagesOnly}
                    lock={signedOnlyLock}
                    onChange={(checked) => void handleToggleSignedOnly(envId, checked)}
                  />
                </div>
              </div>
            );
          })
        )}
      </SettingsSection>

      <SettingsSection
        {...setting("identity-people")}
        headerAction={
          <div className="flex items-center gap-2">
            {aggregated.people.length >= 5 || peopleSearch.length > 0 ? (
              <div className="relative w-44">
                <Input
                  size="compact"
                  value={peopleSearch}
                  aria-label={gt`Search people`}
                  placeholder={gt`Search`}
                  onChange={(event) => setPeopleSearch(event.currentTarget.value)}
                />
                <SearchIcon
                  className="pointer-events-none absolute end-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
              </div>
            ) : null}
            {canManageKeysLocally ? (
              pinnedCapableMachineIds.length > 0 && !lostKey ? (
                <Button size="xs" variant="outline" onClick={() => setAddPersonOpen(true)}>
                  <PlusIcon aria-hidden />
                  <T>Add person</T>
                </Button>
              ) : (
                <SettingsInertControl reason={gt`Pin a key on a machine first`}>
                  <Button size="xs" variant="outline" disabled>
                    <PlusIcon aria-hidden />
                    <T>Add person</T>
                  </Button>
                </SettingsInertControl>
              )
            ) : (
              <span className="text-xs text-muted-foreground">
                <T>Add people in the Mac app</T>
              </span>
            )}
          </div>
        }
      >
        {filteredPeople.length === 0 ? (
          <div className={`${ITEM_ROW_CLASSNAME} text-sm text-muted-foreground`}>
            {peopleSearch.trim().length > 0 ? (
              <T>No matching people</T>
            ) : unknownRoster ? (
              <T>Keys unavailable</T>
            ) : (
              <T>Nobody else yet</T>
            )}
          </div>
        ) : (
          filteredPeople.map((person) => (
            <div
              key={person.fingerprint}
              className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate text-sm font-medium text-foreground">
                  {person.person}
                </span>
                {person.github.length > 0 ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {person.github.join(", ")}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <MissingPersonMachines
                  person={person}
                  writable={canManageKeysLocally ? operateWritableIds : new Set()}
                  pending={personActionPending}
                  onAdd={(id) => void handleAddMissingPerson(person, id)}
                />
                <FingerprintWithHover fingerprint={person.fingerprint} />
                {canManageKeysLocally &&
                person.environmentIds.some((id) => pinnedCapableMachineIds.includes(id)) ? (
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Remove ${{ person: person.person }}`}
                    onClick={() => setRemovingPerson(person)}
                  >
                    <Trash2Icon />
                  </Button>
                ) : null}
              </div>
            </div>
          ))
        )}

        {hasRemovedOrBreakEntries ? (
          <Collapsible open={removedOpen} onOpenChange={setRemovedOpen}>
            <CollapsibleTrigger className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm text-foreground hover:bg-accent/40">
              <span>
                <T>Removed keys</T>
              </span>
              <span className="flex items-center gap-2">
                {!removedOpen ? (
                  <span className="flex -space-x-1.5" aria-hidden>
                    {aggregated.removed.slice(0, 4).map((entry) => (
                      <span
                        key={entry.fingerprint}
                        className="inline-flex size-5 items-center justify-center rounded-full border border-background bg-muted text-3xs font-medium text-muted-foreground"
                      >
                        {personInitial(entry.person)}
                      </span>
                    ))}
                  </span>
                ) : null}
                {removedOpen ? (
                  <ChevronDownIcon className="size-4 text-muted-foreground" aria-hidden />
                ) : (
                  <ChevronRightIcon className="size-4 text-muted-foreground" aria-hidden />
                )}
              </span>
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="divide-y divide-border/50 border-t border-border/50">
                {aggregated.recoveryBreaks.map((entry) => (
                  <div
                    key={`break:${entry.environmentId}:${entry.createdAt}`}
                    className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-1 ps-8 sm:flex-row sm:items-center sm:justify-between`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Badge size="sm" variant="warning">
                        <T>Recovery break</T>
                      </Badge>
                      <span className="truncate text-sm text-foreground">
                        {entry.environmentLabel}
                      </span>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      <T>
                        Pinned by hand ·{" "}
                        <Var>{formatDayHeading(entry.createdAt, undefined, messages)}</Var>
                      </T>
                    </span>
                  </div>
                ))}
                {aggregated.removed.map((entry) => (
                  <div
                    key={entry.fingerprint}
                    className={`${ITEM_ROW_CLASSNAME} flex flex-col gap-1 ps-8 sm:flex-row sm:items-center sm:justify-between`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="truncate text-sm text-foreground">{entry.person}</span>
                      <FingerprintWithHover fingerprint={entry.fingerprint} />
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {formatDayHeading(entry.removedAt, undefined, messages)}
                    </span>
                  </div>
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
        ) : null}
      </SettingsSection>

      <SettingsSection {...setting("identity-unsigned-messages")}>
        <button
          type="button"
          className={`${ITEM_ROW_CLASSNAME} flex w-full cursor-pointer items-center justify-between gap-3 text-left text-sm text-foreground hover:bg-accent/40`}
          onClick={() => setSubview("unsigned")}
        >
          <span>
            <T>Unsigned messages</T>
          </span>
          <ChevronRightIcon className="size-4 text-muted-foreground" aria-hidden />
        </button>
      </SettingsSection>

      {pinDialogState.open ? (
        <PinKeysDialog
          open={pinDialogState.open}
          onOpenChange={(open) => setPinDialogState((current) => ({ ...current, open }))}
          keys={localKeys}
          machines={pinCandidates}
          initialSelectedIds={pinDialogState.initialIds}
          recovery={pinDialogState.recovery}
          submitting={pinSubmitting}
          retryLocalPin={refusedPin ? () => void retryLocalPin(refusedPin) : undefined}
          onConfirm={(ids, recovery) => void pinKeysOnEnvironments(ids, recovery)}
        />
      ) : null}

      {addKeyDialogOpen ? (
        <AddKeyDialog
          open={addKeyDialogOpen}
          onOpenChange={setAddKeyDialogOpen}
          existingGitHubs={existingGitHubSet}
          submitting={keyActionPending}
          onSubmit={(input) => void handleCreateAdditionalKey(input)}
        />
      ) : null}

      <ReplaceKeyDialog
        keyInfo={replacingKey}
        error={replaceError}
        submitting={keyActionPending}
        onOpenChange={(open) => {
          if (!open) {
            setReplacingKey(null);
            setReplaceError(null);
          }
        }}
        onConfirm={(key) => void handleReplaceKey(key)}
      />

      <RemoveKeyDialog
        keyInfo={removingKey}
        error={removeError}
        lastPinned={
          removingKey !== null &&
          machineRows.some(
            (row) =>
              trustsKey(row.roster, removingKey.fingerprint) &&
              !signerForRoster(
                row.roster,
                localKeys.filter((key) => key !== removingKey),
              ),
          )
        }
        projectNames={removingKeyProjectNames}
        fallbackKeyGitHub={fallbackKeyAfterRemoval}
        submitting={keyActionPending}
        onOpenChange={(open) => {
          if (!open) setRemovingKey(null);
        }}
        onConfirm={(key) => void handleRemoveKey(key)}
      />

      <RemovePersonDialog
        person={removingPerson}
        submitting={personActionPending}
        onOpenChange={(open) => {
          if (!open) setRemovingPerson(null);
        }}
        onConfirm={(person) => void handleRemovePerson(person)}
      />

      {addPersonOpen ? (
        <AddPersonDialog
          open={addPersonOpen}
          onOpenChange={setAddPersonOpen}
          localKeys={signingKeys}
          defaultSigningFingerprint={
            signingKeys.find((key) => key.isDefault)?.fingerprint ??
            signingKeys[0]?.fingerprint ??
            null
          }
          onFindKeys={handleFindPersonKeys}
          onAddPerson={handleAddPerson}
          onApplyToOtherMachines={handleApplyPersonToOtherMachines}
        />
      ) : null}
    </SettingsPageContainer>
  );
}
