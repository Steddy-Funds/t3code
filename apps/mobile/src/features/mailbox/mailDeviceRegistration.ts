import {
  createEnvironmentRpcCommand,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type MailNotifications, WS_METHODS } from "@t3tools/contracts";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { runtime } from "../../lib/runtime";
import {
  loadMailboxDeviceRegistrations,
  loadMailboxNotificationPrompted,
  loadOrCreateMailboxDeviceId,
  markMailboxNotificationPrompted,
  saveMailboxDeviceRegistration,
  type MailboxDeviceRegistrationRecord,
} from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentSession } from "../../state/session";
import {
  getCachedNativePushToken,
  readNativePushToken,
  subscribeNativePushToken,
} from "../agent-awareness/devicePushToken";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import { refreshAgentAwarenessRegistration } from "../agent-awareness/remoteRegistration";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { resolveIosMailApsEnvironment } from "./iosApsEnvironment";
import {
  connectedMailboxEnvironmentIds,
  decideMailDeviceSyncAction,
  isValidApnsDeviceToken,
  isValidMailBundleId,
  mailDeviceRegistrationSupport,
  normalizeMailDeviceName,
  type MailDeviceServerTarget,
} from "./mailDeviceRegistrationCore";
import { mailboxEnvironment, mailboxMachinesAtom } from "./mailboxState";

const MAX_REGISTER_RETRIES = 3;
const RETRY_BASE_MS = 1_000;

const registerMailDevice = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:register-device",
  tag: WS_METHODS.mailboxRegisterDevice,
});

const setMailDeviceEnabled = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mailbox:set-device-enabled",
  tag: WS_METHODS.mailboxSetDeviceEnabled,
});

interface ConnectedMailboxTarget {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  readonly canRegister: boolean;
  readonly canToggle: boolean;
  readonly notifications: MailNotifications;
}

const connectedMailboxTargetsAtom = Atom.make((get): ReadonlyArray<ConnectedMailboxTarget> => {
  const machines = get(mailboxMachinesAtom);
  const mailboxIds = connectedMailboxEnvironmentIds(machines);
  if (mailboxIds.length === 0) return [];
  const targets: Array<ConnectedMailboxTarget> = [];
  for (const environmentId of mailboxIds) {
    const canRegister = get(registerMailDevice.permissionAtom(environmentId));
    const canToggle = get(setMailDeviceEnabled.permissionAtom(environmentId));
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const sessionId = AsyncResult.getOrElse(session, () => null)?.sessionId;
    if (!sessionId) continue;
    const live = get(mailboxEnvironment.mailbox(environmentId));
    const view = Option.getOrNull(AsyncResult.value(live));
    if (!view?.notifications) continue;
    targets.push({
      environmentId,
      sessionId,
      canRegister,
      canToggle,
      notifications: view.notifications,
    });
  }
  return targets;
}).pipe(Atom.withLabel("mobile-mailbox:device-registration-targets"));

export interface MailDeviceRegistrationState {
  readonly targets: ReadonlyArray<MailDeviceServerTarget>;
  readonly syncing: boolean;
  readonly updating: boolean;
}

const DEFAULT_REGISTRATION_STATE: MailDeviceRegistrationState = {
  targets: [],
  syncing: false,
  updating: false,
};

interface EnvironmentRuntimeState {
  awaitingListing: boolean;
  lastSentForMissingToken: string | null;
  failures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

let registrationState: MailDeviceRegistrationState = DEFAULT_REGISTRATION_STATE;
const stateListeners = new Set<() => void>();
let cachedDeviceId: string | null = null;
let deviceIdLoadInFlight: Promise<string | null> | null = null;
let cachedRegistrations: Readonly<Record<string, MailboxDeviceRegistrationRecord>> = {};
let promptedInMemory = false;
let promptInFlight: Promise<void> | null = null;
let installed = false;
let syncGeneration = 0;
let syncingNow = false;
let updatingNow = false;
let activeSync: Promise<void> | null = null;
let queuedSync: { force: boolean; observedToken: string | null } | null = null;
const envRuntimeStates = new Map<EnvironmentId, EnvironmentRuntimeState>();

function sameTargets(
  left: ReadonlyArray<MailDeviceServerTarget>,
  right: ReadonlyArray<MailDeviceServerTarget>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.environmentId !== b.environmentId ||
      a.enabled !== b.enabled ||
      a.canToggle !== b.canToggle
    ) {
      return false;
    }
  }
  return true;
}

function emitState(next: MailDeviceRegistrationState): void {
  if (
    registrationState.syncing === next.syncing &&
    registrationState.updating === next.updating &&
    sameTargets(registrationState.targets, next.targets)
  ) {
    return;
  }
  registrationState = next;
  for (const listener of stateListeners) listener();
}

function deriveServerTargets(
  targets: ReadonlyArray<ConnectedMailboxTarget>,
): ReadonlyArray<MailDeviceServerTarget> {
  return targets.map((target) => {
    const listed =
      cachedDeviceId === null
        ? null
        : (target.notifications.devices.find(
            (device) => device.kind === "iphone" && device.id === cachedDeviceId,
          ) ?? null);
    return {
      environmentId: target.environmentId,
      enabled: listed === null ? null : listed.enabled,
      canToggle: target.canToggle,
    };
  });
}

function publishCurrentState(targets?: ReadonlyArray<ConnectedMailboxTarget>): void {
  const currentTargets = targets ?? appAtomRegistry.get(connectedMailboxTargetsAtom);
  emitState({
    targets: deriveServerTargets(currentTargets),
    syncing: syncingNow,
    updating: updatingNow,
  });
}

function ensureDeviceIdLoaded(): Promise<string | null> {
  if (cachedDeviceId !== null) return Promise.resolve(cachedDeviceId);
  if (deviceIdLoadInFlight !== null) return deviceIdLoadInFlight;
  const run = loadOrCreateMailboxDeviceId()
    .then((id) => {
      cachedDeviceId = id;
      publishCurrentState();
      return id;
    })
    .catch(() => null)
    .finally(() => {
      if (deviceIdLoadInFlight === run) deviceIdLoadInFlight = null;
    });
  deviceIdLoadInFlight = run;
  return run;
}

const subscribeRegistrationState = (listener: () => void) => {
  stateListeners.add(listener);
  void ensureDeviceIdLoaded();
  return () => {
    stateListeners.delete(listener);
  };
};

const getRegistrationStateSnapshot = () => registrationState;
const getRegistrationStateServerSnapshot = () => DEFAULT_REGISTRATION_STATE;

export function useMailDeviceRegistrationState(): MailDeviceRegistrationState {
  return useSyncExternalStore(
    subscribeRegistrationState,
    getRegistrationStateSnapshot,
    getRegistrationStateServerSnapshot,
  );
}

function runtimeStateFor(environmentId: EnvironmentId): EnvironmentRuntimeState {
  let state = envRuntimeStates.get(environmentId);
  if (!state) {
    state = {
      awaitingListing: false,
      lastSentForMissingToken: null,
      failures: 0,
      retryTimer: null,
    };
    envRuntimeStates.set(environmentId, state);
  }
  return state;
}

function clearRetry(state: EnvironmentRuntimeState): void {
  if (state.retryTimer !== null) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
}

function pruneDisconnectedEnvironments(targets: ReadonlyArray<ConnectedMailboxTarget>): void {
  const active = new Set(targets.map((target) => target.environmentId));
  for (const [environmentId, state] of envRuntimeStates) {
    if (!active.has(environmentId)) {
      clearRetry(state);
      envRuntimeStates.delete(environmentId);
    }
  }
}

async function ensureFirstMailboxPermissionPrompt(): Promise<void> {
  if (promptedInMemory || AppState.currentState === "background") return;
  if (promptInFlight !== null) return promptInFlight;
  const run = (async () => {
    const alreadyPrompted = await loadMailboxNotificationPrompted().catch(() => false);
    if (alreadyPrompted) {
      promptedInMemory = true;
      return;
    }
    promptedInMemory = true;
    await markMailboxNotificationPrompted().catch(() => undefined);
    const existing = await Notifications.getPermissionsAsync().catch(() => null);
    if (existing?.granted) return;
    const exit = await runtime.runPromiseExit(requestAgentNotificationPermission);
    if (Exit.isSuccess(exit) && exit.value.type === "granted" && hasCloudPublicConfig()) {
      void runtime.runPromiseExit(refreshAgentAwarenessRegistration());
    }
  })().finally(() => {
    if (promptInFlight === run) promptInFlight = null;
  });
  promptInFlight = run;
  return run;
}

async function resolvePushToken(observedToken: string | null): Promise<string | null> {
  if (observedToken !== null) return observedToken;
  const permission = await Notifications.getPermissionsAsync().catch(() => null);
  if (!permission?.granted) return null;
  try {
    return (await readNativePushToken()) ?? getCachedNativePushToken();
  } catch {
    return getCachedNativePushToken();
  }
}

async function runSyncPass(
  generation: number,
  options: { readonly force: boolean; readonly observedToken: string | null },
): Promise<void> {
  const apsEnvironment = resolveIosMailApsEnvironment();
  if (!mailDeviceRegistrationSupport(Platform.OS, apsEnvironment).supported || !apsEnvironment) {
    return;
  }
  const bundleId = Constants.expoConfig?.ios?.bundleIdentifier?.trim() ?? "";

  const initialTargets = appAtomRegistry.get(connectedMailboxTargetsAtom);
  pruneDisconnectedEnvironments(initialTargets);
  syncingNow = true;
  publishCurrentState(initialTargets);
  const registerableInitial = initialTargets.filter((target) => target.canRegister);
  if (registerableInitial.length === 0) {
    syncingNow = false;
    publishCurrentState(initialTargets);
    return;
  }

  try {
    const deviceId = await ensureDeviceIdLoaded();
    if (generation !== syncGeneration || deviceId === null) return;
    if (!isValidMailBundleId(bundleId)) return;

    if (!options.force) {
      await ensureFirstMailboxPermissionPrompt();
      if (generation !== syncGeneration) return;
    }

    const token = await resolvePushToken(options.observedToken);
    if (generation !== syncGeneration) return;
    if (token === null || !isValidApnsDeviceToken(token)) {
      return;
    }

    cachedRegistrations = await loadMailboxDeviceRegistrations().catch(() => cachedRegistrations);
    if (generation !== syncGeneration) return;

    const latestTargets = appAtomRegistry.get(connectedMailboxTargetsAtom);
    pruneDisconnectedEnvironments(latestTargets);
    const desired = {
      name: normalizeMailDeviceName(Constants.deviceName),
      token: token.toLowerCase(),
      environment: apsEnvironment,
      bundleId,
    };
    const now = Date.now();
    const quiet = { reportFailure: false, reportDefect: false };

    for (const target of latestTargets) {
      if (generation !== syncGeneration) return;
      if (!target.canRegister) continue;
      const envKey = String(target.environmentId);
      const envState = runtimeStateFor(target.environmentId);
      const listed = target.notifications.devices.some(
        (device) => device.kind === "iphone" && device.id === deviceId,
      );
      if (listed) envState.awaitingListing = false;

      const saved = cachedRegistrations[envKey] ?? null;
      const decision = decideMailDeviceSyncAction({
        deviceId,
        sessionId: target.sessionId,
        notifications: target.notifications,
        saved,
        awaitingServerListing: envState.awaitingListing,
        desired,
        lastSentForMissingToken: envState.lastSentForMissingToken,
        now,
        force: options.force,
      });

      if (decision.kind !== "register") {
        continue;
      }

      clearRetry(envState);
      const result = await runAtomCommand(
        appAtomRegistry,
        registerMailDevice,
        {
          environmentId: target.environmentId,
          input: {
            kind: "iphone",
            id: deviceId,
            name: desired.name,
            token: Redacted.make(desired.token),
            environment: desired.environment,
            bundleId: desired.bundleId,
          },
        },
        quiet,
      );
      if (generation !== syncGeneration) return;

      if (result._tag === "Success") {
        envState.failures = 0;
        envState.awaitingListing = !listed;
        if (decision.reason === "missing-token") {
          envState.lastSentForMissingToken = desired.token;
        } else if (listed) {
          envState.lastSentForMissingToken = null;
        }
        const nextRecord: MailboxDeviceRegistrationRecord = {
          sessionId: target.sessionId,
          token: desired.token,
          environment: desired.environment,
          bundleId: desired.bundleId,
          name: desired.name,
          registeredAt: Date.now(),
        };
        cachedRegistrations = { ...cachedRegistrations, [envKey]: nextRecord };
        await saveMailboxDeviceRegistration(envKey, nextRecord).catch(() => undefined);
      } else if (envState.failures < MAX_REGISTER_RETRIES) {
        const delayMs = RETRY_BASE_MS * 2 ** envState.failures;
        envState.failures += 1;
        envState.retryTimer = setTimeout(() => {
          envState.retryTimer = null;
          scheduleSync({ force: options.force, observedToken: null });
        }, delayMs);
      }
    }
  } finally {
    if (generation === syncGeneration) {
      syncingNow = false;
      publishCurrentState();
    }
  }
}

function scheduleSync(options: {
  readonly force: boolean;
  readonly observedToken: string | null;
}): Promise<void> {
  if (queuedSync === null) {
    queuedSync = { force: options.force, observedToken: options.observedToken };
  } else {
    queuedSync = {
      force: queuedSync.force || options.force,
      observedToken: options.observedToken ?? queuedSync.observedToken,
    };
  }
  if (activeSync !== null) return activeSync;
  const generation = syncGeneration;
  const pump = async () => {
    while (queuedSync !== null && generation === syncGeneration) {
      const next = queuedSync;
      queuedSync = null;
      await runSyncPass(generation, next);
    }
  };
  const run = pump().finally(() => {
    if (activeSync === run) activeSync = null;
    if (queuedSync !== null && generation === syncGeneration) {
      void scheduleSync(queuedSync);
    }
  });
  activeSync = run;
  return run;
}

export function refreshMailDeviceRegistration(options?: {
  readonly force?: boolean;
}): Promise<void> {
  const apsEnvironment = resolveIosMailApsEnvironment();
  if (!mailDeviceRegistrationSupport(Platform.OS, apsEnvironment).supported) {
    return Promise.resolve();
  }
  for (const state of envRuntimeStates.values()) {
    state.awaitingListing = false;
    state.lastSentForMissingToken = null;
    state.failures = 0;
  }
  return scheduleSync({ force: options?.force === true, observedToken: null });
}

export async function setMailDeviceEnabledOnConnectedMailboxes(
  enabled: boolean,
  environmentIds?: ReadonlyArray<EnvironmentId>,
): Promise<{ readonly ok: boolean; readonly error: unknown }> {
  const deviceId = await ensureDeviceIdLoaded();
  if (deviceId === null) {
    return { ok: false, error: null };
  }
  const targets = appAtomRegistry.get(connectedMailboxTargetsAtom);
  const requested = environmentIds === undefined ? null : new Set(environmentIds);
  const writable = targets.filter(
    (target) => target.canToggle && (requested === null || requested.has(target.environmentId)),
  );
  if (writable.length === 0) {
    return { ok: true, error: null };
  }
  updatingNow = true;
  publishCurrentState(targets);
  let firstError: unknown = null;
  let failed = false;
  try {
    const quiet = { reportFailure: false, reportDefect: false };
    const results = await Promise.all(
      writable.map((target) =>
        runAtomCommand(
          appAtomRegistry,
          setMailDeviceEnabled,
          { environmentId: target.environmentId, input: { id: deviceId, enabled } },
          quiet,
        ),
      ),
    );
    for (const result of results) {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        failed = true;
        if (firstError === null) firstError = squashAtomCommandFailure(result);
      }
    }
    if (enabled && !failed) {
      const hasUnlisted = targets.some(
        (target) =>
          target.canRegister &&
          !target.notifications.devices.some(
            (device) => device.kind === "iphone" && device.id === deviceId,
          ),
      );
      if (hasUnlisted) {
        await refreshMailDeviceRegistration({ force: true });
      }
    }
  } finally {
    updatingNow = false;
    publishCurrentState();
  }
  return { ok: !failed, error: firstError };
}

export function installMailDeviceRegistration(): () => void {
  const apsEnvironment = resolveIosMailApsEnvironment();
  if (!mailDeviceRegistrationSupport(Platform.OS, apsEnvironment).supported) {
    return () => {};
  }
  if (installed) return () => {};
  installed = true;
  syncGeneration += 1;

  void ensureDeviceIdLoaded();

  const unsubscribeTargets = appAtomRegistry.subscribe(
    connectedMailboxTargetsAtom,
    (targets) => {
      publishCurrentState(targets);
      void scheduleSync({ force: false, observedToken: null });
    },
    { immediate: true },
  );

  const unsubscribeToken = subscribeNativePushToken((token) => {
    for (const state of envRuntimeStates.values()) {
      state.awaitingListing = false;
      state.lastSentForMissingToken = null;
    }
    void scheduleSync({ force: false, observedToken: token });
  });

  const appStateSubscription = AppState.addEventListener("change", (nextState) => {
    if (nextState !== "active") return;
    for (const state of envRuntimeStates.values()) {
      state.awaitingListing = false;
      state.lastSentForMissingToken = null;
      state.failures = 0;
    }
    void scheduleSync({ force: false, observedToken: null });
  });

  return () => {
    installed = false;
    syncGeneration += 1;
    queuedSync = null;
    activeSync = null;
    syncingNow = false;
    updatingNow = false;
    cachedDeviceId = null;
    deviceIdLoadInFlight = null;
    unsubscribeTargets();
    unsubscribeToken();
    appStateSubscription.remove();
    for (const state of envRuntimeStates.values()) clearRetry(state);
    envRuntimeStates.clear();
    emitState(DEFAULT_REGISTRATION_STATE);
  };
}
