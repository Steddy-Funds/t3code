import { useAtomValue } from "@effect/atom-react";
import {
  dismissUserNotices,
  settleUserNoticeDismissals,
  userNotices,
} from "@t3tools/client-runtime/gateway-logins";
import {
  type OutageFormat,
  type OutageLanguage,
  OutageDismissals,
  outageChecks,
  type StandingOutage,
} from "@t3tools/client-runtime/provider-outages";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useLocale, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { useNowMinuteMs } from "../hooks/useNowMinute";
import { useClientSettings } from "../hooks/useSettings";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { formatShortTimestamp } from "../timestampFormat";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { useEnvironmentsWithScope } from "./session";
import { useAtomCommand } from "./use-atom-command";

const DISMISSALS_KEY = "t3code:provider-outage-dismissals";
const NO_DISMISSALS: OutageDismissals = [];
const JUST_CHECKED_MS = 60_000;

const useOutageDismissals = () => useLocalStorage(DISMISSALS_KEY, NO_DISMISSALS, OutageDismissals);

export function useOutageLanguage(): OutageLanguage {
  return { language: useLocale(), resolve: useMessages() };
}

export function useOutageFormat(): OutageFormat {
  const language = useOutageLanguage();
  const now = useNowMinuteMs();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return {
    ...language,
    now,
    locale,
    formatTime: (iso) => formatShortTimestamp(iso, timestampFormat, locale),
  };
}

export function useOutageNotices() {
  const machines = useAtomValue(environmentPresentations.outageMachinesAtom);
  const causes = useAtomValue(environmentPresentations.outageCausesAtom);
  const [dismissals, setDismissals] = useOutageDismissals();
  const notices = userNotices(machines, causes, dismissals);
  return {
    notices,
    dismiss: () => setDismissals((current) => dismissUserNotices(current, notices, machines)),
  };
}

export function useSettledOutageDismissals() {
  const machines = useAtomValue(environmentPresentations.outageMachinesAtom);
  const causes = useAtomValue(environmentPresentations.outageCausesAtom);
  const [dismissals, setDismissals] = useOutageDismissals();
  const settled = settleUserNoticeDismissals(dismissals, causes, machines);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves which dismissals still stand when a machine reports that an outage spread or ended
  useEffect(() => {
    if (settled !== dismissals) setDismissals(settled);
  });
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
