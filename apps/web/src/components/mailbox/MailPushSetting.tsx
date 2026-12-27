import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MailPushSubscription,
  MailPushUnsubscribeInput,
} from "@t3tools/contracts";
import { type M, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  getMailPushAvailability,
  mailboxPushKeyCommand,
  mailboxPushSubscribeCommand,
  mailboxPushUnsubscribeCommand,
  subscribeMailPush,
  syncExistingMailPushSubscription,
  unsubscribeMailPush,
  type MailPushEnvironment,
  type MailPushUnavailableReason,
} from "../../mailboxPush";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/settingsLayout";
import { Switch } from "../ui/switch";

function unavailableMessage(
  reason: MailPushUnavailableReason,
  gt: ReturnType<typeof useGT>,
): string {
  switch (reason) {
    case "no_https":
      return gt`Open T3 Code over HTTPS to turn on notifications.`;
    case "not_home_screen":
      return gt`Add T3 Code to your Home Screen, then open it from there.`;
    case "permission_denied":
      return gt`Notifications are blocked. Allow them in your browser or system settings.`;
    case "unsupported":
      return gt`This browser doesn't support push notifications.`;
  }
}

function commandErrorText<A, E>(
  result: AtomCommandResult<A, E>,
  fallback: string,
  resolve: M,
): string | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? (thrownErrorMessage(error, resolve) ?? error.message) : fallback;
}

interface MailPushSettingControlProps {
  readonly existingOnly?: boolean;
  readonly id?: string;
  readonly title?: string;
  readonly connected?: boolean;
  readonly canOperate: boolean;
  readonly hasEnvironment: boolean;
  readonly cacheKey: string | null;
  readonly getPublicKey: () => Promise<string>;
  readonly register: (subscription: MailPushSubscription) => Promise<void>;
  readonly unregister: (input: MailPushUnsubscribeInput) => Promise<void>;
  readonly env?: MailPushEnvironment;
}

export function MailPushSettingControl({
  existingOnly = false,
  id,
  title,
  connected = true,
  canOperate,
  hasEnvironment,
  cacheKey,
  getPublicKey,
  register,
  unregister,
  env,
}: MailPushSettingControlProps) {
  const gt = useGT();
  const label = title ?? gt`Notify me`;
  const effectiveCanOperate = canOperate && connected;
  const stableGetPublicKey = useStableCallback(getPublicKey);
  const stableRegister = useStableCallback(register);
  const [availability, setAvailability] = useState(() => getMailPushAvailability(env));
  const [subscriptionState, setSubscriptionState] = useState<{
    readonly key: string | null;
    readonly ready: boolean;
    readonly subscribed: boolean;
  }>(() => ({ key: cacheKey, ready: false, subscribed: false }));
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const cachedKeyRef = useRef<{
    readonly cacheKey: string;
    readonly key: string;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- verifies browser push key, re-registers on match, and prefetches VAPID key for iOS gesture timing
  useEffect(() => {
    if (!availability.available || !effectiveCanOperate) return;
    let active = true;
    const fetchKey = async () => {
      if (cacheKey !== null && cachedKeyRef.current?.cacheKey === cacheKey) {
        return cachedKeyRef.current.key;
      }
      const key = await stableGetPublicKey();
      if (active && cacheKey !== null) {
        cachedKeyRef.current = { cacheKey, key };
      }
      return key;
    };
    void settlePromise(() =>
      syncExistingMailPushSubscription({
        getPublicKey: fetchKey,
        register: stableRegister,
        ...(env === undefined ? {} : { env }),
      }),
    ).then((result) => {
      if (!active) return;
      if (result._tag !== "Success") {
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
        return;
      }
      const outcome = result.value;
      if (outcome.status === "synced") {
        if (cacheKey !== null) {
          cachedKeyRef.current = { cacheKey, key: outcome.publicKey };
        }
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: true });
        return;
      }
      if (outcome.status === "mismatch") {
        if (cacheKey !== null) {
          cachedKeyRef.current = { cacheKey, key: outcome.publicKey };
        }
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
        return;
      }
      if (outcome.status === "unavailable") {
        setAvailability({ available: false, reason: outcome.reason });
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
        return;
      }
      setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
      if (!existingOnly && cacheKey !== null && cachedKeyRef.current?.cacheKey !== cacheKey) {
        void settlePromise(fetchKey);
      }
    });
    return () => {
      active = false;
    };
  }, [
    availability.available,
    cacheKey,
    effectiveCanOperate,
    existingOnly,
    env,
    stableGetPublicKey,
    stableRegister,
  ]);

  const activeState =
    availability.available && effectiveCanOperate && subscriptionState.key === cacheKey
      ? subscriptionState
      : { ready: !availability.available || !effectiveCanOperate, subscribed: false };

  const handleToggle = async (nextChecked: boolean) => {
    if (!effectiveCanOperate || busy) return;
    setErrorMessage(null);
    setBusy(true);
    if (nextChecked) {
      const turnOnFallback = gt`Couldn't turn on notifications.`;
      const outcome = await settlePromise(() =>
        subscribeMailPush({
          getPublicKey: async () => {
            if (cacheKey !== null && cachedKeyRef.current?.cacheKey === cacheKey) {
              return cachedKeyRef.current.key;
            }
            const key = await getPublicKey();
            if (cacheKey !== null) {
              cachedKeyRef.current = { cacheKey, key };
            }
            return key;
          },
          register,
          ...(env === undefined ? {} : { env }),
        }),
      );
      setBusy(false);
      if (outcome._tag === "Failure") {
        setAvailability(getMailPushAvailability(env));
        const failure = squashAtomCommandFailure(outcome);
        setErrorMessage(failure instanceof Error ? failure.message : turnOnFallback);
        return;
      }
      if (outcome.value.status === "subscribed") {
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: true });
        setAvailability({ available: true });
      } else if (outcome.value.status === "unavailable") {
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
        setAvailability({ available: false, reason: outcome.value.reason });
      } else {
        setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
      }
      return;
    }

    const turnOffFallback = gt`Couldn't turn off notifications.`;
    const outcome = await settlePromise(() =>
      unsubscribeMailPush({
        unregister,
        ...(env === undefined ? {} : { env }),
      }),
    );
    setBusy(false);
    if (outcome._tag === "Failure") {
      const failure = squashAtomCommandFailure(outcome);
      setErrorMessage(failure instanceof Error ? failure.message : turnOffFallback);
      return;
    }
    setSubscriptionState({ key: cacheKey, ready: true, subscribed: false });
  };

  if (existingOnly && !activeState.subscribed) return null;

  const blockerMessage = !availability.available
    ? unavailableMessage(availability.reason, gt)
    : !connected
      ? gt`The mailbox machine can't be reached.`
      : hasEnvironment && !canOperate
        ? gt`This connection can't change notifications on this machine.`
        : null;

  const status =
    errorMessage !== null ? (
      <span role="alert" className="text-destructive">
        {errorMessage}
      </span>
    ) : (
      (blockerMessage ?? undefined)
    );

  return (
    <SettingsRow
      id={id}
      title={label}
      status={status}
      control={
        <Switch
          aria-label={label}
          checked={availability.available && activeState.subscribed}
          disabled={!availability.available || !effectiveCanOperate || !activeState.ready || busy}
          onCheckedChange={(checked) => void handleToggle(Boolean(checked))}
        />
      }
    />
  );
}

export function MailPushSetting({
  existingOnly = false,
  id,
  title,
  connected = true,
  environmentId,
  env,
}: {
  readonly existingOnly?: boolean;
  readonly id?: string;
  readonly title?: string;
  readonly connected?: boolean;
  readonly environmentId: EnvironmentId | null;
  readonly env?: MailPushEnvironment;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const canSubscribe = useAtomValue(mailboxPushSubscribeCommand.permissionAtom(environmentId));
  const canUnsubscribe = useAtomValue(mailboxPushUnsubscribeCommand.permissionAtom(environmentId));
  const fetchPushKey = useAtomCommand(mailboxPushKeyCommand, { reportFailure: false });
  const registerPush = useAtomCommand(mailboxPushSubscribeCommand, { reportFailure: false });
  const unregisterPush = useAtomCommand(mailboxPushUnsubscribeCommand, { reportFailure: false });
  const canOperate = environmentId !== null && canSubscribe && canUnsubscribe;
  const turnOnFallback = gt`Couldn't turn on notifications.`;
  const turnOffFallback = gt`Couldn't turn off notifications.`;

  return (
    <MailPushSettingControl
      existingOnly={existingOnly}
      {...(id === undefined ? {} : { id })}
      {...(title === undefined ? {} : { title })}
      connected={connected}
      canOperate={canOperate}
      hasEnvironment={environmentId !== null}
      cacheKey={environmentId}
      {...(env === undefined ? {} : { env })}
      getPublicKey={async () => {
        if (environmentId === null) throw new Error(turnOnFallback);
        const result = await fetchPushKey({ environmentId, input: {} });
        if (result._tag !== "Success") {
          throw new Error(commandErrorText(result, turnOnFallback, resolve) ?? turnOnFallback);
        }
        return result.value.publicKey;
      }}
      register={async (subscription) => {
        if (environmentId === null) throw new Error(turnOnFallback);
        const result = await registerPush({ environmentId, input: subscription });
        if (result._tag !== "Success") {
          throw new Error(commandErrorText(result, turnOnFallback, resolve) ?? turnOnFallback);
        }
      }}
      unregister={async (input) => {
        if (environmentId === null) throw new Error(turnOffFallback);
        const result = await unregisterPush({ environmentId, input });
        if (result._tag !== "Success") {
          throw new Error(commandErrorText(result, turnOffFallback, resolve) ?? turnOffFallback);
        }
      }}
    />
  );
}
