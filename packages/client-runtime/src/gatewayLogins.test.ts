// oxlint-disable effecttsgo/global-date -- Tests name times on the device's own calendar.
import {
  EnvironmentId,
  type GatewayLogin,
  type GatewayLogins,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderOutage,
} from "@t3tools/contracts";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  audibleLoginNeeds,
  dismissUserNotices,
  isLoginNotice,
  loginNeedStatus,
  loginSince,
  settleUserNoticeDismissals,
  userNoticeCountTitle,
  userNotices,
  userNoticeTitle,
} from "./gatewayLogins.ts";
import { outageCauses, type OutageDismissals, type OutageMachine } from "./providerOutages.ts";

const at = (hour: number, minute = 0) => new Date(2026, 11, 24, hour, minute).toISOString();
const format = {
  now: Date.parse(at(15)),
  locale: "en-US",
  language: "en",
  resolve: mSource,
  formatTime: (iso: string) =>
    new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
};

const DASHBOARD = "https://dashboard.gateway.example/management.html#/oauth";

const login = (index: string, needs: Partial<GatewayLogin>): GatewayLogin => ({
  vendor: "claude",
  maskedLogin: `${"abcdef"[Number(index)]}…@example.com`,
  index,
  ...needs,
});
const signedOut = (index: string, since = at(14, 20)) => login(index, { signInNeededSince: since });
const onHold = (index: string, since = at(14, 20)) =>
  login(index, { hold: { reason: "account_on_hold", since } });

const machine = (
  label: string,
  needingUser: ReadonlyArray<GatewayLogin> | null,
  {
    outages = [],
    gateway = {},
  }: { outages?: ReadonlyArray<ProviderOutage>; gateway?: Partial<GatewayLogins> } = {},
): OutageMachine => ({
  environmentId: EnvironmentId.make(label),
  label,
  connected: true,
  providers: [
    {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      setup: { canAuthenticate: true, canInstall: true },
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "unknown", endpoint: "https://gateway.example" },
      checkedAt: at(15),
      models: [],
      slashCommands: [],
      skills: [],
      outages,
    },
  ],
  ...(needingUser === null
    ? {}
    : {
        gatewayLogins: {
          host: "gateway.example",
          dashboardUrl: DASHBOARD,
          needingUser,
          ...gateway,
        },
      }),
});

const notices = (machines: ReadonlyArray<OutageMachine>, dismissals: OutageDismissals = []) =>
  userNotices(machines, outageCauses(machines), dismissals);
const titles = (...args: Parameters<typeof notices>) =>
  notices(...args).map((notice) => mSource(userNoticeTitle(notice, format)));
const cards = (...args: Parameters<typeof notices>) =>
  notices(...args)
    .filter(isLoginNotice)
    .map((notice) => ({
      title: mSource(userNoticeTitle(notice, format)),
      logins: notice.logins.map((need) => `${need.login} ${mSource(loginSince(need, format))}`),
      opens: notice.dashboardUrl,
    }));
const dismissed = (machines: ReadonlyArray<OutageMachine>, before: OutageDismissals = []) =>
  dismissUserNotices(before, notices(machines, before), machines);
const settled = (dismissals: OutageDismissals, machines: ReadonlyArray<OutageMachine>) =>
  settleUserNoticeDismissals(dismissals, outageCauses(machines), machines);

describe("a login at the gateway that needs the user", () => {
  it("names the vendor, the gateway, the login and since when, and opens the dashboard", () => {
    expect(cards([machine("studio", [signedOut("1")])])).toEqual([
      {
        title: "A Claude login needs a sign-in at gateway.example",
        logins: ["b…@example.com Since 2:20 PM"],
        opens: DASHBOARD,
      },
    ]);
  });

  it("counts several logins of one vendor in one card, the longest out first", () => {
    const logins = [
      signedOut("1", at(14)),
      signedOut("2", at(13)),
      { ...signedOut("3"), vendor: "antigravity" },
    ];
    expect(cards([machine("studio", logins)])).toEqual([
      {
        title: "An Antigravity login needs a sign-in at gateway.example",
        logins: ["d…@example.com Since 2:20 PM"],
        opens: DASHBOARD,
      },
      {
        title: "2 Claude logins need a sign-in at gateway.example",
        logins: ["c…@example.com Since 1:00 PM", "b…@example.com Since 2:00 PM"],
        opens: DASHBOARD,
      },
    ]);
  });

  it("says what the provider did to a login it blocked, with nothing to open", () => {
    const terms = login("3", {
      vendor: "antigravity",
      hold: { reason: "terms", since: at(13) },
    });
    expect(cards([machine("studio", [onHold("1"), terms])])).toEqual([
      {
        title: "Claude put a login on hold",
        logins: ["b…@example.com Since 2:20 PM"],
        opens: null,
      },
      {
        title: "Antigravity blocked a login over its terms",
        logins: ["d…@example.com Since 1:00 PM"],
        opens: null,
      },
    ]);
    expect(titles([machine("studio", [onHold("1"), onHold("2")])])).toEqual([
      "Claude put 2 logins on hold",
    ]);
  });

  it("has nothing to open when the gateway names no dashboard", () => {
    const { gatewayLogins, ...rest } = machine("studio", [signedOut("1")]);
    const { dashboardUrl: _, ...gateway } = gatewayLogins!;
    expect(cards([{ ...rest, gatewayLogins: gateway }])[0]?.opens).toBeNull();
  });

  it("shows only the later of a sign-in and a block of the same login", () => {
    const both = (signInNeededSince: string, since: string) =>
      titles([
        machine("studio", [
          login("1", { signInNeededSince, hold: { reason: "account_on_hold", since } }),
        ]),
      ]);
    expect(both(at(13), at(14))).toEqual(["Claude put a login on hold"]);
    expect(both(at(14), at(13))).toEqual(["A Claude login needs a sign-in at gateway.example"]);
  });

  it("shows nothing for a login that is switched off, a gateway not known yet or a machine away", () => {
    expect(titles([machine("studio", [{ ...signedOut("1"), switchedOff: true }])])).toEqual([]);
    expect(titles([machine("studio", null)])).toEqual([]);
    expect(titles([{ ...machine("studio", [signedOut("1")]), connected: false }])).toEqual([]);
  });

  it("is one card when two machines read the same gateway", () => {
    const machines = [machine("studio", [signedOut("1")]), machine("laptop", [signedOut("1")])];
    expect(cards(machines)).toHaveLength(1);
    expect(cards(machines)[0]?.logins).toHaveLength(1);
  });

  it("leaves the card to a sign-in outage of the same vendor at the same gateway", () => {
    const outage = (vendors: ReadonlyArray<string>): ProviderOutage => ({
      kind: "sign_in",
      since: at(14, 30),
      message: "401",
      vendors,
    });
    const logins = [signedOut("1"), onHold("2")];
    expect(titles([machine("studio", logins, { outages: [outage(["claude"])] })])).toEqual([
      "Claude needs a sign-in at gateway.example",
      "Claude put a login on hold",
    ]);
    expect(titles([machine("studio", logins, { outages: [outage(["codex"])] })])).toHaveLength(3);
  });

  it("counts itself among what needs attention, and leaves outages alone their own count", () => {
    const limit: ProviderOutage = { kind: "usage_limit", since: at(13), message: "Limit" };
    const mixed = notices([machine("studio", [signedOut("1")], { outages: [limit] })]);
    expect(mixed).toHaveLength(2);
    expect(mSource(userNoticeCountTitle(mixed))).toBe("2 need attention");
    const outages = mixed.filter((notice) => !isLoginNotice(notice));
    expect(mSource(userNoticeCountTitle([...outages, ...outages]))).toBe("2 can't run");
  });

  it("reads as a line in Settings, dismissed or not", () => {
    const machines = [
      machine("studio", [
        signedOut("1", at(12)),
        onHold("2", at(13)),
        login("3", { hold: { reason: "terms", since: at(14) } }),
      ]),
    ];
    expect(
      audibleLoginNeeds(machines).map((need) => mSource(loginNeedStatus(need, format))),
    ).toEqual([
      "Claude needs a sign-in, since 12:00 PM",
      "Claude put it on hold, since 1:00 PM",
      "Claude blocked it over its terms, since 2:00 PM",
    ]);
  });
});

describe("dismissing a login", () => {
  it("holds until that login is signed in again, and shows another login anew", () => {
    let dismissals = dismissed([machine("studio", [signedOut("1")])]);
    const both = [machine("studio", [signedOut("1"), signedOut("2", at(14, 40))])];
    expect(cards(both, dismissals)[0]?.logins).toEqual(["c…@example.com Since 2:40 PM"]);
    dismissals = settled(dismissals, both);
    expect(titles([machine("studio", [signedOut("1")])], dismissals)).toEqual([]);

    dismissals = settled(dismissals, [machine("studio", [])]);
    expect(dismissals).toEqual([]);
    expect(titles([machine("studio", [signedOut("1", at(14, 50))])], dismissals)).toHaveLength(1);
  });

  it("is over only by a list that is known, on a machine that is connected", () => {
    const dismissals = dismissed([machine("studio", [signedOut("1")])]);
    expect(settled(dismissals, [machine("studio", null)])).toBe(dismissals);
    expect(settled(dismissals, [{ ...machine("studio", []), connected: false }])).toBe(dismissals);
  });

  it("keeps a dismissal while the login is switched off", () => {
    const dismissals = dismissed([machine("studio", [signedOut("1")])]);
    const off = [machine("studio", [{ ...signedOut("1"), switchedOff: true }])];
    expect(titles([machine("studio", [signedOut("1")])], settled(dismissals, off))).toEqual([]);
  });

  it("shows a login again once its provider blocks it", () => {
    const dismissals = dismissed([machine("studio", [signedOut("1", at(13))])]);
    const blocked = [
      machine("studio", [
        login("1", {
          signInNeededSince: at(13),
          hold: { reason: "account_on_hold", since: at(14) },
        }),
      ]),
    ];
    expect(titles(blocked, settled(dismissals, blocked))).toEqual(["Claude put a login on hold"]);
  });

  it("goes with the sign-in outage that stood for it, and the two settle apart", () => {
    const outage: ProviderOutage = {
      kind: "sign_in",
      since: at(14, 30),
      message: "401",
      vendors: ["claude"],
    };
    const dismissals = dismissed([machine("studio", [signedOut("1")], { outages: [outage] })]);
    const answeredByAnother = [machine("studio", [signedOut("1")])];
    expect(titles(answeredByAnother, settled(dismissals, answeredByAnother))).toEqual([]);
    expect(settled(dismissals, answeredByAnother)).toHaveLength(1);
  });
});
