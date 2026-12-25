import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import {
  dismissUserNotices,
  settleUserNoticeDismissals,
  userNotices,
} from "@t3tools/client-runtime/gateway-logins";
import {
  type OutageFormat,
  type OutageLanguage,
  outageChecks,
  type StandingOutage,
} from "@t3tools/client-runtime/provider-outages";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";
import { useState, useSyncExternalStore } from "react";

import { useFormattingLocale, useLocale, useMessages } from "../i18n/messages.ts";
import { environmentPresentations } from "./environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { environmentOperateScopesAtom } from "./threadList.ts";

const JUST_CHECKED_MS = 60_000;

function useNowMinuteMs(): number {
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  return Date.parse(`${minute}:00Z`);
}

export function useOutageLanguage(): OutageLanguage {
  return { language: useLocale(), resolve: useMessages() };
}

export function useOutageFormat(): OutageFormat {
  const language = useOutageLanguage();
  const locale = useFormattingLocale();
  const now = useNowMinuteMs();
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
  const loaded = useAtomValue(preferencesLoadedAtom);
  const dismissals = useAtomValue(
    preferencesAtom,
    (preferences) => preferences.providerOutageDismissals,
  );
  const notices = loaded ? userNotices(machines, causes, dismissals) : [];
  return {
    notices,
    dismiss: () =>
      void savePreferences({
        providerOutageDismissals: dismissUserNotices(
          readPreferences().providerOutageDismissals,
          notices,
          machines,
        ),
      }),
  };
}

const settledDismissalsAtom = Atom.make((get) => {
  if (!get(preferencesLoadedAtom)) return null;
  const dismissals = get(preferencesAtom).providerOutageDismissals;
  if (dismissals.length === 0) return null;
  const settled = settleUserNoticeDismissals(
    dismissals,
    get(environmentPresentations.outageCausesAtom),
    get(environmentPresentations.outageMachinesAtom),
  );
  return settled === dismissals ? null : settled;
}).pipe(Atom.withLabel("nitro:settled-outage-dismissals"));

export function installOutageDismissalSettling(): () => void {
  return appAtomRegistry.subscribe(
    settledDismissalsAtom,
    (settled) => {
      if (settled !== null) void savePreferences({ providerOutageDismissals: settled });
    },
    { immediate: true },
  );
}

export function useOutageCheck(standing: ReadonlyArray<StandingOutage>) {
  const now = useNowMinuteMs();
  const scopes = useAtomValue(environmentOperateScopesAtom);
  const [checking, setChecking] = useState(false);
  const [stillOutAt, setStillOutAt] = useState<number | null>(null);
  const checks = outageChecks(standing).filter(
    ({ environmentId }) => scopes.get(environmentId)?.canOperate === true,
  );

  const check = async () => {
    if (checking || checks.length === 0) return;
    setChecking(true);
    const results = await Promise.all(
      checks.map((target) =>
        runAtomCommand(appAtomRegistry, serverEnvironment.checkProviderOutages, target),
      ),
    );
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
