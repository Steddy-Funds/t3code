import type { EnvironmentId, GatewayLogin, ProviderDriverKind } from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";

import {
  type Dismissible,
  deservesNotice,
  dismiss,
  dismissOutages,
  firstStart,
  isDismissed,
  type OutageCause,
  outageCountTitle,
  type OutageDismissals,
  type OutageFormat,
  type OutageLanguage,
  type OutageMachine,
  outageMoment,
  type OutageNotice,
  outageNotices,
  outageTitle,
  outageTitleWithMachines,
  settleDismissals,
  settleOutageDismissals,
  type OutageTone,
  vendorNamed,
} from "./providerOutages.ts";

type LoginNeedKind = "sign_in" | "on_hold" | "terms";

export interface LoginNeed extends Dismissible {
  readonly kind: LoginNeedKind;
  readonly host: string;
  readonly vendor: string;
  readonly driver: ProviderDriverKind | null;
  readonly login: string;
  readonly index: string;
  readonly since: string;
  readonly dashboardUrl: string | null;
  readonly silent: boolean;
}

export interface LoginNotice {
  readonly key: string;
  readonly kind: LoginNeedKind;
  readonly tone: OutageTone;
  readonly host: string;
  readonly vendor: string;
  readonly driver: ProviderDriverKind | null;
  readonly dashboardUrl: string | null;
  readonly logins: readonly [LoginNeed, ...LoginNeed[]];
}

export type UserNotice = OutageNotice | LoginNotice;

export const isLoginNotice = (notice: UserNotice): notice is LoginNotice => "logins" in notice;

const KEY_TYPE = "gateway_login";
const isLoginKey = (key: string) => key.startsWith(`["${KEY_TYPE}",`);

const byStart = (left: { readonly since: string }, right: { readonly since: string }) =>
  Date.parse(left.since) - Date.parse(right.since);

function needsOfLogin({
  signInNeededSince,
  hold,
}: GatewayLogin): ReadonlyArray<Pick<LoginNeed, "kind" | "since">> {
  const signIn = signInNeededSince ? [{ kind: "sign_in", since: signInNeededSince } as const] : [];
  const held = hold
    ? [{ kind: hold.reason === "terms" ? "terms" : "on_hold", since: hold.since } as const]
    : [];
  return [...signIn, ...held].sort(byStart);
}

const reportingGateway = (machines: ReadonlyArray<OutageMachine>) =>
  machines.filter(({ connected, gatewayLogins }) => connected && gatewayLogins !== undefined);

function needsReportedBy(environmentId: EnvironmentId, machine: OutageMachine) {
  const { host, dashboardUrl, needingUser } = machine.gatewayLogins!;
  return needingUser.flatMap((login): ReadonlyArray<LoginNeed> => {
    const { name: vendor, driver } = vendorNamed(login.vendor);
    const needs = needsOfLogin(login);
    return needs.map(({ kind, since }, at) => ({
      key: JSON.stringify([KEY_TYPE, host, login.index, kind === "sign_in" ? "sign_in" : "hold"]),
      kind,
      host,
      vendor,
      driver: driver ?? null,
      login: login.maskedLogin,
      index: login.index,
      since,
      dashboardUrl: kind === "sign_in" ? (dashboardUrl ?? null) : null,
      silent: login.switchedOff === true || at < needs.length - 1,
      reports: [{ environmentId, since: Date.parse(since) }],
    }));
  });
}

export function loginNeeds(machines: ReadonlyArray<OutageMachine>): ReadonlyArray<LoginNeed> {
  const needs = new Map<string, LoginNeed>();
  for (const machine of reportingGateway(machines)) {
    for (const need of needsReportedBy(machine.environmentId, machine)) {
      const known = needs.get(need.key);
      needs.set(
        need.key,
        known ? { ...known, reports: [...known.reports, ...need.reports] } : need,
      );
    }
  }
  return [...needs.values()];
}

export const audibleLoginNeeds = (machines: ReadonlyArray<OutageMachine>) =>
  loginNeeds(machines)
    .filter(({ silent }) => !silent)
    .sort(byStart);

const isSaidByOutage = (cause: OutageCause, { kind, host, vendor }: LoginNeed) =>
  kind === "sign_in" &&
  cause.kind === "sign_in" &&
  cause.host === host &&
  cause.names.includes(vendor);

function loginNotices(
  machines: ReadonlyArray<OutageMachine>,
  causes: ReadonlyArray<OutageCause>,
  dismissals: OutageDismissals,
): ReadonlyArray<LoginNotice> {
  const outages = causes.filter(deservesNotice);
  const notices = new Map<string, LoginNotice>();
  for (const need of audibleLoginNeeds(machines)) {
    if (isDismissed(dismissals, need) || outages.some((cause) => isSaidByOutage(cause, need)))
      continue;
    const { kind, host, vendor, driver, dashboardUrl } = need;
    const key = JSON.stringify([KEY_TYPE, kind, host, vendor]);
    const known = notices.get(key);
    notices.set(
      key,
      known
        ? { ...known, logins: [...known.logins, need] }
        : { key, kind, tone: "act", host, vendor, driver, dashboardUrl, logins: [need] },
    );
  }
  return [...notices.values()];
}

const startOf = (notice: UserNotice) =>
  isLoginNotice(notice) ? Date.parse(notice.logins[0].since) : firstStart(notice);

export const userNotices = (
  machines: ReadonlyArray<OutageMachine>,
  causes: ReadonlyArray<OutageCause>,
  dismissals: OutageDismissals,
): ReadonlyArray<UserNotice> =>
  [...outageNotices(causes, dismissals), ...loginNotices(machines, causes, dismissals)].sort(
    (left, right) =>
      Number(right.tone === "act") - Number(left.tone === "act") || startOf(right) - startOf(left),
  );

export function dismissUserNotices(
  dismissals: OutageDismissals,
  notices: ReadonlyArray<UserNotice>,
  machines: ReadonlyArray<OutageMachine>,
): OutageDismissals {
  const outages = notices.flatMap((notice) => (isLoginNotice(notice) ? [] : [notice]));
  const logins = [
    ...notices.filter(isLoginNotice).flatMap((notice) => notice.logins),
    ...audibleLoginNeeds(machines).filter((need) =>
      outages.some((outage) => isSaidByOutage(outage, need)),
    ),
  ];
  return dismiss(dismissOutages(dismissals, outages), logins);
}

export function settleUserNoticeDismissals(
  dismissals: OutageDismissals,
  causes: ReadonlyArray<OutageCause>,
  machines: ReadonlyArray<OutageMachine>,
): OutageDismissals {
  const ofLogins = dismissals.filter(({ cause }) => isLoginKey(cause));
  const ofOutages = dismissals.filter(({ cause }) => !isLoginKey(cause));
  const logins = settleDismissals(ofLogins, loginNeeds(machines), reportingGateway(machines));
  const outages = settleOutageDismissals(ofOutages, causes, machines);
  return logins === ofLogins && outages === ofOutages ? dismissals : [...outages, ...logins];
}

const takesAn = (vendor: string) => /^(?:[aeiou]|xai)/iu.test(vendor);

function loginTitle({ kind, host, vendor, logins }: LoginNotice) {
  const count = logins.length;
  switch (kind) {
    case "sign_in":
      if (count === 1 && takesAn(vendor))
        return msg`An ${{ vendor }} login needs a sign-in at ${{ host }}`;
      return msg`${plural(
        { count },
        {
          one: part`A ${{ vendor }} login needs a sign-in at ${{ host }}`,
          other: part`${{ count }} ${{ vendor }} logins need a sign-in at ${{ host }}`,
        },
      )}`;
    case "on_hold":
      return msg`${plural(
        { count },
        {
          one: part`${{ vendor }} put a login on hold`,
          other: part`${{ vendor }} put ${{ count }} logins on hold`,
        },
      )}`;
    case "terms":
      return msg`${plural(
        { count },
        {
          one: part`${{ vendor }} blocked a login over its terms`,
          other: part`${{ vendor }} blocked ${{ count }} logins over its terms`,
        },
      )}`;
  }
}

export const userNoticeTitle = (notice: UserNotice, language: OutageLanguage) =>
  isLoginNotice(notice) ? loginTitle(notice) : outageTitle(notice, language);

export const userNoticeTitleWithMachines = (notice: UserNotice, language: OutageLanguage) =>
  isLoginNotice(notice) ? loginTitle(notice) : outageTitleWithMachines(notice, language);

export const userNoticeCountTitle = (notices: ReadonlyArray<UserNotice>) =>
  notices.some(isLoginNotice)
    ? msg`${{ count: notices.length }} need attention`
    : outageCountTitle(notices.length);

export const loginSince = ({ since }: Pick<LoginNeed, "since">, format: OutageFormat) =>
  msg`Since ${{ time: outageMoment(since, format) }}`;

export function loginNeedStatus({ kind, vendor, since }: LoginNeed, format: OutageFormat) {
  const time = outageMoment(since, format);
  switch (kind) {
    case "sign_in":
      return msg`${{ vendor }} needs a sign-in, since ${{ time }}`;
    case "on_hold":
      return msg`${{ vendor }} put it on hold, since ${{ time }}`;
    case "terms":
      return msg`${{ vendor }} blocked it over its terms, since ${{ time }}`;
  }
}
