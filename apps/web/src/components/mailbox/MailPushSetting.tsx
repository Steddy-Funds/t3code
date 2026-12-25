import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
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
  type MailPushUnavailableReason,
} from "../../mailboxPush";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/settingsLayout";
import { Switch } from "../ui/switch";

function unavailableMessage(reason: MailPushUnavailableReason, gt: ReturnType<typeof useGT>): string {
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
  const stableFetchPushKey = useStableCallback(fetchPushKey);
  const registerPush = useAtomCommand(mailboxPushSubscribeCommand, { reportFailure: false });
  const unregisterPush = useAtomCommand(mailboxPushUnsubscribeCommand, { reportFailure: false });
  const [availability, setAvailability] = useState(() => getMailPushAvailability());
  const [subscribed, setSubscribed] = useState(false);
  const [loading, setLoading] = useState(availability.available);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const cachedKeyRef = useRef<{ readonly environmentId: EnvironmentId; readonly key: string } | null>(
    null,
  );

  const canOperate = environmentId !== null && canSubscribe && canUnsubscribe;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads browser push subscription and prefetches VAPID key for iOS gesture timing
  useEffect(() => {
    let active = true;
    const current = getMailPushAvailability();
    setAvailability(current);
    if (!current.available) {
      setSubscribed(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    void getMailPushSubscription().then((existing) => {
      if (!active) return;
      setSubscribed(existing !== null);
      setLoading(false);
    });
    if (
      environmentId !== null &&
      canSubscribe &&
      cachedKeyRef.current?.environmentId !== environmentId
    ) {
      void stableFetchPushKey({ environmentId, input: {} }).then((result) => {
        if (!active || result._tag !== "Success") return;
        cachedKeyRef.current = { environmentId, key: result.value.publicKey };
      });
    }
    return () => {
      active = false;
    };
  }, [canSubscribe, environmentId, stableFetchPushKey]);

  const handleToggle = async (nextChecked: boolean) => {
    if (environmentId === null || busy) return;
    setErrorMessage(null);
    setBusy(true);
    if (nextChecked) {
      const turnOnFallback = gt`Couldn't turn on notifications.`;
      const outcome = await settlePromise(() =>
        subscribeMailPush({
          getPublicKey: async () => {
            if (cachedKeyRef.current?.environmentId === environmentId) {
              return cachedKeyRef.current.key;
            }
            const keyResult = await fetchPushKey({ environmentId, input: {} });
            if (keyResult._tag !== "Success") {
              const message = commandErrorText(keyResult, turnOnFallback, resolve);
              throw new Error(message ?? turnOnFallback);
            }
            cachedKeyRef.current = { environmentId, key: keyResult.value.publicKey };
            return keyResult.value.publicKey;
          },
          register: async (subscription) => {
            const result = await registerPush({ environmentId, input: subscription });
            if (result._tag !== "Success") {
              const message = commandErrorText(result, turnOnFallback, resolve);
              throw new Error(message ?? turnOnFallback);
            }
          },
        }),
      );
      setBusy(false);
      if (outcome._tag === "Failure") {
        setAvailability(getMailPushAvailability());
        setErrorMessage(
          outcome.error instanceof Error ? outcome.error.message : turnOnFallback,
        );
        return;
      }
      if (outcome.value.status === "subscribed") {
        setSubscribed(true);
        setAvailability({ available: true });
      } else if (outcome.value.status === "unavailable") {
        setSubscribed(false);
        setAvailability({ available: false, reason: outcome.value.reason });
      } else {
        setSubscribed(false);
      }
      return;
    }

    const turnOffFallback = gt`Couldn't turn off notifications.`;
    const outcome = await settlePromise(() =>
      unsubscribeMailPush({
        unregister: async (input) => {
          const result = await unregisterPush({ environmentId, input });
          if (result._tag !== "Success") {
            const message = commandErrorText(result, turnOffFallback, resolve);
            throw new Error(message ?? turnOffFallback);
          }
        },
      }),
    );
    setBusy(false);
    if (outcome._tag === "Failure") {
      setErrorMessage(
        outcome.error instanceof Error ? outcome.error.message : turnOffFallback,
      );
      return;
    }
    setSubscribed(false);
  };

  const blockerMessage = !availability.available
    ? unavailableMessage(availability.reason, gt)
    : environmentId !== null && !canOperate
      ? gt`This connection can't change notifications on this machine.`
      : null;

  const status =
    errorMessage !== null ? (
      <span role="alert" className="text-destructive">
        {errorMessage}
      </span>
    ) : (
      blockerMessage ?? undefined
    );

  return (
    <SettingsRow
      title={gt`Notify me`}
      status={status}
      control={
        <Switch
          aria-label={gt`Notify me`}
          checked={subscribed}
          disabled={!availability.available || !canOperate || loading || busy}
          onCheckedChange={(checked) => void handleToggle(Boolean(checked))}
        />
      }
    />
  );
}
