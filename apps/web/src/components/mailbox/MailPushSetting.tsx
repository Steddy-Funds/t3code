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
  getMailPushSubscription,
  mailboxPushKeyCommand,
  mailboxPushSubscribeCommand,
  mailboxPushUnsubscribeCommand,
  subscribeMailPush,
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
  readonly canOperate: boolean;
  readonly hasEnvironment: boolean;
  readonly cacheKey: string | null;
  readonly getPublicKey: () => Promise<string>;
  readonly register: (subscription: MailPushSubscription) => Promise<void>;
  readonly unregister: (input: MailPushUnsubscribeInput) => Promise<void>;
  readonly env?: MailPushEnvironment;
}

export function MailPushSettingControl({
  canOperate,
  hasEnvironment,
  cacheKey,
  getPublicKey,
  register,
  unregister,
  env,
}: MailPushSettingControlProps) {
  const gt = useGT();
  const stableGetPublicKey = useStableCallback(getPublicKey);
  const [availability, setAvailability] = useState(() => getMailPushAvailability(env));
  const [subscriptionState, setSubscriptionState] = useState<{
    readonly ready: boolean;
    readonly subscribed: boolean;
  }>(() => ({ ready: !availability.available, subscribed: false }));
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const cachedKeyRef = useRef<{
    readonly cacheKey: string;
    readonly key: string;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads browser push subscription and prefetches VAPID key for iOS gesture timing
  useEffect(() => {
    if (!availability.available) return;
    let active = true;
    void getMailPushSubscription(env).then((existing) => {
      if (!active) return;
      setSubscriptionState({ ready: true, subscribed: existing !== null });
    });
    if (canOperate && cacheKey !== null && cachedKeyRef.current?.cacheKey !== cacheKey) {
      void settlePromise(() => stableGetPublicKey()).then((result) => {
        if (!active || result._tag !== "Success") return;
        cachedKeyRef.current = { cacheKey, key: result.value };
      });
    }
    return () => {
      active = false;
    };
  }, [availability.available, cacheKey, canOperate, env, stableGetPublicKey]);

  const handleToggle = async (nextChecked: boolean) => {
    if (!canOperate || busy) return;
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
        setSubscriptionState({ ready: true, subscribed: true });
        setAvailability({ available: true });
      } else if (outcome.value.status === "unavailable") {
        setSubscriptionState({ ready: true, subscribed: false });
        setAvailability({ available: false, reason: outcome.value.reason });
      } else {
        setSubscriptionState({ ready: true, subscribed: false });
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
    setSubscriptionState({ ready: true, subscribed: false });
  };

  const blockerMessage = !availability.available
    ? unavailableMessage(availability.reason, gt)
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
      title={gt`Notify me`}
      status={status}
      control={
        <Switch
          aria-label={gt`Notify me`}
          checked={availability.available && subscriptionState.subscribed}
          disabled={!availability.available || !canOperate || !subscriptionState.ready || busy}
          onCheckedChange={(checked) => void handleToggle(Boolean(checked))}
        />
      }
    />
  );
}

/** @public */
export function MailPushSetting({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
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
      canOperate={canOperate}
      hasEnvironment={environmentId !== null}
      cacheKey={environmentId}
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
