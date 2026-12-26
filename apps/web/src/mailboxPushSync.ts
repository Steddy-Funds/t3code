import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type MailPushSubscription,
} from "@t3tools/contracts";
import { AsyncResult, type Atom, type AtomRegistry } from "effect/reactivity";

import {
  getMailPushAvailability,
  mailboxPushKeyCommand,
  mailboxPushSubscribeCommand,
  readMailPushEnvironment,
  syncExistingMailPushSubscription,
  syncMailAppBadge,
  type MailAppBadgeNavigator,
  type MailPushEnvironment,
} from "./mailboxPush";
import { mailboxEnvironmentIdAtom, mailboxStateAtom, type MailboxState } from "./state/mailbox";
import { environmentPresentations } from "./state/presentation";
import { environmentSession, sessionHasScope } from "./state/session";

interface MailboxPushSyncOptions {
  readonly mailboxStateAtom?: Atom.Atom<MailboxState>;
  readonly mailboxEnvironmentIdAtom?: Atom.Atom<EnvironmentId | null>;
  readonly connectionPhaseAtom?: (environmentId: EnvironmentId) => Atom.Atom<string | null>;
  readonly sessionAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<{ readonly sessionId: string | null; readonly canSync: boolean }>;
  readonly getEnvironment?: () => MailPushEnvironment;
  readonly badge?: {
    readonly navigator?: MailAppBadgeNavigator;
    readonly isDesktopApp?: boolean;
  };
  readonly getPublicKey?: (environmentId: EnvironmentId) => Promise<string>;
  readonly register?: (
    environmentId: EnvironmentId,
    subscription: MailPushSubscription,
  ) => Promise<void>;
}

export function startMailboxPushSync(
  registry: AtomRegistry.AtomRegistry,
  options?: MailboxPushSyncOptions,
): () => void {
  const stateAtom = options?.mailboxStateAtom ?? mailboxStateAtom;
  const envIdAtom = options?.mailboxEnvironmentIdAtom ?? mailboxEnvironmentIdAtom;
  const getEnvironment = options?.getEnvironment ?? readMailPushEnvironment;
  const getPublicKey =
    options?.getPublicKey ??
    (async (environmentId: EnvironmentId) => {
      const result = await runAtomCommand(
        registry,
        mailboxPushKeyCommand,
        { environmentId, input: {} },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag !== "Success") {
        throw new Error("Could not fetch mailbox push key.");
      }
      return result.value.publicKey;
    });
  const register =
    options?.register ??
    (async (environmentId: EnvironmentId, subscription: MailPushSubscription) => {
      const result = await runAtomCommand(
        registry,
        mailboxPushSubscribeCommand,
        { environmentId, input: subscription },
        { reportFailure: false, reportDefect: false },
      );
      if (result._tag !== "Success") {
        throw new Error("Could not register mailbox push subscription.");
      }
    });

  let disposed = false;
  let lastAppliedBadge: number | null = null;
  let syncedKey: string | null = null;
  let inFlightKey: string | null = null;
  let unsubscribeConnection = () => {};
  let unsubscribeSession = () => {};

  const unsubscribeMailbox = registry.subscribe(
    stateAtom,
    (mailbox) => {
      if (mailbox.state !== "ready") return;
      const openCount = Math.max(0, Math.trunc(mailbox.view.counts.open));
      if (openCount === lastAppliedBadge) return;
      lastAppliedBadge = openCount;
      void syncMailAppBadge(openCount, options?.badge);
    },
    { immediate: true },
  );

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible" && lastAppliedBadge !== null) {
      void syncMailAppBadge(lastAppliedBadge, options?.badge);
    }
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const readConnectionPhase = (environmentId: EnvironmentId): string | null =>
    options?.connectionPhaseAtom !== undefined
      ? registry.get(options.connectionPhaseAtom(environmentId))
      : (registry.get(environmentPresentations.connectionAtom(environmentId))?.phase ?? null);

  const readSession = (
    environmentId: EnvironmentId,
  ): { readonly sessionId: string | null; readonly canSync: boolean } => {
    if (options?.sessionAtom !== undefined) {
      return registry.get(options.sessionAtom(environmentId));
    }
    const result = registry.get(environmentSession.sessionStateAtom(environmentId));
    const session = AsyncResult.getOrElse(result, () => null);
    return {
      sessionId: session?.sessionId ?? null,
      canSync:
        sessionHasScope(result, AuthOrchestrationReadScope) &&
        sessionHasScope(result, AuthOrchestrationOperateScope),
    };
  };

  const maybeSync = (environmentId: EnvironmentId) => {
    if (disposed) return;
    if (readConnectionPhase(environmentId) !== "connected") {
      syncedKey = null;
      inFlightKey = null;
      return;
    }
    const { sessionId, canSync } = readSession(environmentId);
    if (!canSync || sessionId === null) return;
    const syncKey = `${environmentId}\0${sessionId}`;
    if (syncedKey === syncKey || inFlightKey === syncKey) return;
    const env = getEnvironment();
    if (!getMailPushAvailability(env).available) return;
    inFlightKey = syncKey;
    void syncExistingMailPushSubscription({
      getPublicKey: () => getPublicKey(environmentId),
      register: (subscription) => register(environmentId, subscription),
      env,
    }).then(
      () => {
        if (!disposed && inFlightKey === syncKey) {
          syncedKey = syncKey;
          inFlightKey = null;
        }
      },
      () => {
        if (inFlightKey === syncKey) {
          inFlightKey = null;
        }
      },
    );
  };

  const unsubscribeEnvId = registry.subscribe(
    envIdAtom,
    (environmentId) => {
      unsubscribeConnection();
      unsubscribeSession();
      unsubscribeConnection = () => {};
      unsubscribeSession = () => {};
      syncedKey = null;
      inFlightKey = null;
      if (environmentId === null) return;
      unsubscribeConnection =
        options?.connectionPhaseAtom !== undefined
          ? registry.subscribe(options.connectionPhaseAtom(environmentId), () =>
              maybeSync(environmentId),
            )
          : registry.subscribe(environmentPresentations.connectionAtom(environmentId), () =>
              maybeSync(environmentId),
            );
      unsubscribeSession =
        options?.sessionAtom !== undefined
          ? registry.subscribe(options.sessionAtom(environmentId), () => maybeSync(environmentId))
          : registry.subscribe(environmentSession.sessionStateAtom(environmentId), () =>
              maybeSync(environmentId),
            );
      maybeSync(environmentId);
    },
    { immediate: true },
  );

  return () => {
    disposed = true;
    unsubscribeMailbox();
    unsubscribeEnvId();
    unsubscribeConnection();
    unsubscribeSession();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}
