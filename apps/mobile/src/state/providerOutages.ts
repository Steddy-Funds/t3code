import { useAtomValue } from "@effect/atom-react";
import {
  dismissUserNotices,
  settleUserNoticeDismissals,
  userNotices,
} from "@t3tools/client-runtime/gateway-logins";
import {
  type OutageFormat,
  type OutageLanguage,
  type OutageDismissals,
  outageChecks,
  type StandingOutage,
} from "@t3tools/client-runtime/provider-outages";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react-native";
import { useState } from "react";

import { useNowMinuteMs } from "../lib/clock";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

const NO_DISMISSALS: OutageDismissals = [];
const JUST_CHECKED_MS = 60_000;

export function useOutageLanguage(): OutageLanguage {
  return { language: useLocale(), resolve: useMessages() };
}

export function useOutageFormat(): OutageFormat {
  const language = useOutageLanguage();
  const now = useNowMinuteMs();
  const locale = language.language;
  return {
    ...language,
    now,
    locale,
    formatTime: (iso) =>
      new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }),
  };
}

export function useOutageNotices() {
  const machines = useAtomValue(environmentPresentations.outageMachinesAtom);
  const causes = useAtomValue(environmentPresentations.outageCausesAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const notices = AsyncResult.isSuccess(preferences)
    ? userNotices(machines, causes, preferences.value.providerOutageDismissals ?? NO_DISMISSALS)
    : [];
  return {
    notices,
    dismiss: () =>
      void savePreferences({
        transform: (current) => ({
          providerOutageDismissals: dismissUserNotices(
            current.providerOutageDismissals ?? NO_DISMISSALS,
            notices,
            machines,
          ),
        }),
      }),
  };
}

const settledDismissalsAtom = Atom.make((get): OutageDismissals | null => {
  const preferences = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return null;
  const dismissals = preferences.value.providerOutageDismissals ?? NO_DISMISSALS;
  if (dismissals.length === 0) return null;
  const settled = settleUserNoticeDismissals(
    dismissals,
    get(environmentPresentations.outageCausesAtom),
    get(environmentPresentations.outageMachinesAtom),
  );
  return settled === dismissals ? null : settled;
}).pipe(Atom.withLabel("mobile-settled-outage-dismissals"));

export function installOutageDismissalSettling(): () => void {
  return appAtomRegistry.subscribe(
    settledDismissalsAtom,
    (settled) => {
      if (settled === null) return;
      void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
        transform: (current) => ({
          providerOutageDismissals: settleUserNoticeDismissals(
            current.providerOutageDismissals ?? NO_DISMISSALS,
            appAtomRegistry.get(environmentPresentations.outageCausesAtom),
            appAtomRegistry.get(environmentPresentations.outageMachinesAtom),
          ),
        }),
      });
    },
    { immediate: true },
  );
}

export function useOutageCheck(standing: ReadonlyArray<StandingOutage>) {
  const now = useNowMinuteMs();
  const checkProviderOutages = useAtomCommand(serverEnvironment.checkProviderOutages);
  const permitted = useEnvironmentsWithScope(standing, AuthOrchestrationOperateScope);
  const [checking, setChecking] = useState(false);
  const [stillOutAt, setStillOutAt] = useState<number | null>(null);
  const checks = outageChecks(standing).filter(({ environmentId }) => permitted.has(environmentId));

  const check = async () => {
    if (checking || checks.length === 0) return;
    setChecking(true);
    const results = await Promise.all(checks.map((target) => checkProviderOutages(target)));
    setChecking(false);
    const answered = results.every((result) => result._tag === "Success");
    const stillOut = results.some(
      (result) => result._tag === "Success" && result.value.outages.length > 0,
    );
    setStillOutAt(answered && stillOut ? Date.now() : null);
  };

  return {
    check,
    checking,
    canCheck: checks.length > 0,
    checkedJustNow: !checking && stillOutAt !== null && now - stillOutAt < JUST_CHECKED_MS,
  };
}

export type OutageCheck = ReturnType<typeof useOutageCheck>;
